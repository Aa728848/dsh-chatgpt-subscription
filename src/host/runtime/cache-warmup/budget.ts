// 预算控制器是纯函数：只决定本次预览最多能占多少字符。
// 收紧或放开都不得改写已进入历史的 preview。

import { CACHE_WARMUP_DEFAULTS, type PreviewBudget } from './contracts.ts'
import { acpPreviewBudget } from './acp-counters.ts'
import {
  cacheWarmupHitRatio,
  cacheWarmupUsageReports,
  cacheWarmupModelChanged,
  cacheWarmupUsageSessions,
  consecutiveWarmupHits,
} from './usage.ts'

const WARMUP_BUDGET: PreviewBudget = Object.freeze({
  maxChars: CACHE_WARMUP_DEFAULTS.warmupMaxChars,
  warmup: true,
  consecutiveHits: 0,
  hitRatio: 0,
})

export interface CacheWarmupDurableHint {
  lastActiveAt?: number
  lastWarmedAt?: number | undefined
  consecutiveHits?: number
  hitRatio?: number
}

// 连续两次高命中且无 drift 才升到稳态；TTL 过期、没有报告或登记表异常立即退回预热预算。
export function cacheWarmupBudget(
  sessionId?: string,
  now: number = Date.now(),
  durable?: CacheWarmupDurableHint,
  provider?: string,
  model?: string,
): PreviewBudget {
  if (provider === 'antigravity-acp') return acpPreviewBudget(sessionId, model, now)
  try {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return { ...WARMUP_BUDGET }
    if (cacheWarmupModelChanged(sessionId, provider, model)) return { ...WARMUP_BUDGET }
    const reports = cacheWarmupUsageReports(sessionId, provider)
    if (reports.length === 0) {
      if (durable !== undefined && durable !== null && typeof durable === 'object') {
        const lastAt = durable.lastActiveAt
        const notExpired =
          typeof lastAt === 'number' &&
          Number.isFinite(lastAt) &&
          Number.isFinite(now) &&
          now - lastAt <= CACHE_WARMUP_DEFAULTS.cacheTtlMs
        const hits =
          notExpired && typeof durable.consecutiveHits === 'number' && Number.isFinite(durable.consecutiveHits) && durable.consecutiveHits > 0
            ? Math.floor(durable.consecutiveHits)
            : 0
        const hitRatio =
          typeof durable.hitRatio === 'number' && Number.isFinite(durable.hitRatio) && durable.hitRatio >= 0
            ? Math.min(1, durable.hitRatio)
            : 0
        const warmup = hits < CACHE_WARMUP_DEFAULTS.consecutiveHitsRequired
        return {
          maxChars: warmup ? CACHE_WARMUP_DEFAULTS.warmupMaxChars : CACHE_WARMUP_DEFAULTS.steadyStateMaxChars,
          warmup,
          consecutiveHits: hits,
          hitRatio,
        }
      }
      return { ...WARMUP_BUDGET }
    }
    const last = reports[reports.length - 1]
    if (last === undefined) return { ...WARMUP_BUDGET }
    const hitRatio = cacheWarmupHitRatio(last)
    const observedTtl = last.cacheTtlMs
    const effectiveTtl = typeof observedTtl === 'number' && Number.isFinite(observedTtl) && observedTtl > 0
      ? observedTtl : CACHE_WARMUP_DEFAULTS.cacheTtlMs
    // A confirmed replay extends the existing prefix without adding a turn or a hit.
    const warmedAt = durable?.lastWarmedAt
    const activityAt = warmedAt !== undefined && Number.isSafeInteger(warmedAt) && warmedAt <= now
      ? Math.max(last.at, warmedAt) : last.at
    const expired =
      Number.isFinite(activityAt) &&
      Number.isFinite(now) &&
      now - activityAt > effectiveTtl
    const consecutiveHits = expired ? 0 : consecutiveWarmupHits(reports)
    const warmup = consecutiveHits < CACHE_WARMUP_DEFAULTS.consecutiveHitsRequired
    return {
      maxChars: warmup ? CACHE_WARMUP_DEFAULTS.warmupMaxChars : CACHE_WARMUP_DEFAULTS.steadyStateMaxChars,
      warmup,
      consecutiveHits,
      hitRatio,
    }
  } catch {
    return { ...WARMUP_BUDGET }
  }
}

export interface CacheWarmupUsageTotals {
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  totalTokens: number
}

export interface CacheWarmupSnapshot {
  sessionId?: string
  budget: PreviewBudget
  defaults: typeof CACHE_WARMUP_DEFAULTS
  usage: {
    reports: number
    lastAt?: number
    hitRatio: number
    totals: CacheWarmupUsageTotals
    driftCauses: string[]
  }
  sessions: number
}

export function cacheWarmupSnapshot(sessionId?: string, now: number = Date.now(), provider?: string, model?: string): CacheWarmupSnapshot {
  const fallback: CacheWarmupSnapshot = {
    budget: { ...WARMUP_BUDGET },
    defaults: CACHE_WARMUP_DEFAULTS,
    usage: {
      reports: 0,
      hitRatio: 0,
      totals: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0 },
      driftCauses: [],
    },
    sessions: 0,
  }
  try {
    const budget = cacheWarmupBudget(sessionId, now, undefined, provider, model)
    const reports = typeof sessionId === 'string' && sessionId.trim() !== ''
      ? cacheWarmupUsageReports(sessionId, provider, model)
      : []
    const totals: CacheWarmupUsageTotals = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0 }
    const driftCauses: string[] = []
    for (const report of reports) {
      totals.inputTokens += report.inputTokens
      totals.cacheReadTokens += report.cacheReadTokens
      totals.outputTokens += report.outputTokens
      totals.totalTokens += report.totalTokens
      const drift = report.driftCause
      if (typeof drift === 'string' && drift !== '' && !driftCauses.includes(drift)) driftCauses.push(drift)
    }
    const last = reports[reports.length - 1]
    const snapshot: CacheWarmupSnapshot = {
      budget,
      defaults: CACHE_WARMUP_DEFAULTS,
      usage: {
        reports: reports.length,
        hitRatio: last === undefined ? 0 : cacheWarmupHitRatio(last),
        totals,
        driftCauses,
      },
      sessions: cacheWarmupUsageSessions().length,
    }
    if (last !== undefined) snapshot.usage.lastAt = last.at
    if (typeof sessionId === 'string' && sessionId.trim() !== '') snapshot.sessionId = sessionId
    return snapshot
  } catch {
    return fallback
  }
}
