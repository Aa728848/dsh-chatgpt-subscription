/**
 * Cached answer to "is the agent signed in?". Only the agent can answer, and each probe
 * spawns a process and creates a session, so several polling surfaces share one short-lived
 * result. Sign-in and explicit refresh invalidate it when the answer is known to change.
 */

import type { AntigravityAcpAuthDto } from '../../../shared/antigravity-acp-contracts.ts'

/**
 * How long one probe answers for. A probe spawns `agy` and creates a session, while the
 * answer changes only on sign-in or sign-out; explicit auth routes invalidate the cache.
 */
export const AUTH_CACHE_TTL_MS = 10 * 60_000

export class AcpAuthCache {
  private value: AntigravityAcpAuthDto | undefined
  private fetchedAt = 0
  private inflight: Promise<AntigravityAcpAuthDto> | undefined


  constructor(
    private readonly probe: () => Promise<AntigravityAcpAuthDto>,
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = AUTH_CACHE_TTL_MS,
  ) {}

  /** The cached answer, when one is still valid. */
  peek(): AntigravityAcpAuthDto | undefined {
    if (this.value === undefined) return undefined
    return this.now() - this.fetchedAt < this.ttlMs ? this.value : undefined
  }

  /**
   * Read the state, reusing a valid answer or one in-flight probe.
   */
  async read(options: { force?: boolean } = {}): Promise<AntigravityAcpAuthDto> {
    if (options.force !== true) {
      const cached = this.peek()
      if (cached !== undefined) return cached
    }
    if (this.inflight !== undefined) return this.inflight
    this.inflight = this.probe()
      .catch((): AntigravityAcpAuthDto => ({ authenticated: false }))
      .then((value) => {
        this.value = value
        this.fetchedAt = this.now()
        return value
      })
      .finally(() => {
        this.inflight = undefined
      })
    return this.inflight
  }

  /** Forget the answer, e.g. because a sign-in was just started. */
  invalidate(): void {
    this.value = undefined
    this.fetchedAt = 0
  }
}
