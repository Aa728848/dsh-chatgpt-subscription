import type { OpenCodeZenCacheStatsDto } from '../../../shared/opencode-zen-contracts.ts'

export interface OpenCodeZenCacheUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

const zero = (): OpenCodeZenCacheStatsDto => ({
  requests: 0,
  missedInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
})
let totals = zero()
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0

/** Zero is a measurement, so a zero-denominator hit rate stays a placeholder and never renders as 0%. */
export function recordOpenCodeZenCacheUsage(usage: OpenCodeZenCacheUsage): void {
  totals = {
    requests: totals.requests + 1,
    missedInputTokens: totals.missedInputTokens + count(usage.inputTokens),
    cacheReadTokens: totals.cacheReadTokens + count(usage.cacheReadTokens),
    cacheWriteTokens: totals.cacheWriteTokens + count(usage.cacheWriteTokens),
    outputTokens: totals.outputTokens + count(usage.outputTokens),
    reasoningTokens: totals.reasoningTokens + count(usage.reasoningTokens),
  }
}
export function readOpenCodeZenCacheStats(): OpenCodeZenCacheStatsDto | undefined {
  return totals.requests === 0 ? undefined : { ...totals }
}
export function resetOpenCodeZenCacheStats(): void { totals = zero() }
export function openCodeZenPromptTokens(usage: Pick<OpenCodeZenCacheUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  return count(usage.inputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens)
}
