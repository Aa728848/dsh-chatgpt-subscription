import type { ArkCacheStatsDto } from '../../../shared/volcengine-ark-contracts.ts'

export interface ArkCacheUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

const zero = (): ArkCacheStatsDto => ({
  requests: 0,
  missedInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
})
let totals = zero()
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0

/** Zero is a measurement, so a zero-denominator hit rate stays a placeholder (see the shared checklist rule). */
export function recordArkCacheUsage(usage: ArkCacheUsage): void {
  totals = {
    requests: totals.requests + 1,
    missedInputTokens: totals.missedInputTokens + count(usage.inputTokens),
    cacheReadTokens: totals.cacheReadTokens + count(usage.cacheReadTokens),
    cacheWriteTokens: totals.cacheWriteTokens + count(usage.cacheWriteTokens),
    outputTokens: totals.outputTokens + count(usage.outputTokens),
    reasoningTokens: totals.reasoningTokens + count(usage.reasoningTokens),
  }
}
export function readArkCacheStats(): ArkCacheStatsDto | undefined {
  return totals.requests === 0 ? undefined : { ...totals }
}
export function resetArkCacheStats(): void { totals = zero() }
export function arkPromptTokens(usage: Pick<ArkCacheUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  return count(usage.inputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens)
}
