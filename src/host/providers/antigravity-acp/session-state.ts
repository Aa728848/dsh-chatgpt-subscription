/**
 * Durable ACP conversation state for cross-process recovery. The ACP server can restore a conversation
 * after its process exits, but only if the client remembers the server-issued session id and can prove
 * that the DSH history is still the prefix that session already saw. A prompt whose result was never
 * observed is recorded separately: its outcome is unknown, so the next turn must rebuild from the
 * committed DSH history instead of trusting the old server session. This file stores pointers and
 * proofs only - never a transcript and never a credential.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'

/** Schema version of the stored document. */
export const SESSION_STATE_VERSION = 2

/** Schema version that stored session pointers without in-flight turn markers. */
export const LEGACY_SESSION_STATE_VERSION = 1

/** A session pointer older than this is not worth a resume attempt. */
export const SESSION_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1_000

/** Bound on stored conversations; the oldest pointer is evicted first. */
export const SESSION_STATE_MAX_ENTRIES = 64

/**
 * Why this client cut a turn short before the agent finished it.
 *
 * `timeout` is the line's own idle watchdog giving up on a silent agent; `stopped` is every other
 * abandonment, such as the caller cancelling the generation. Either way the agent confirmed the
 * cancellation, so the conversation is in a known state and the next prompt can continue it.
 */
export type AcpInterruption = 'timeout' | 'stopped'

/** One ACP conversation pointer and the proof needed to reuse it. */
export interface AcpSessionRef {
  /** Server-issued ACP session id. */
  acpSessionId: string
  /** Working directory the session was created in. */
  cwd: string
  /** How many leading DSH messages the ACP session has seen. */
  covered: number
  /** Digest of that covered DSH prefix. */
  fingerprint: string
  /** Digest of the tool catalogue the session's bridge exposed. */
  tools: string
  /** Model selected at the last completed turn. */
  model: string
  /** Thinking level selected at the last completed turn. */
  effort?: string
  /** Unix milliseconds of the last successful turn. */
  updatedAt: number
  /**
   * Set when the session's last turn was interrupted by this client and the agent confirmed the
   * cancellation. `covered` then counts every message the agent received, including the tool results
   * of the interrupted turn, and the next generation may re-send exactly that history: it continues
   * the session with a note about the interruption instead of with new messages.
   */
  interrupted?: AcpInterruption
  /**
   * `gateway` when the session reaches DSH's tools through one gateway tool described in its system
   * prompt (see `BridgeToolMode`); absent for a session whose tools were declared one by one. A resumed
   * session keeps its system prompt, so its new bridge has to present the tools the same way.
   */
  toolMode?: 'gateway'
  /**
   * True for a pointer migrated from schema v1, which had no in-flight marker.
   * The pointer remains readable, but the adapter must rebuild once before it
   * can be trusted because an older crash may have left unseen work behind.
   */
  unverified?: boolean
}

/**
 * One prompt whose result DSH never observed.
 *
 * The marker is written before `session/prompt`, so it may exist even when a crash prevented the
 * prompt from reaching the wire. The record deliberately carries no prompt text or tool payload. It
 * only proves that the old ACP session is not known to be safe, so it must not be resumed or loaded
 * automatically for the next turn.
 */
export interface AcpPendingTurnRef {
  /** Identity of the generation that sent the prompt. */
  turnId: string
  /** Server-issued ACP session id the prompt was sent to. */
  acpSessionId: string
  /** Working directory the session was created in. */
  cwd: string
  /** How many DSH messages the prompt covered. */
  covered: number
  /** Digest of that covered DSH history. */
  fingerprint: string
  /** Digest of the tool catalogue exposed to the prompt. */
  tools: string
  /** Model selected for the prompt. */
  model: string
  /** Thinking level selected for the prompt. */
  effort?: string
  /** Unix milliseconds the marker was durably written, before the prompt was attempted. */
  startedAt: number
}

/** What the adapter needs from durable session state. */
export interface AcpSessionStateStore {
  /** Read a live pointer, or undefined when absent or expired. */
  read(dshSessionId: string): Promise<AcpSessionRef | undefined>
  /** Store the pointer from a completed turn. */
  write(dshSessionId: string, ref: Omit<AcpSessionRef, 'updatedAt'>): Promise<void>
  /** Delete one completed-session pointer; an uncertain turn marker is kept. */
  delete(dshSessionId: string): Promise<void>
  /** Record a prompt before it is attempted. A rejected write must stop the prompt. */
  begin(dshSessionId: string, ref: Omit<AcpPendingTurnRef, 'startedAt'>): Promise<void>
  /** Read the uncertain prompt for one DSH session, when one exists. */
  readPending(dshSessionId: string): Promise<AcpPendingTurnRef | undefined>
  /** Clear one uncertain prompt only when its turn id still owns the entry. */
  settle(dshSessionId: string, turnId: string): Promise<void>
  /** Forget every pointer, e.g. after signing out of the account. */
  clear(): Promise<void>
}

/** Where the durable session pointers live. */
export function antigravityAcpSessionStatePath(): string {
  return path.join(dshHomeDir(), 'storages', 'antigravity-acp-sessions.json')
}

/**
 * File-backed session pointers.
 *
 * Writes are serialized so two completed turns cannot lose each other's update,
 * and each replacement is atomic. Expired or corrupt entries are ignored rather
 * than becoming a reason to fail a generation.
 */
export class AntigravityAcpSessionStateStore implements AcpSessionStateStore {
  private cache: SessionDocument | null = null
  private loading: Promise<SessionDocument> | null = null
  private writes: Promise<void> = Promise.resolve()

  constructor(
    private readonly filePath = antigravityAcpSessionStatePath(),
    private readonly now: () => number = Date.now,
  ) {}

  async read(dshSessionId: string): Promise<AcpSessionRef | undefined> {
    const document = await this.all()
    const ref = document.sessions[dshSessionId]
    if (ref === undefined) return undefined
    if (this.now() - ref.updatedAt > SESSION_STATE_TTL_MS) {
      void this.delete(dshSessionId).catch(() => undefined)
      return undefined
    }
    return ref
  }

  async write(dshSessionId: string, ref: Omit<AcpSessionRef, 'updatedAt'>): Promise<void> {
    await this.enqueue(async () => {
      const document = await this.all()
      document.sessions[dshSessionId] = { ...ref, updatedAt: this.now() }
      this.prune(document)
      await this.persist(document)
    })
  }

  async delete(dshSessionId: string): Promise<void> {
    await this.enqueue(async () => {
      const document = await this.all()
      if (document.sessions[dshSessionId] === undefined) return
      delete document.sessions[dshSessionId]
      await this.persist(document)
    })
  }

  async begin(dshSessionId: string, ref: Omit<AcpPendingTurnRef, 'startedAt'>): Promise<void> {
    await this.enqueue(async () => {
      const document = await this.all()
      document.pending[dshSessionId] = { ...ref, startedAt: this.now() }
      this.prune(document)
      await this.persist(document)
    })
  }

  async readPending(dshSessionId: string): Promise<AcpPendingTurnRef | undefined> {
    const document = await this.all()
    return document.pending[dshSessionId]
  }

  async settle(dshSessionId: string, turnId: string): Promise<void> {
    await this.enqueue(async () => {
      const document = await this.all()
      if (document.pending[dshSessionId]?.turnId !== turnId) return
      delete document.pending[dshSessionId]
      await this.persist(document)
    })
  }

  async clear(): Promise<void> {
    await this.enqueue(async () => {
      await this.persist(emptyDocument())
    })
  }

  private async enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.writes.then(work, work)
    this.writes = next.catch(() => undefined)
    return next
  }

  private async all(): Promise<SessionDocument> {
    if (this.cache !== null) return this.cache
    if (this.loading !== null) return this.loading
    this.loading = this.load().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  private async load(): Promise<SessionDocument> {
    // A null prototype keeps an unexpected session id such as `__proto__` from
    // changing the lookup table's prototype instead of becoming an entry.
    const document = emptyDocument()
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return document
      const root = parsed as Record<string, unknown>
      if (root.version !== SESSION_STATE_VERSION && root.version !== LEGACY_SESSION_STATE_VERSION) return document
      const stored = root.sessions
      if (typeof stored === 'object' && stored !== null && !Array.isArray(stored)) {
        for (const [dshSessionId, value] of Object.entries(stored as Record<string, unknown>)) {
          const ref = parseRef(value, this.now(), root.version === LEGACY_SESSION_STATE_VERSION)
          if (ref !== undefined) document.sessions[dshSessionId] = ref
        }
      }
      if (root.version === SESSION_STATE_VERSION) {
        const storedPending = root.pending
        if (typeof storedPending !== 'object' || storedPending === null || Array.isArray(storedPending)) {
          // A v2 document without a readable marker table cannot prove that any
          // stored session's last prompt settled, so no pointer may be trusted.
          for (const dshSessionId of Object.keys(document.sessions)) delete document.sessions[dshSessionId]
        } else {
          for (const [dshSessionId, value] of Object.entries(storedPending as Record<string, unknown>)) {
            const ref = parsePending(value)
            // A marker that cannot be parsed still proves that this session's last
            // outcome is unknown. Dropping its completed pointer fails closed.
            if (ref === undefined) delete document.sessions[dshSessionId]
            else document.pending[dshSessionId] = ref
          }
        }
      }
    } catch {
      // A missing or unreadable document is an empty one.
    }
    this.cache = document
    return document
  }

  private async persist(document: SessionDocument): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.tmp.${process.pid}.${this.now()}`
    const body = JSON.stringify({ version: SESSION_STATE_VERSION, sessions: document.sessions, pending: document.pending }, null, 2)
    await fs.writeFile(temp, body, 'utf8')
    await fs.rename(temp, this.filePath)
    this.cache = document
  }

  private prune(document: SessionDocument): void {
    const sessions = Object.entries(document.sessions)
    if (sessions.length > SESSION_STATE_MAX_ENTRIES) {
      sessions
        .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
        .slice(0, sessions.length - SESSION_STATE_MAX_ENTRIES)
        .forEach(([dshSessionId]) => { delete document.sessions[dshSessionId] })
    }
    const pending = Object.entries(document.pending)
    if (pending.length <= SESSION_STATE_MAX_ENTRIES) return
    pending
      .sort((left, right) => left[1].startedAt - right[1].startedAt)
      .slice(0, pending.length - SESSION_STATE_MAX_ENTRIES)
      .forEach(([dshSessionId]) => {
        delete document.pending[dshSessionId]
        // Forgetting an uncertain marker must never make an old server session
        // look safe to resume, so its completed pointer goes with it.
        delete document.sessions[dshSessionId]
      })
  }
}

interface SessionDocument {
  sessions: Record<string, AcpSessionRef>
  pending: Record<string, AcpPendingTurnRef>
}

function emptyDocument(): SessionDocument {
  return {
    // Null prototypes keep an unexpected session id such as `__proto__` from
    // changing a lookup table's prototype instead of becoming an entry.
    sessions: Object.create(null) as Record<string, AcpSessionRef>,
    pending: Object.create(null) as Record<string, AcpPendingTurnRef>,
  }
}

function parseRef(value: unknown, now: number, unverified = false): AcpSessionRef | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.acpSessionId !== 'string' || record.acpSessionId === '') return undefined
  if (typeof record.cwd !== 'string' || record.cwd === '') return undefined
  if (typeof record.covered !== 'number' || !Number.isInteger(record.covered) || record.covered < 0) return undefined
  if (typeof record.fingerprint !== 'string' || record.fingerprint === '') return undefined
  if (typeof record.tools !== 'string' || record.tools === '') return undefined
  if (typeof record.model !== 'string' || record.model === '') return undefined
  if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) return undefined
  if (now - record.updatedAt > SESSION_STATE_TTL_MS) return undefined
  return {
    acpSessionId: record.acpSessionId,
    cwd: record.cwd,
    covered: record.covered,
    fingerprint: record.fingerprint,
    tools: record.tools,
    model: record.model,
    ...(typeof record.effort === 'string' && record.effort !== '' ? { effort: record.effort } : {}),
    updatedAt: record.updatedAt,
    ...(record.interrupted === 'timeout' || record.interrupted === 'stopped' ? { interrupted: record.interrupted } : {}),
    ...(record.toolMode === 'gateway' ? { toolMode: 'gateway' as const } : {}),
    ...(unverified || record.unverified === true ? { unverified: true } : {}),
  }
}

function parsePending(value: unknown): AcpPendingTurnRef | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.turnId !== 'string' || record.turnId === '') return undefined
  if (typeof record.acpSessionId !== 'string' || record.acpSessionId === '') return undefined
  if (typeof record.cwd !== 'string' || record.cwd === '') return undefined
  if (typeof record.covered !== 'number' || !Number.isInteger(record.covered) || record.covered < 0) return undefined
  if (typeof record.fingerprint !== 'string' || record.fingerprint === '') return undefined
  if (typeof record.tools !== 'string' || record.tools === '') return undefined
  if (typeof record.model !== 'string' || record.model === '') return undefined
  if (typeof record.startedAt !== 'number' || !Number.isFinite(record.startedAt)) return undefined
  return {
    turnId: record.turnId,
    acpSessionId: record.acpSessionId,
    cwd: record.cwd,
    covered: record.covered,
    fingerprint: record.fingerprint,
    tools: record.tools,
    model: record.model,
    ...(typeof record.effort === 'string' && record.effort !== '' ? { effort: record.effort } : {}),
    startedAt: record.startedAt,
  }
}
