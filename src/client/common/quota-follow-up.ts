/** One bounded follow-up poll after a status answer reports a background refresh, so fresh numbers do not wait for the 60 s poll. A refresh that keeps failing stops after a few attempts and falls back to ordinary polling. */

const FOLLOW_UP_DELAY_MS = 1_500
const MAX_ATTEMPTS = 3

export interface QuotaFollowUp {
  observe(refreshing: boolean, reload: () => void): void
  cancel(): void
}

export function createQuotaFollowUp(
  options: { delayMs?: number; maxAttempts?: number } = {},
): QuotaFollowUp {
  const delayMs = options.delayMs ?? FOLLOW_UP_DELAY_MS
  const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS
  let attempts = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  return {
    observe(refreshing: boolean, reload: () => void): void {
      if (!refreshing) {
        // A settled answer ends the chain, so the next stale answer starts fresh.
        attempts = 0
        return
      }
      // One follow-up at a time: a poll landing while one is pending must not stack another.
      if (timer !== undefined || attempts >= maxAttempts) return
      attempts += 1
      timer = setTimeout(() => {
        timer = undefined
        reload()
      }, delayMs)
    },
    cancel(): void {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      attempts = 0
    },
  }
}