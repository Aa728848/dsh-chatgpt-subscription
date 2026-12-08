/**
 * Shared process-local prefix-cache token counters for single-key / pooled providers.
 * Zero denominator stays unknown rather than inventing a 0% hit rate.
 */

export interface BasicCacheUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

export interface BasicCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface ExtendedCacheUsage extends BasicCacheUsage {
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  encryptedReplays: number
  missingEncryptedContent: number
}

export interface ExtendedCacheStatsDto extends BasicCacheStatsDto {
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  encryptedReplays: number
  missingEncryptedContent: number
}

const positiveInt = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0

export function promptTokensOf(
  usage: Pick<BasicCacheUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>,
): number {
  return positiveInt(usage.inputTokens) + positiveInt(usage.cacheReadTokens) + positiveInt(usage.cacheWriteTokens)
}

export function createBasicCacheStats<TDto extends BasicCacheStatsDto = BasicCacheStatsDto>() {
  const zero = (): BasicCacheStatsDto => ({
    requests: 0,
    missedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  })
  let totals = zero()
  return {
    record(usage: BasicCacheUsage): void {
      totals.requests += 1
      totals.missedInputTokens += positiveInt(usage.inputTokens)
      totals.cacheReadTokens += positiveInt(usage.cacheReadTokens)
      totals.cacheWriteTokens += positiveInt(usage.cacheWriteTokens)
      totals.outputTokens += positiveInt(usage.outputTokens)
      totals.reasoningTokens += positiveInt(usage.reasoningTokens)
    },
    read: (): TDto | undefined => (totals.requests === 0 ? undefined : ({ ...totals } as TDto)),
    reset(): void { totals = zero() },
    promptTokens: promptTokensOf,
  }
}

export function createExtendedCacheStats<TDto extends ExtendedCacheStatsDto = ExtendedCacheStatsDto>() {
  const zero = (): ExtendedCacheStatsDto => ({
    requests: 0,
    missedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    encryptedReplays: 0,
    missingEncryptedContent: 0,
  })
  let totals = zero()
  return {
    record(usage: ExtendedCacheUsage): void {
      totals.requests += 1
      totals.missedInputTokens += positiveInt(usage.inputTokens)
      totals.cacheReadTokens += positiveInt(usage.cacheReadTokens)
      totals.cacheWriteTokens += positiveInt(usage.cacheWriteTokens)
      totals.cacheWrite5mTokens += positiveInt(usage.cacheWrite5mTokens)
      totals.cacheWrite1hTokens += positiveInt(usage.cacheWrite1hTokens)
      totals.outputTokens += positiveInt(usage.outputTokens)
      totals.reasoningTokens += positiveInt(usage.reasoningTokens)
      totals.encryptedReplays += positiveInt(usage.encryptedReplays)
      totals.missingEncryptedContent += positiveInt(usage.missingEncryptedContent)
    },
    read: (): TDto | undefined => (totals.requests === 0 ? undefined : ({ ...totals } as TDto)),
    reset(): void { totals = zero() },
    promptTokens: promptTokensOf,
  }
}
