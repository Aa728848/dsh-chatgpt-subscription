export interface Sub2ApiCacheStats {
  requests: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  lastAt: number | null
}

let stats: Sub2ApiCacheStats = {
  requests: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, lastAt: null,
}

export function recordSub2ApiUsage(usage: {
  inputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
}): void {
  stats = {
    requests: stats.requests + 1,
    inputTokens: stats.inputTokens + (usage.inputTokens ?? 0),
    cacheReadTokens: stats.cacheReadTokens + (usage.cacheReadTokens ?? 0),
    cacheWriteTokens: stats.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    outputTokens: stats.outputTokens + (usage.outputTokens ?? 0),
    lastAt: Date.now(),
  }
}

export function readSub2ApiCacheStats(): Sub2ApiCacheStats {
  return { ...stats }
}

export function resetSub2ApiCacheStats(): void {
  stats = { requests: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, lastAt: null }
}

/** A hit rate exists only when the upstream reported a denominator; zero is a measured value, absence is not. */
export function sub2ApiCacheHitRatio(snapshot: Sub2ApiCacheStats): number | null {
  const denominator = snapshot.inputTokens + snapshot.cacheReadTokens + snapshot.cacheWriteTokens
  return denominator === 0 ? null : snapshot.cacheReadTokens / denominator
}