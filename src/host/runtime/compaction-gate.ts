/**
 * 「全部任务完成后压缩」与双水位压缩的纯判定：输入开关、阈值/水位、在跑任务与
 * 缓存剩余窗口，输出跳过原因或水位状态。策略只对显式开启的线路与一次性开关生效。
 */
import type { CompactionWatermarkStatus, ModelCapabilityTier } from '../../shared/runtime-meter.ts'

/** 压缩阈值在插件 Config 里的字段名，必须与 `src/index.ts` 的 schema 完全一致。 */
export const COMPACT_AFTER_TASKS_THRESHOLD_SETTING = 'compactAfterTasksThreshold'

export const COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT = 0

/** 默认软水位比例（占 DSH 实际可用压缩上限 60%）；设为 0 表示禁用比例软水位。 */
export const COMPACT_SOFT_RATIO_DEFAULT = 0.6

/** 默认硬水位比例（占 DSH 实际可用压缩上限 95%，保证在 DSH 硬触发之前告警）。 */
export const COMPACT_HARD_RATIO_DEFAULT = 0.95

/** 对齐 `@deepseek-ai/dsh-compaction-basic` 的默认窗口压缩上限参数。 */
export const DSH_COMPACTION_THRESHOLD_RATIO = 0.8
export const DSH_COMPACTION_HEADROOM_TOKENS = 65_536
export const DSH_COMPACTION_RETAIN_RATIO = 0.16

export const COMPACT_SOFT_RATIO_MIN = 0.3

export const COMPACT_SOFT_RATIO_MAX = 0.8

interface ConfigRef<T> {
  get(): T | undefined
}

export interface CompactGateConfigFields {
  compactAfterTasksThreshold?: number | ConfigRef<number> | undefined
  compactSoftRatio?: number | ConfigRef<number> | undefined
  compactBeforeCacheExpiry?: boolean | ConfigRef<boolean> | undefined
  compactionRouteSkipWarmCache?: boolean | ConfigRef<boolean> | undefined
  rollingCompaction?: boolean | ConfigRef<boolean> | undefined
  deferredBatchPruning?: boolean | ConfigRef<boolean> | undefined
}

function readConfigField<T>(field: T | ConfigRef<T> | undefined): unknown {
  if (field !== null && typeof field === 'object' && typeof (field as ConfigRef<T>).get === 'function') {
    try {
      return (field as ConfigRef<T>).get()
    } catch {
      return undefined
    }
  }
  return field
}

export function resolveCompactThreshold(config?: CompactGateConfigFields): number {
  const value = readConfigField(config?.compactAfterTasksThreshold)
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT
}

export function resolveCompactSoftRatio(config?: CompactGateConfigFields): number {
  const value = readConfigField(config?.compactSoftRatio)
  if (typeof value !== 'number' || !Number.isFinite(value)) return COMPACT_SOFT_RATIO_DEFAULT
  if (value === 0) return 0
  if (value < COMPACT_SOFT_RATIO_MIN || value > COMPACT_SOFT_RATIO_MAX) return COMPACT_SOFT_RATIO_DEFAULT
  return Math.round(value * 100) / 100
}

export function resolveCompactBeforeCacheExpiry(config?: CompactGateConfigFields): boolean {
  return readConfigField(config?.compactBeforeCacheExpiry) !== false
}

export function resolveCompactionRouteSkipWarmCache(config?: CompactGateConfigFields): boolean {
  return readConfigField(config?.compactionRouteSkipWarmCache) !== false
}

export function resolveRollingCompaction(config?: CompactGateConfigFields): boolean {
  return readConfigField(config?.rollingCompaction) !== false
}

export function resolveDeferredBatchPruning(config?: CompactGateConfigFields): boolean {
  return readConfigField(config?.deferredBatchPruning) === true
}

/** 跳过原因；`undefined` 表示这次应当压缩。 */
export type CompactionSkipReason = 'off' | 'keepalive-pending' | 'other-tier' | 'below-threshold'

export interface TaskCompleteFacts {
  readonly enabled: boolean
  readonly threshold: number
  readonly pendingWork: boolean
  readonly contextTokens?: number | undefined
  readonly writtenTtlMs?: number | undefined
  readonly keepaliveTtlMs?: number | undefined
}

export function belowThreshold(threshold: number, contextTokens: number | undefined): boolean {
  return threshold > 0 && contextTokens !== undefined && contextTokens < threshold
}

/** 主会话的一次性判定：返回跳过原因，或 undefined 表示现在压缩。 */
export function taskCompleteSkipReason(facts: TaskCompleteFacts): CompactionSkipReason | undefined {
  if (!facts.enabled) return 'off'
  if (facts.pendingWork) return 'keepalive-pending'
  if (facts.writtenTtlMs !== undefined && facts.keepaliveTtlMs !== undefined && facts.writtenTtlMs !== facts.keepaliveTtlMs) {
    return 'other-tier'
  }
  if (belowThreshold(facts.threshold, facts.contextTokens)) return 'below-threshold'
  return undefined
}

export type ArmedTaskDecision = 'normal' | 'hold' | 'compact' | 'skip'

export interface ArmedTaskFacts {
  readonly enabled: boolean
  readonly pendingWork: boolean
  /** 线路与阈值是否允许现在压缩；与 pendingWork 分开，避免把「等」误判成「跳过」。 */
  readonly eligible: boolean
}

/**
 * 一次性「本轮结束后压缩」的线路策略：normal 按原规则、hold 等待任务、
 * compact 现在压缩并关闭、skip 关闭但不压缩。
 */
export function armedTaskDecision(facts: ArmedTaskFacts | undefined): ArmedTaskDecision {
  if (facts === undefined || !facts.enabled) return 'normal'
  if (facts.pendingWork) return 'hold'
  return facts.eligible ? 'compact' : 'skip'
}

export interface DshCompactionCeilingInput {
  readonly contextWindow?: number | undefined
  /** Effective completion reservation (`header.config.maxTokens ?? info.defaultMaxTokens ?? 0`). */
  readonly reservedOutputTokens?: number | undefined
  readonly headroomTokens?: number | undefined
  readonly thresholdRatio?: number | undefined
}

/** Exact pressure limit after DSH resolves the route policy. Never discard a real output reservation. */
export function dshPressureThreshold(
  contextWindow: number, reservedOutputTokens: number, headroomTokens: number, thresholdRatio: number,
): number | undefined {
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0
    || !Number.isSafeInteger(reservedOutputTokens) || reservedOutputTokens < 0
    || !Number.isSafeInteger(headroomTokens) || headroomTokens < 0
    || !Number.isFinite(thresholdRatio) || thresholdRatio <= 0 || thresholdRatio > 1) return undefined
  const threshold = Math.floor(Math.min(contextWindow * thresholdRatio, contextWindow - reservedOutputTokens - headroomTokens))
  return threshold > 0 ? threshold : undefined
}

/** Meter and soft-watermark estimates tolerate incomplete reservations on small windows. */
export function resolveDshCompactionCeiling(
  input: DshCompactionCeilingInput,
): number | undefined {
  const window = input.contextWindow
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return undefined
  const thresholdRatio = typeof input.thresholdRatio === 'number'
    && Number.isFinite(input.thresholdRatio)
    && input.thresholdRatio > 0
    && input.thresholdRatio <= 1
    ? input.thresholdRatio
    : DSH_COMPACTION_THRESHOLD_RATIO
  const headroom = typeof input.headroomTokens === 'number'
    && Number.isFinite(input.headroomTokens)
    && input.headroomTokens >= 0
    ? Math.floor(input.headroomTokens)
    : DSH_COMPACTION_HEADROOM_TOKENS
  const reserved = typeof input.reservedOutputTokens === 'number'
    && Number.isFinite(input.reservedOutputTokens)
    && input.reservedOutputTokens > 0
    ? Math.floor(input.reservedOutputTokens)
    : 0

  const windowCap = window * thresholdRatio
  const tryBudget = (res: number): number | undefined => {
    const threshold = dshPressureThreshold(window, res, headroom, thresholdRatio)
    const retain = Math.floor((window - res) * DSH_COMPACTION_RETAIN_RATIO)
    return threshold !== undefined && retain < threshold ? threshold : undefined
  }

  if (reserved > 0) {
    const withReserved = tryBudget(reserved)
    if (withReserved !== undefined) return withReserved
  }
  const withoutReserved = tryBudget(0)
  if (withoutReserved !== undefined) return withoutReserved
  return Math.max(1, Math.floor(windowCap))
}

export interface CompactionWatermarkInput {
  readonly contextTokens?: number | undefined
  readonly contextWindow?: number | undefined
  /** Effective completion token reservation subtracted by DSH `compaction-basic`. */
  readonly reservedOutputTokens?: number | undefined
  readonly headroomTokens?: number | undefined
  readonly dshThresholdRatio?: number | undefined
  readonly capabilityTier?: ModelCapabilityTier | undefined
  readonly softRatio?: number | undefined
  readonly hardRatio?: number | undefined
  /** Remaining milliseconds until the current provider prefix cache expires. */
  readonly cacheRemainingMs?: number | undefined
  readonly cacheTtlMs?: number | undefined
  readonly compactBeforeCacheExpiry?: boolean | undefined
}

export interface CompactionWatermarkEvaluation {
  readonly status: CompactionWatermarkStatus
  /** Ratio against DSH's effective compaction ceiling (`contextTokens / effectiveCeilingTokens`). */
  readonly ratio?: number
  /** Ratio against the raw model context window (`contextTokens / contextWindow`). */
  readonly windowRatio?: number
  /** Effective DSH compaction threshold ceiling in tokens. */
  readonly effectiveCeilingTokens?: number
  readonly softThresholdTokens?: number
  readonly hardThresholdTokens?: number
  readonly effectiveSoftRatio: number
  readonly effectiveHardRatio: number
  readonly shouldCompactAtMilestone: boolean
  readonly shouldCompactBeforeExpiry: boolean
  readonly shouldCompactImmediately: boolean
}

/** Adjust the soft watermark slightly by exact capability tier without crossing hard bounds. */
export function effectiveSoftWatermarkRatio(
  baseSoftRatio: number,
  capabilityTier?: ModelCapabilityTier,
): number {
  if (!Number.isFinite(baseSoftRatio) || baseSoftRatio <= 0) return 0
  const clampedBase = Math.min(COMPACT_SOFT_RATIO_MAX, Math.max(COMPACT_SOFT_RATIO_MIN, baseSoftRatio))
  if (capabilityTier === 'frontier') {
    return Math.round(Math.min(COMPACT_SOFT_RATIO_MAX, clampedBase + 0.05) * 100) / 100
  }
  if (capabilityTier === 'lightweight') {
    return Math.round(Math.max(0.35, clampedBase - 0.1) * 100) / 100
  }
  return Math.round(clampedBase * 100) / 100
}

/** Lead window before cache TTL expiry in which soft-watermark compaction should run while still warm. */
export function cacheExpiryLeadWindowMs(cacheTtlMs: number): number {
  if (!Number.isFinite(cacheTtlMs) || cacheTtlMs <= 0) return 0
  const proportional = Math.round(cacheTtlMs * 0.15)
  const bounded = Math.min(300_000, Math.max(60_000, proportional))
  return Math.min(bounded, Math.floor(cacheTtlMs * 0.4))
}

/** Pure check for whether a session's server-side prefix cache is still within its TTL window. */
export function isSessionCacheWarm(
  lastActiveAt: number | undefined,
  ttlMs: number | undefined,
  now: number,
): boolean {
  if (
    typeof lastActiveAt !== 'number' || !Number.isFinite(lastActiveAt) || lastActiveAt <= 0
    || typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0
    || !Number.isFinite(now)
  ) {
    return false
  }
  const age = now - lastActiveAt
  return age >= 0 && age < ttlMs
}

/**
 * Evaluate dual-watermark compaction state against DSH's real compaction ceiling
 * (after subtracting reserved completion tokens and headroom).
 * Monotonic in `contextTokens`: higher token usage never reduces watermark severity.
 */
export function evaluateCompactionWatermarks(
  input: CompactionWatermarkInput,
): CompactionWatermarkEvaluation {
  const baseSoft = input.softRatio === undefined ? COMPACT_SOFT_RATIO_DEFAULT : input.softRatio
  const effectiveSoftRatio = effectiveSoftWatermarkRatio(baseSoft, input.capabilityTier)
  const rawHard = input.hardRatio === undefined || !Number.isFinite(input.hardRatio)
    ? COMPACT_HARD_RATIO_DEFAULT
    : input.hardRatio
  const minHard = Math.max(0.5, effectiveSoftRatio > 0 ? effectiveSoftRatio + 0.05 : 0.5)
  const effectiveHardRatio = Math.round(Math.min(1, Math.max(minHard, rawHard)) * 100) / 100

  const tokens = input.contextTokens
  const window = input.contextWindow
  const effectiveCeilingTokens = resolveDshCompactionCeiling({
    contextWindow: window,
    reservedOutputTokens: input.reservedOutputTokens,
    headroomTokens: input.headroomTokens,
    thresholdRatio: input.dshThresholdRatio,
  })
  if (
    typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0
    || typeof window !== 'number' || !Number.isFinite(window) || window <= 0
    || effectiveCeilingTokens === undefined
  ) {
    return {
      status: 'normal',
      effectiveSoftRatio,
      effectiveHardRatio,
      shouldCompactAtMilestone: false,
      shouldCompactBeforeExpiry: false,
      shouldCompactImmediately: false,
    }
  }

  const ratio = tokens / effectiveCeilingTokens
  const windowRatio = tokens / window
  const softThresholdTokens = effectiveSoftRatio > 0
    ? Math.floor(effectiveCeilingTokens * effectiveSoftRatio)
    : undefined
  const hardThresholdTokens = Math.floor(effectiveCeilingTokens * effectiveHardRatio)
  const ceilingFields = {
    ratio,
    windowRatio,
    effectiveCeilingTokens,
    ...(softThresholdTokens === undefined ? {} : { softThresholdTokens }),
    hardThresholdTokens,
  }

  if (ratio >= effectiveHardRatio) {
    return {
      status: 'hard-limit',
      ...ceilingFields,
      effectiveSoftRatio,
      effectiveHardRatio,
      shouldCompactAtMilestone: true,
      shouldCompactBeforeExpiry: false,
      shouldCompactImmediately: true,
    }
  }

  if (effectiveSoftRatio > 0 && ratio >= effectiveSoftRatio) {
    const expiryEnabled = input.compactBeforeCacheExpiry !== false
    const leadMs = typeof input.cacheTtlMs === 'number' ? cacheExpiryLeadWindowMs(input.cacheTtlMs) : 0
    const expiringSoon = expiryEnabled
      && leadMs > 0
      && typeof input.cacheRemainingMs === 'number'
      && Number.isFinite(input.cacheRemainingMs)
      && input.cacheRemainingMs > 0
      && input.cacheRemainingMs <= leadMs
    return {
      status: expiringSoon ? 'soft-cache-expiring' : 'soft-milestone',
      ...ceilingFields,
      effectiveSoftRatio,
      effectiveHardRatio,
      shouldCompactAtMilestone: true,
      shouldCompactBeforeExpiry: expiringSoon,
      shouldCompactImmediately: false,
    }
  }

  return {
    status: 'normal',
    ...ceilingFields,
    effectiveSoftRatio,
    effectiveHardRatio,
    shouldCompactAtMilestone: false,
    shouldCompactBeforeExpiry: false,
    shouldCompactImmediately: false,
  }
}

export interface IdleExpiryCompactionPlanInput {
  readonly enabled: boolean
  readonly pendingWork: boolean
  readonly unfinishedWork?: boolean
  readonly contextTokens?: number | undefined
  readonly contextWindow?: number | undefined
  readonly reservedOutputTokens?: number | undefined
  readonly capabilityTier?: ModelCapabilityTier | undefined
  readonly softRatio?: number | undefined
  readonly fixedThreshold?: number | undefined
  readonly cacheTtlMs?: number | undefined
  readonly cacheRemainingMs?: number | undefined
  /** True when the cache is warm or expiring; false when cold, infinite, or unknown. */
  readonly cacheAlive: boolean
}

export type IdleExpiryCompactionPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'compact-now' }
  | { readonly kind: 'schedule'; readonly delayMs: number }

/**
 * Pure planner for the one-shot idle pre-expiry compaction watchdog.
 * Schedules compaction to fire right when an idle session enters its cache pre-expiry
 * lead window (e.g. minute 4 of a 5m tier, minute 55 of a 1h tier) instead of interrupting
 * active back-and-forth turns or letting the warm cache expire unused.
 */
export function planIdleExpiryCompaction(
  input: IdleExpiryCompactionPlanInput,
): IdleExpiryCompactionPlan {
  if (!input.enabled || input.pendingWork || !input.cacheAlive) {
    return { kind: 'none' }
  }
  const fixedThreshold = input.fixedThreshold ?? 0
  if (belowThreshold(fixedThreshold, input.contextTokens)) {
    return { kind: 'none' }
  }
  const ttlMs = input.cacheTtlMs
  const remainingMs = input.cacheRemainingMs
  if (
    typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0
    || typeof remainingMs !== 'number' || !Number.isFinite(remainingMs) || remainingMs <= 0
  ) {
    return { kind: 'none' }
  }
  const watermark = evaluateCompactionWatermarks({
    contextTokens: input.contextTokens,
    contextWindow: input.contextWindow,
    reservedOutputTokens: input.reservedOutputTokens,
    capabilityTier: input.capabilityTier,
    softRatio: input.softRatio,
    cacheTtlMs: ttlMs,
    cacheRemainingMs: remainingMs,
    compactBeforeCacheExpiry: true,
  })
  if (!watermark.shouldCompactAtMilestone) {
    return { kind: 'none' }
  }
  const normalLead = cacheExpiryLeadWindowMs(ttlMs)
  if (normalLead <= 0) return { kind: 'none' }
  // Give unverified edits and failed checks more time for a follow-up before the idle watchdog runs.
  const leadMs = input.unfinishedWork ? Math.min(normalLead, 60_000) : normalLead
  if (remainingMs <= leadMs) {
    return { kind: 'compact-now' }
  }
  return {
    kind: 'schedule',
    delayMs: Math.max(1, Math.ceil(remainingMs - leadMs)),
  }
}
