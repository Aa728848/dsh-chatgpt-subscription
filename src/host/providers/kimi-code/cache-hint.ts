import {
  evaluateCacheHint as evaluateSharedCacheHint,
  type CacheHintDecision,
  type CacheHintInput,
} from '../../common/cache-hint.ts'

/**
 * Measured cache lifetime. The endpoint publishes none, so 25 minutes is the observed warm boundary.
*/
export const CACHE_TTL_MS = 25 * 60 * 1000

/**
 * Context below which a cold cache is not worth mentioning.
 *
 * Reprocessing a few thousand tokens is invisible; reprocessing a few hundred
 * thousand is the difference between an instant and a visible pause, and
 * telling someone about the former trains them to ignore the notice.
 */
export const MIN_TOKENS_TO_HINT = 100_000

/**
 * Last time each session did something, epoch ms.
 *
 * Bounded like the mapper's own per-session diagnostics, for the same reason:
 * the hint is only as good as this timestamp, and a map that grew for the life
 * of the process would be a leak for a purely advisory feature.
 */
const lastActiveBySession = new Map<string, number>()

/** Bound on remembered sessions. */
const MAX_TRACKED_SESSIONS = 256

/**
 * Note that a session just did something.
 *
 * Called on every turn, so the timestamp answers how long since this
 * conversation last ran, which is what decides whether its cache entry can
 * still be alive.
 */
export function markSessionActive(sessionId: string | undefined, now: number = Date.now()): void {
  if (sessionId === undefined || sessionId.trim() === '') return
  const key = sessionId.trim()
  // Re-insert so Map order stays least-recently-written first.
  lastActiveBySession.delete(key)
  lastActiveBySession.set(key, now)
  if (lastActiveBySession.size <= MAX_TRACKED_SESSIONS) return
  const oldest = lastActiveBySession.keys().next()
  if (oldest.done !== true) lastActiveBySession.delete(oldest.value)
}

/** When a session last did something, or undefined when it never has. */
export function sessionLastActiveAt(sessionId: string | undefined): number | undefined {
  if (sessionId === undefined || sessionId.trim() === '') return undefined
  return lastActiveBySession.get(sessionId.trim())
}

/** Forget one session's activity, or all of it. Test seam and teardown. */
export function resetSessionActivity(sessionId?: string): void {
  if (sessionId === undefined) {
    lastActiveBySession.clear()
    return
  }
  lastActiveBySession.delete(sessionId.trim())
}

export type { CacheHintDecision, CacheHintInput } from '../../common/cache-hint.ts'

/** Hint only after idle past the measured TTL and for a context large enough that reprocessing is visible. */
export function evaluateCacheHint(input: CacheHintInput): CacheHintDecision {
  return evaluateSharedCacheHint({
    ...input,
    ttlMs: input.ttlMs ?? CACHE_TTL_MS,
    minTokensToHint: input.minTokensToHint ?? MIN_TOKENS_TO_HINT,
  })
}
