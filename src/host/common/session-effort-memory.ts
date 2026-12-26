/**
 * Auxiliary requests carry no effort while upstreams cache on it, causing cold
 * rereads or 429. Remember only the main turn's NAMED effort so a line's default
 * reproduces it.
 */

export interface EffortFollowRequest {
  readonly model: string
  readonly sessionId?: unknown
  readonly purpose?: unknown
  readonly reasoningEffort?: unknown
}

/** Purposes that are a separate conversation; they neither read nor write memory. */
const UNRELATED_PURPOSES: ReadonlySet<string> = new Set(['session-title'])

const DEFAULT_CAP = 500

interface RememberedEffort {
  readonly model: string
  readonly effort: unknown
}

function namedEffort(value: unknown): unknown {
  if (value === undefined || value === null) return undefined
  return typeof value === 'string' && value.trim() === '' ? undefined : value
}

export class NullableSessionEffortMemory {
  private readonly entries = new Map<string, string | null>()

  constructor(private readonly cap: number = DEFAULT_CAP) {}

  remember(sessionId: string, effort: string | null): void {
    // Delete-then-set refreshes recency, so the cap drops the least recently used session.
    this.entries.delete(sessionId)
    this.entries.set(sessionId, effort)
    if (this.entries.size > this.cap) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
  }

  get(sessionId: string): string | null | undefined {
    return this.entries.get(sessionId)
  }
}

export class SessionEffortMemory {
  private readonly entries = new Map<string, RememberedEffort>()

  constructor(private readonly cap: number = DEFAULT_CAP) {}

  /** Record a main turn, or copy the session's effort onto an unnamed auxiliary request. */
  follow<T extends EffortFollowRequest>(options: T, unrelated = false): T {
    const sessionKey = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
    if (sessionKey === '' || unrelated) return options
    const purpose = options.purpose
    if (typeof purpose === 'string' && UNRELATED_PURPOSES.has(purpose)) return options
    const named = namedEffort(options.reasoningEffort)

    if (purpose !== undefined && purpose !== null) {
      if (named !== undefined) return options
      const remembered = this.entries.get(sessionKey)
      if (remembered === undefined || remembered.model !== options.model || remembered.effort === undefined) return options
      return { ...options, reasoningEffort: remembered.effort }
    }

    // Delete-then-set refreshes recency, so the cap drops the least recently used session.
    this.entries.delete(sessionKey)
    this.entries.set(sessionKey, { model: options.model, effort: named })
    if (this.entries.size > this.cap) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    return options
  }
}
