/**
 * Per-account concurrency gate: subscription plans cap in-flight requests, and a
 * fan-out can hit that cap on every account at once. Limits are passed in by a
 * route that learned them; no provider number is guessed here.
 */

interface Waiter {
  resolve: () => void
}

export class ConcurrencyGate {
  private readonly held = new Map<string, number>()
  private readonly queues = new Map<string, Waiter[]>()
  private readonly limits = new Map<string, number>()

  /**
   * A non-positive or non-finite limit clears the cap, so requests pass unbounded
   * rather than blocking on an unverified value.
   */
  setLimit(accountId: string, limit: number): void {
    // Existing holders finish normally after a reduction; new requests wait until
    // occupancy falls below the new limit.
    if (!Number.isFinite(limit) || limit <= 0) {
      this.limits.delete(accountId)
      // Queued requests for a limit that no longer exists are released.
      this.drain(accountId)
      return
    }
    this.limits.set(accountId, Math.max(1, Math.floor(limit)))
    this.drain(accountId)
  }

  limitFor(accountId: string): number | undefined {
    return this.limits.get(accountId)
  }

  inFlight(accountId: string): number {
    return this.held.get(accountId) ?? 0
  }

  /**
   * Take one slot, waiting at the limit. The returned release is idempotent: a
   * double release after an abort must not hand away a slot this holder never had.
   */
  async acquire(accountId: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted === true) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    const limit = this.limits.get(accountId)
    const current = this.held.get(accountId) ?? 0
    if (limit === undefined || current < limit) return this.take(accountId)

    await new Promise<void>((resolve, reject) => {
      const queue = this.queues.get(accountId) ?? []
      const waiter: Waiter = { resolve: () => {
        remove()
        resolve()
      } }
      const onAbort = (): void => {
        remove()
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      const remove = (): void => {
        const index = queue.indexOf(waiter)
        if (index !== -1) queue.splice(index, 1)
        if (queue.length === 0) this.queues.delete(accountId)
        signal?.removeEventListener('abort', onAbort)
      }
      queue.push(waiter)
      this.queues.set(accountId, queue)
      signal?.addEventListener('abort', onAbort, { once: true })
    })

    // drain() counted this grant; cancellation can land before this continuation,
    // so return the slot before rejecting.
    const release = this.releaseFn(accountId)
    if (signal?.aborted) {
      release()
      throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    }
    return release
  }

  private take(accountId: string): () => void {
    this.held.set(accountId, (this.held.get(accountId) ?? 0) + 1)
    return this.releaseFn(accountId)
  }

  private releaseFn(accountId: string): () => void {
    let released = false
    return () => {
      // Idempotent: cancel and completion paths both call this.
      if (released) return
      released = true
      const next = (this.held.get(accountId) ?? 1) - 1
      if (next <= 0) this.held.delete(accountId)
      else this.held.set(accountId, next)
      this.drain(accountId)
    }
  }

  private drain(accountId: string): void {
    const queue = this.queues.get(accountId)
    if (queue === undefined || queue.length === 0) return
    const limit = this.limits.get(accountId)
    // Uncapped accounts owe every waiter a slot, and each released waiter owns one,
    // so occupancy must rise exactly as it does under a cap.
    const room = limit === undefined ? queue.length : limit - (this.held.get(accountId) ?? 0)
    for (let index = 0; index < room && queue.length > 0; index++) {
      const waiter = queue.shift()!
      this.held.set(accountId, (this.held.get(accountId) ?? 0) + 1)
      waiter.resolve()
    }
    if (queue.length === 0) this.queues.delete(accountId)
  }
}