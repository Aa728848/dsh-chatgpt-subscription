// adapter 在 finally 路径调用，本层永不抛出；坏输入只降级为中性返回值。

import { CACHE_WARMUP_DEFAULTS, type CacheWarmupUsage } from './contracts.ts'
import { resetAcpCountersForTests } from './acp-counters.ts'

export interface CacheWarmupUsageState {
  sessionId: string
  reports: number
  consecutiveHits: number
  hitRatio: number
  lastAt?: number
}

export interface CacheWarmupUsageSessionSummary {
  sessionId: string
  reports: number
  lastAt: number
  hitRatio: number
}

const registry = new Map<string, readonly CacheWarmupUsage[]>()
const versions = new Map<string, number>()
const DEFAULT_USAGE_PROVIDER = 'kimi-code'

function usageScopeKey(sessionId: string, provider?: string): string {
  const normalized = provider?.trim() || DEFAULT_USAGE_PROVIDER
  return normalized + ':' + sessionId
}

function neutralState(sessionId: string): CacheWarmupUsageState {
  return { sessionId, reports: 0, consecutiveHits: 0, hitRatio: 0 }
}

function finiteCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

// 分母必须是 inputTokens + cacheReadTokens：两者是互斥两半；用 totalTokens 会让命中率随无关字段漂移。
export function cacheWarmupHitRatio(usage: { inputTokens: number; cacheReadTokens: number }): number {
  try {
    const input = finiteCount(usage.inputTokens)
    const cached = finiteCount(usage.cacheReadTokens)
    if (cached <= 0) return 0
    const total = input + cached
    if (total <= 0) return 0
    return Math.min(1, cached / total)
  } catch {
    return 0
  }
}

const BENIGN_LIFECYCLE_CAUSES = new Set(['stable', 'first-request'])

export function isWarmupHitReport(
  report: CacheWarmupUsage,
  previous?: CacheWarmupUsage,
): boolean {
  if (cacheWarmupHitRatio(report) >= CACHE_WARMUP_DEFAULTS.hitRatioThreshold) return true
  if (report.blockAlignedContinuation === false) return false
  if (previous === undefined || previous === null) return false
  const prevDrift = previous.driftCause
  if (typeof prevDrift === 'string' && prevDrift.trim() !== '' && !BENIGN_LIFECYCLE_CAUSES.has(prevDrift)) {
    return false
  }
  const cached = finiteCount(report.cacheReadTokens)
  const prevCached = finiteCount(previous.cacheReadTokens)
  const fresh = finiteCount(report.inputTokens)
  if (cached < CACHE_WARMUP_DEFAULTS.retainedPrefixMinCachedTokens) return false
  if (prevCached < CACHE_WARMUP_DEFAULTS.retainedPrefixMinCachedTokens) return false
  if (cached < prevCached) return false
  if (fresh <= CACHE_WARMUP_DEFAULTS.retainedPrefixMaxFreshTokens) return true
  // 长会话稳态延续：上一轮全部输入（prevCached + prevFresh）的 256-token 完整块在本轮
  // 100% 命中缓存且缓存块数实际增长（cached > prevCached），仅因本轮追加了大工具输出
  // 导致分母增大（如 687104 cached + 22991 input = 96.76%），不视为缓存失效。
  const prevFresh = finiteCount(previous.inputTokens)
  const prevAlignedTotal = Math.floor((prevCached + prevFresh) / 256) * 256
  if (prevCached >= 4096 && cached > prevCached && cached >= prevAlignedTotal) {
    return true
  }
  return false
}

export function consecutiveWarmupHits(reports: readonly CacheWarmupUsage[]): number {
  try {
    if (!Array.isArray(reports)) return 0
    let hits = 0
    for (let index = reports.length - 1; index >= 0; index -= 1) {
      const report = reports[index]
      if (report === undefined || report === null) break
      const drift = report.driftCause
      if (typeof drift === 'string' && drift.trim() !== '' && !BENIGN_LIFECYCLE_CAUSES.has(drift)) break
      const previous = index > 0 ? reports[index - 1] : undefined
      if (!isWarmupHitReport(report, previous)) break
      hits += 1
    }
    return hits
  } catch {
    return 0
  }
}

function normalizeUsage(input: CacheWarmupUsage | null | undefined): CacheWarmupUsage | undefined {
  if (input === null || input === undefined || typeof input !== 'object') return undefined
  const sessionId = input.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return undefined
  const driftCause = typeof input.driftCause === 'string' && input.driftCause.trim() !== '' ? input.driftCause : undefined
  const at = typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now()
  const normalized: CacheWarmupUsage = {
    sessionId,
    provider: typeof input.provider === 'string' && input.provider.trim() !== '' ? input.provider.trim() : DEFAULT_USAGE_PROVIDER,
    ...(typeof input.model === 'string' && input.model.trim() ? { model: input.model.trim() } : {}),
    inputTokens: finiteCount(input.inputTokens),
    cacheReadTokens: finiteCount(input.cacheReadTokens),
    outputTokens: finiteCount(input.outputTokens),
    totalTokens: finiteCount(input.totalTokens),
    at,
  }
  if (driftCause !== undefined) normalized.driftCause = driftCause
  if (typeof input.cacheTtlMs === 'number' && Number.isFinite(input.cacheTtlMs) && input.cacheTtlMs > 0) normalized.cacheTtlMs = input.cacheTtlMs
  if (typeof input.blockAlignedContinuation === 'boolean') normalized.blockAlignedContinuation = input.blockAlignedContinuation
  return normalized
}

function stateOf(sessionId: string, reports: readonly CacheWarmupUsage[]): CacheWarmupUsageState {
  const last = reports[reports.length - 1]
  return {
    sessionId,
    reports: reports.length,
    consecutiveHits: consecutiveWarmupHits(reports),
    hitRatio: last === undefined ? 0 : cacheWarmupHitRatio(last),
    lastAt: last?.at,
  }
}

export function recordCacheWarmupUsage(input: CacheWarmupUsage): CacheWarmupUsageState {
  let sessionId = ''
  let provider: string | undefined
  try {
    const usage = normalizeUsage(input)
    if (usage === undefined) return neutralState('')
    sessionId = usage.sessionId
    provider = usage.provider
    const scope = usageScopeKey(usage.sessionId, usage.provider)
    const previous = registry.get(scope)
    // Only the current contiguous model run can prove a warm prefix, even after A → B → A.
    const kept = previous && previous.at(-1)?.model === usage.model ? [...previous] : []
    kept.push(Object.freeze({ ...usage }) as CacheWarmupUsage)
    while (kept.length > CACHE_WARMUP_DEFAULTS.maxUsageReportsPerSession) kept.shift()
    // 命中即移到队尾，保持 Map 的插入顺序就是 LRU 顺序。
    if (previous !== undefined) registry.delete(scope)
    registry.set(scope, Object.freeze(kept))
    versions.set(scope, (versions.get(scope) ?? 0) + 1)
    while (registry.size > CACHE_WARMUP_DEFAULTS.maxUsageSessions) {
      const oldest = registry.keys().next()
      if (oldest.done === true) break
      registry.delete(oldest.value)
      versions.delete(oldest.value)
    }
    return stateOf(usage.sessionId, kept)
  } catch {
    try {
      if (sessionId !== '') registry.delete(usageScopeKey(sessionId, provider))
    } catch {
      // 登记表本身不可用：放弃这次状态更新，绝不影响请求路径。
    }
    return neutralState(sessionId)
  }
}

export function cacheWarmupModelChanged(sessionId: string, provider?: string, model?: string): boolean {
  if (!model) return false
  const last = registry.get(usageScopeKey(sessionId, provider))?.at(-1)?.model
  return !!last && last !== model.trim()
}

export function cacheWarmupUsageReports(sessionId: string, provider?: string, model?: string): readonly CacheWarmupUsage[] {
  try {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    const reports = registry.get(usageScopeKey(sessionId, provider))
    return reports === undefined || cacheWarmupModelChanged(sessionId, provider, model) ? [] : [...reports]
  } catch {
    return []
  }
}

export function cacheWarmupUsageSessions(): CacheWarmupUsageSessionSummary[] {
  try {
    const summaries: CacheWarmupUsageSessionSummary[] = []
    for (const reports of registry.values()) {
      const sample = reports[0]
      if (sample === undefined) continue
      const last = reports[reports.length - 1]!
      summaries.push({ sessionId: sample.sessionId, reports: reports.length, lastAt: last.at, hitRatio: cacheWarmupHitRatio(last) })
    }
    summaries.sort((left, right) => right.lastAt - left.lastAt)
    return summaries
  } catch {
    return []
  }
}

export function cacheWarmupUsageVersion(sessionId: string, provider?: string): number {
  try {
    if (typeof sessionId !== 'string' || sessionId === '') return 0
    return versions.get(usageScopeKey(sessionId, provider)) ?? 0
  } catch {
    return 0
  }
}

export function clearCacheWarmupUsage(sessionId: string): void {
  try {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const suffix = ':' + sessionId
    for (const key of [...registry.keys()]) {
      if (key.endsWith(suffix)) {
        registry.delete(key)
        versions.delete(key)
      }
    }
  } catch {
    // 清理失败不阻断会话删除广播。
  }
}

export function resetCacheWarmupForTests(): void {
  try {
    registry.clear()
    versions.clear()
    resetAcpCountersForTests()
  } catch {
    // 清不掉也不该让测试之外的世界受影响。
  }
}
