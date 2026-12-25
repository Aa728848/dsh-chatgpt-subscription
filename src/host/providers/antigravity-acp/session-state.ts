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
import { serializePathOperation, writeAtomicPrivateFile } from '../../infra/storage/platform-token-store.ts'

/** Schema version of the stored document. */
export const SESSION_STATE_VERSION = 2

/** Schema version that stored session pointers without in-flight turn markers. */
export const LEGACY_SESSION_STATE_VERSION = 1

/** A session pointer older than this is not worth a resume attempt. */
export const SESSION_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1_000

/** Bound on stored conversations; the oldest pointer is evicted first. */
export const SESSION_STATE_MAX_ENTRIES = 64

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
  /** Opaque digest of the isolated session identity; absent on legacy records. */
  identity?: string
  /** Digest of the environment without the DSH session id; lets a matching fork adopt this pointer. */
  profile?: string
  /** Stored-schema flag for a lossy initial projection; kept for compatibility and never blocks reuse. */
  lossy?: boolean
  /** True when this session received its catalogue through systemPrompt.append and dsh_call. */
  gateway?: boolean
  /** Thinking level selected at the last completed turn. */
  effort?: string
  /** Unix milliseconds of the last successful turn. */
  updatedAt: number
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
  /** Opaque digest of the isolated session identity that sent the prompt. */
  identity?: string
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
  delete(dshSessionId: string, expectedAcpSessionId?: string): Promise<void>
  /** Record a prompt before it is attempted. A rejected write must stop the prompt. */
  begin(dshSessionId: string, ref: Omit<AcpPendingTurnRef, 'startedAt'>): Promise<void>
  /** Read the uncertain prompt for one DSH session, when one exists. */
  readPending(dshSessionId: string): Promise<AcpPendingTurnRef | undefined>
  /** Settle only the owning prompt; discard an unusable pointer in the same write. */
  settle(dshSessionId: string, turnId: string, disposition?: 'keep' | 'discard'): Promise<void>
  /** Atomically replace the pointer and clear its marker only while both still belong to this turn. */
  commit?(dshSessionId: string, turnId: string, ref: Omit<AcpSessionRef, 'updatedAt'>): Promise<boolean>
  /** List settled pointers that no in-flight marker references, newest first, for fork adoption. */
  adoptable?(): Promise<Array<{ dshSessionId: string; ref: AcpSessionRef }>>
  /**
   * Atomically move one unchanged, still-settled pointer to another DSH session and write a
   * reservation marker on the target. Fails closed if either side has a pending marker, another
   * marker already names this ACP session, or the target already owns a completed pointer.
   */
  transfer?(fromDshSessionId: string, toDshSessionId: string, expected: AcpSessionRef, next: Omit<AcpSessionRef, 'updatedAt'>, turnId: string): Promise<boolean>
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
 * Operations on the same resolved path share one lock and reread the file, so
 * separate store instances cannot overwrite each other's newer updates. Each
 * replacement is atomic. Expired or corrupt entries are ignored rather than
 * becoming a reason to fail a generation.
 */
export class AntigravityAcpSessionStateStore implements AcpSessionStateStore {
  constructor(
    private readonly filePath = antigravityAcpSessionStatePath(),
    private readonly now: () => number = Date.now,
  ) {}

  async read(dshSessionId: string): Promise<AcpSessionRef | undefined> {
    return serializePathOperation(this.filePath, async () => {
      const document = await this.load()
      return document.sessions[dshSessionId]
    })
  }

  async write(dshSessionId: string, ref: Omit<AcpSessionRef, 'updatedAt'>): Promise<void> {
    await serializePathOperation(this.filePath, async () => {
      const document = await this.load()
      document.sessions[dshSessionId] = { ...ref, updatedAt: this.now() }
      this.prune(document)
      await this.persist(document)
    })
  }

  async delete(dshSessionId: string, expectedAcpSessionId?: string): Promise<void> {
    await serializePathOperation(this.filePath, async () => {
      const document = await this.load()
      const current = document.sessions[dshSessionId]
      if (current === undefined) return
      if (expectedAcpSessionId !== undefined && current.acpSessionId !== expectedAcpSessionId) return
      delete document.sessions[dshSessionId]
      await this.persist(document)
    })
  }

  async begin(dshSessionId: string, ref: Omit<AcpPendingTurnRef, 'startedAt'>): Promise<void> {
    await serializePathOperation(this.filePath, async () => {
      const document = await this.load()
      document.pending[dshSessionId] = { ...ref, startedAt: this.now() }
      this.prune(document)
      await this.persist(document)
    })
  }

  async readPending(dshSessionId: string): Promise<AcpPendingTurnRef | undefined> {
    return serializePathOperation(this.filePath, async () => {
      const document = await this.load()
      return document.pending[dshSessionId]
    })
  }

  async adoptable(): Promise<Array<{ dshSessionId: string; ref: AcpSessionRef }>> {
    return serializePathOperation(this.filePath, async () => {
      const document = await this.load()
      const busy = new Set(Object.values(document.pending).map(marker => marker.acpSessionId))
      const owners = new Map<string, number>()
      for (const ref of Object.values(document.sessions)) {
        owners.set(ref.acpSessionId, (owners.get(ref.acpSessionId) ?? 0) + 1)
      }
      return Object.entries(document.sessions)
        .filter(([dshSessionId, ref]) => document.pending[dshSessionId] === undefined && ref.unverified !== true
          && !busy.has(ref.acpSessionId) && owners.get(ref.acpSessionId) === 1)
        .map(([dshSessionId, ref]) => ({ dshSessionId, ref }))
        .sort((left, right) => right.ref.updatedAt - left.ref.updatedAt)
    })
  }

  async transfer(
    fromDshSessionId: string, toDshSessionId: string, expected: AcpSessionRef,
    next: Omit<AcpSessionRef, 'updatedAt'>, turnId: string,
  ): Promise<boolean> {
    return serializePathOperation(this.filePath, async () => {
      if (fromDshSessionId === toDshSessionId || turnId === '' || next.acpSessionId !== expected.acpSessionId) return false
      const document = await this.load()
      const current = document.sessions[fromDshSessionId]
      if (current === undefined || current.unverified === true
        || current.acpSessionId !== expected.acpSessionId || current.covered !== expected.covered
        || current.fingerprint !== expected.fingerprint) return false
      if (document.sessions[toDshSessionId] !== undefined || document.pending[toDshSessionId] !== undefined
        || document.pending[fromDshSessionId] !== undefined) return false
      for (const marker of Object.values(document.pending)) {
        if (marker.acpSessionId === expected.acpSessionId) return false
      }
      const at = this.now()
      delete document.sessions[fromDshSessionId]
      document.sessions[toDshSessionId] = { ...next, updatedAt: at }
      // Reserve the native session on the target until its own begin() replaces this marker,
      // so no concurrent fork can claim the pointer between transfer and prompt dispatch.
      document.pending[toDshSessionId] = {
        turnId, acpSessionId: next.acpSessionId, cwd: next.cwd, covered: next.covered,
        fingerprint: next.fingerprint, tools: next.tools, model: next.model,
        ...(next.identity === undefined ? {} : { identity: next.identity }),
        ...(next.effort === undefined ? {} : { effort: next.effort }),
        startedAt: at,
      }
      this.prune(document)
      await this.persist(document)
      return true
    })
  }

  async settle(dshSessionId: string, turnId: string, disposition: 'keep' | 'discard' = 'keep'): Promise<void> {
    await serializePathOperation(this.filePath, async () => {
      const document = await this.load()
      if (document.pending[dshSessionId]?.turnId !== turnId) return
      if (disposition === 'discard') delete document.sessions[dshSessionId]
      delete document.pending[dshSessionId]
      await this.persist(document)
    })
  }

  async commit(dshSessionId: string, turnId: string, ref: Omit<AcpSessionRef, 'updatedAt'>): Promise<boolean> {
    return serializePathOperation(this.filePath, async () => {
      const document = await this.load()
      const marker = document.pending[dshSessionId]
      if (marker === undefined || marker.turnId !== turnId || marker.acpSessionId !== ref.acpSessionId) return false
      document.sessions[dshSessionId] = { ...ref, updatedAt: this.now() }
      delete document.pending[dshSessionId]
      this.prune(document)
      await this.persist(document)
      return true
    })
  }

  async clear(): Promise<void> {
    await serializePathOperation(this.filePath, async () => {
      await this.persist(emptyDocument())
    })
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
    return document
  }

  private async persist(document: SessionDocument): Promise<void> {
    const body = JSON.stringify({ version: SESSION_STATE_VERSION, sessions: document.sessions, pending: document.pending }, null, 2)
    await writeAtomicPrivateFile(this.filePath, body)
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

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseRef(value: unknown, now: number, unverified = false): AcpSessionRef | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.acpSessionId !== 'string' || record.acpSessionId === '') return undefined
  if (typeof record.cwd !== 'string' || record.cwd === '') return undefined
  if (!isNonNegativeSafeInteger(record.covered)) return undefined
  if (typeof record.fingerprint !== 'string' || record.fingerprint === '') return undefined
  if (typeof record.tools !== 'string' || record.tools === '') return undefined
  if (typeof record.model !== 'string' || record.model === '') return undefined
  if (!isNonNegativeSafeInteger(record.updatedAt)) return undefined
  if (now - record.updatedAt > SESSION_STATE_TTL_MS) return undefined
  return {
    acpSessionId: record.acpSessionId,
    cwd: record.cwd,
    covered: record.covered,
    fingerprint: record.fingerprint,
    tools: record.tools,
    model: record.model,
    ...(typeof record.identity === 'string' && record.identity !== '' ? { identity: record.identity } : {}),
    ...(typeof record.profile === 'string' && record.profile !== '' ? { profile: record.profile } : {}),
    ...(typeof record.lossy === 'boolean' ? { lossy: record.lossy } : {}),
    ...(typeof record.gateway === 'boolean' ? { gateway: record.gateway } : {}),
    ...(typeof record.effort === 'string' && record.effort !== '' ? { effort: record.effort } : {}),
    updatedAt: record.updatedAt,
    ...(unverified || record.unverified === true ? { unverified: true } : {}),
  }
}

function parsePending(value: unknown): AcpPendingTurnRef | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.turnId !== 'string' || record.turnId === '') return undefined
  if (typeof record.acpSessionId !== 'string' || record.acpSessionId === '') return undefined
  if (typeof record.cwd !== 'string' || record.cwd === '') return undefined
  if (!isNonNegativeSafeInteger(record.covered)) return undefined
  if (typeof record.fingerprint !== 'string' || record.fingerprint === '') return undefined
  if (typeof record.tools !== 'string' || record.tools === '') return undefined
  if (typeof record.model !== 'string' || record.model === '') return undefined
  if (!isNonNegativeSafeInteger(record.startedAt)) return undefined
  return {
    turnId: record.turnId,
    acpSessionId: record.acpSessionId,
    cwd: record.cwd,
    covered: record.covered,
    fingerprint: record.fingerprint,
    tools: record.tools,
    model: record.model,
    ...(typeof record.identity === 'string' && record.identity !== '' ? { identity: record.identity } : {}),
    ...(typeof record.effort === 'string' && record.effort !== '' ? { effort: record.effort } : {}),
    startedAt: record.startedAt,
  }
}
