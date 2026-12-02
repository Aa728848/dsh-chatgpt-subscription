import type { TokenUsage } from '../../common/llm-compat.ts'

/** Process-local cache accounting from the normalized Responses usage. */
export interface ChatGptApiCacheStatsSnapshot {
  requests: number
  measuredRequests: number
  inputTokens: number
  measuredInputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  lastAt: number | null
}

export class ChatGptApiCacheStats {
  private requests = 0
  private measuredRequests = 0
  private inputTokens = 0
  private measuredInputTokens = 0
  private cachedTokens = 0
  private cacheWriteTokens = 0
  private lastAt: number | null = null

  record(usage: TokenUsage | null): void {
    if (usage === null) return
    this.requests += 1
    const cached = usage.cacheReadTokens
    const written = usage.cacheWriteTokens
    const totalInput = usage.inputTokens + (cached ?? 0) + (written ?? 0)
    this.inputTokens += totalInput
    this.cacheWriteTokens += written ?? 0
    if (cached !== undefined) {
      this.measuredRequests += 1
      this.measuredInputTokens += totalInput
      this.cachedTokens += cached
    }
    this.lastAt = Date.now()
  }

  snapshot(): ChatGptApiCacheStatsSnapshot {
    return {
      requests: this.requests,
      measuredRequests: this.measuredRequests,
      inputTokens: this.inputTokens,
      measuredInputTokens: this.measuredInputTokens,
      cachedTokens: this.cachedTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      lastAt: this.lastAt,
    }
  }
}
