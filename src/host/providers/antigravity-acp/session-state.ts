/**
 * Durable ACP conversation state for cross-process resume.
 *
 * The ACP server can restore a conversation after its process exits, but only if
 * the client remembers the server-issued session id and can prove that the DSH
 * history is still the prefix that session already saw. This file stores exactly
 * that pointer and proof - never a transcript and never a credential.
 *
 * @module dsh-chatgpt-subscription/host/antigravity-acp/session-state
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'

/** Schema version of the stored document. */
export const SESSION_STATE_VERSION = 1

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
  /** Thinking level selected at the last completed turn. */
  effort?: string
  /** Unix milliseconds of the last successful turn. */
  updatedAt: number
}

/** What the adapter needs from durable session state. */
export interface AcpSessionStateStore {
  /** Read a live pointer, or undefined when absent or expired. */
  read(dshSessionId: string): Promise<AcpSessionRef | undefined>
  /** Store the pointer from a completed turn. */
  write(dshSessionId: string, ref: Omit<AcpSessionRef, 'updatedAt'>): Promise<void>
  /** Forget a pointer that can no longer be resumed. */
  delete(dshSessionId: string): Promise<void>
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
  private cache: Record<string, AcpSessionRef> | null = null
  private loading: Promise<Record<string, AcpSessionRef>> | null = null
  private writes: Promise<void> = Promise.resolve()

  constructor(
    private readonly filePath = antigravityAcpSessionStatePath(),
    private readonly now: () => number = Date.now,
  ) {}

  async read(dshSessionId: string): Promise<AcpSessionRef | undefined> {
    const sessions = await this.all()
    const ref = sessions[dshSessionId]
    if (ref === undefined) return undefined
    if (this.now() - ref.updatedAt > SESSION_STATE_TTL_MS) {
      void this.delete(dshSessionId).catch(() => undefined)
      return undefined
    }
    return ref
  }

  async write(dshSessionId: string, ref: Omit<AcpSessionRef, 'updatedAt'>): Promise<void> {
    await this.enqueue(async () => {
      const sessions = await this.all()
      sessions[dshSessionId] = { ...ref, updatedAt: this.now() }
      this.prune(sessions)
      await this.persist(sessions)
    })
  }

  async delete(dshSessionId: string): Promise<void> {
    await this.enqueue(async () => {
      const sessions = await this.all()
      if (sessions[dshSessionId] === undefined) return
      delete sessions[dshSessionId]
      await this.persist(sessions)
    })
  }

  async clear(): Promise<void> {
    await this.enqueue(async () => {
      await this.persist(Object.create(null) as Record<string, AcpSessionRef>)
    })
  }

  private async enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.writes.then(work, work)
    this.writes = next.catch(() => undefined)
    return next
  }

  private async all(): Promise<Record<string, AcpSessionRef>> {
    if (this.cache !== null) return this.cache
    if (this.loading !== null) return this.loading
    this.loading = this.load().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  private async load(): Promise<Record<string, AcpSessionRef>> {
    // A null prototype keeps an unexpected session id such as `__proto__` from
    // changing the lookup table's prototype instead of becoming an entry.
    const sessions: Record<string, AcpSessionRef> = Object.create(null)
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return sessions
      const root = parsed as Record<string, unknown>
      if (root.version !== SESSION_STATE_VERSION) return sessions
      const stored = root.sessions
      if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return sessions
      for (const [dshSessionId, value] of Object.entries(stored as Record<string, unknown>)) {
        const ref = parseRef(value, this.now())
        if (ref !== undefined) sessions[dshSessionId] = ref
      }
    } catch {
      // A missing or unreadable document is an empty one.
    }
    this.cache = sessions
    return sessions
  }

  private async persist(sessions: Record<string, AcpSessionRef>): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.tmp.${process.pid}.${this.now()}`
    const body = JSON.stringify({ version: SESSION_STATE_VERSION, sessions }, null, 2)
    await fs.writeFile(temp, body, 'utf8')
    await fs.rename(temp, this.filePath)
    this.cache = sessions
  }

  private prune(sessions: Record<string, AcpSessionRef>): void {
    const entries = Object.entries(sessions)
    if (entries.length <= SESSION_STATE_MAX_ENTRIES) return
    entries
      .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
      .slice(0, entries.length - SESSION_STATE_MAX_ENTRIES)
      .forEach(([dshSessionId]) => { delete sessions[dshSessionId] })
  }
}

function parseRef(value: unknown, now: number): AcpSessionRef | undefined {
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
  }
}
