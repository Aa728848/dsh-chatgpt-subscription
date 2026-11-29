/**
 * Prefix-cache statistics for the Copilot line.
 *
 * Copilot's chat endpoint reports usage but publishes no cache-hit counter of
 * its own, so the only honest figure is the one derived from what it does
 * report (`prompt_tokens_details.cached_tokens` when present). When the
 * denominator is zero the rate is UNKNOWN, not 0%: a placeholder is rendered
 * instead of a fabricated number.
 */
export interface CopilotUsageReading {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  at: number
}

export interface CopilotCacheStats {
  requests: number
  inputTokens: number
  cachedTokens: number
  /** Cache-read share of the prompt, 0-100 — or null when nothing was measured. */
  hitRatePercent: number | null
  lastReadingAt: number | null
}

const readings: CopilotUsageReading[] = []
const MAX_READINGS = 500

export function recordCopilotCacheUsage(reading: CopilotUsageReading): void {
  readings.push(reading)
  if (readings.length > MAX_READINGS) readings.splice(0, readings.length - MAX_READINGS)
}

export function copilotCacheStats(): CopilotCacheStats {
  const requests = readings.length
  const inputTokens = readings.reduce((sum, reading) => sum + reading.inputTokens, 0)
  const cachedTokens = readings.reduce((sum, reading) => sum + reading.cachedTokens, 0)
  return {
    requests,
    inputTokens,
    cachedTokens,
    // Zero denominator: unknown. Never 0%.
    hitRatePercent: inputTokens === 0 ? null : Math.min(100, Math.max(0, cachedTokens / inputTokens * 100)),
    lastReadingAt: requests === 0 ? null : readings[requests - 1].at,
  }
}

export function resetCopilotCacheStats(): void { readings.length = 0 }
