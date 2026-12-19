/** Share short-lived passive probes across polling surfaces. Only older agents need a session. */

import type { AntigravityAcpAuthDto } from '../../../shared/antigravity-acp-contracts.ts'

/** Explicit sign-in and sign-out invalidate the cached status immediately. */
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
    const request = this.probe()
      .catch((): AntigravityAcpAuthDto => ({ authenticated: false }))
      .then((value) => {
        if (this.inflight !== request) return value
        this.value = value
        this.fetchedAt = this.now()
        return value
      })
      .finally(() => {
        if (this.inflight === request) this.inflight = undefined
      })
    this.inflight = request
    return request
  }

  /** Forget the answer, e.g. because a sign-in was just started. */
  invalidate(): void {
    this.inflight = undefined
    this.value = undefined
    this.fetchedAt = 0
  }
}
