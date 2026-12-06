/**
 * Host metadata, NEVER a wire cap. Defaults must fit compaction-basic's policy;
 * callers keep their original fallback when metadata is omitted, and explicit
 * request caps win.
 */
export function outputReservation(contextWindow: number, maxTokens: number): { defaultMaxTokens?: number } {
  const messageBudget = contextWindow - maxTokens
  const threshold = Math.floor(Math.min(contextWindow * 0.8, messageBudget - 65_536))
  const retain = Math.floor(messageBudget * 0.16)
  return Number.isSafeInteger(maxTokens) && maxTokens > 0 && threshold > 0 && retain < threshold
    ? { defaultMaxTokens: maxTokens }
    : {}
}
