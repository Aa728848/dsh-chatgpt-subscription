import type { QianfanCacheStatsDto } from '../../../shared/qianfan-token-plan-contracts.ts'

export interface QianfanCacheUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

const zero = (): QianfanCacheStatsDto => ({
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
export function recordQianfanCacheUsage(usage: QianfanCacheUsage): void {
  totals = {
    requests: totals.requests + 1,
    missedInputTokens: totals.missedInputTokens + count(usage.inputTokens),
    cacheReadTokens: totals.cacheReadTokens + count(usage.cacheReadTokens),
    cacheWriteTokens: totals.cacheWriteTokens + count(usage.cacheWriteTokens),
    outputTokens: totals.outputTokens + count(usage.outputTokens),
    reasoningTokens: totals.reasoningTokens + count(usage.reasoningTokens),
  }
}
export function readQianfanCacheStats(): QianfanCacheStatsDto | undefined {
  return totals.requests === 0 ? undefined : { ...totals }
}
export function resetQianfanCacheStats(): void { totals = zero() }
export function qianfanPromptTokens(usage: Pick<QianfanCacheUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  return count(usage.inputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens)
}
