/**
 * Answer from an existing snapshot while upstream refresh runs behind it; failures
 * are remembered so old numbers don't look unaged. No/other-account snapshots wait.
 */
export class QuotaRefresh {
  private pending: Promise<void> | null = null
  private error: string | null = null

  /**
   * Do not duplicate an in-flight refresh; the caller can see it through
   * `refreshing` and ask again when it lands.
   */
  start(refresh: () => Promise<unknown>): void {
    if (this.pending !== null) return
    const task = refresh()
      .then(
        () => { this.error = null },
        (cause: unknown) => { this.error = cause instanceof Error ? cause.message : String(cause) },
      )
      .finally(() => {
        if (this.pending === task) this.pending = null
      })
    this.pending = task
  }

  async run(refresh: () => Promise<unknown>): Promise<void> {
    try {
      await refresh()
      this.error = null
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : String(cause)
    }
  }

  get refreshing(): boolean {
    return this.pending !== null
  }

  lastError(): string | null {
    return this.error
  }
}