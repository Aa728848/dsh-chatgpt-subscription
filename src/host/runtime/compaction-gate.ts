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

/** 旧代 `@deepseek-ai/dsh-compaction-basic` 的窗口压缩上限参数。 */
export const DSH_COMPACTION_THRESHOLD_RATIO = 0.8
export const DSH_COMPACTION_HEADROOM_TOKENS = 65_536
/** 当前 `@deepseek-ai/dsh-compaction-basic` 的窗口压缩上限参数。 */
export const DSH_COMPACTION_V2_THRESHOLD_RATIO = 0.9
export const DSH_COMPACTION_V2_HEADROOM_TOKENS = 32_768
export const DSH_COMPACTION_RETAIN_RATIO = 0.16

export const COMPACT_SOFT_RATIO_MIN = 0.3

export const COMPACT_SOFT_RATIO_MAX = 0.8

interface ConfigRef<T> {
  get(): T | undefined
}

export type CompactDecisionMode = 'conservative' | 'cooperative' | 'aggressive'

export interface CompactGateConfigFields {
  compactDecisionMode?: CompactDecisionMode | ConfigRef<CompactDecisionMode> | undefined
  compactOnModelRequest?: boolean | ConfigRef<boolean> | undefined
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

export function resolveCompactDecisionMode(config?: CompactGateConfigFields): CompactDecisionMode {
  const value = readConfigField(config?.compactDecisionMode)
  return value === 'aggressive' || value === 'conservative' ? value : 'cooperative'
}

export function resolveCompactThreshold(config?: CompactGateConfigFields): number {
  const value = readConfigField(config?.compactAfterTasksThreshold)
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT
}

export function resolveCompactSoftRatio(config?: CompactGateConfigFields): number {
  const value = readConfigField(config?.compactSoftRatio)
  if (value === 0) return 0
  const base = typeof value === 'number' && value >= COMPACT_SOFT_RATIO_MIN && value <= COMPACT_SOFT_RATIO_MAX
    ? value : COMPACT_SOFT_RATIO_DEFAULT
  const advance = resolveCompactDecisionMode(config) === 'aggressive' ? 0.1 : 0
  return Math.max(COMPACT_SOFT_RATIO_MIN, Math.round((base - advance) * 100) / 100)
}

export function resolveCompactOnModelRequest(config?: CompactGateConfigFields): boolean {
  return readConfigField(config?.compactOnModelRequest) !== false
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

export interface DshPressurePolicy {
  readonly thresholdRatio?: number | undefined
  readonly headroomTokens?: number | undefined
  readonly retainRatio?: number | undefined
  readonly retainTokens?: number | undefined
  readonly quoteRatio?: number | undefined
  readonly quoteTokens?: number | undefined
  readonly minSummaryTokens?: number | undefined
  readonly maxSummaryOmissions?: number | undefined
  /** `true` only selects the legacy output-reservation formula; omitted/false uses the current DSH defaults. */
  readonly deductsOutputReservation?: boolean | undefined
  readonly retainTail?: boolean | undefined
}

export interface DshCompactionCeilingInput extends DshPressurePolicy {
  readonly contextWindow?: number | undefined
  /** Effective completion reservation (`header.config.maxTokens ?? info.defaultMaxTokens ?? 0`). */
  readonly reservedOutputTokens?: number | undefined
}

/** Exact pressure limit after DSH resolves the route policy. Never discard a real output reservation on legacy engines. */
export function dshPressureThreshold(
  contextWindow: number,
  reservedOutputTokens: number,
  headroomTokens: number,
  thresholdRatio: number,
  deductsOutputReservation = false,
): number | undefined {
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0
    || !Number.isSafeInteger(headroomTokens) || headroomTokens < 0
    || !Number.isFinite(thresholdRatio) || thresholdRatio <= 0 || thresholdRatio > 1) return undefined
  if (!deductsOutputReservation) {
    const threshold = Math.floor(Math.min(contextWindow * thresholdRatio, contextWindow - headroomTokens))
    return threshold > 0 ? threshold : undefined
  }
  if (!Number.isSafeInteger(reservedOutputTokens) || reservedOutputTokens < 0) return undefined
  const threshold = Math.floor(Math.min(contextWindow * thresholdRatio, contextWindow - reservedOutputTokens - headroomTokens))
  return threshold > 0 ? threshold : undefined
}

/** Strict budget for an early in-turn transaction. Never drop a real reservation to make it fit. */
export function pressureBudgetForStep(
  contextWindow: number, reserved: number, policy: DshPressurePolicy,
): { ceiling: number; retain: number } | undefined {
  const deductsOutput = policy.deductsOutputReservation === true
  const defaultHeadroom = deductsOutput ? DSH_COMPACTION_HEADROOM_TOKENS : DSH_COMPACTION_V2_HEADROOM_TOKENS
  const defaultRatio = deductsOutput ? DSH_COMPACTION_THRESHOLD_RATIO : DSH_COMPACTION_V2_THRESHOLD_RATIO
  const ceiling = dshPressureThreshold(
    contextWindow,
    reserved,
    policy.headroomTokens ?? defaultHeadroom,
    policy.thresholdRatio ?? defaultRatio,
    deductsOutput,
  )
  if (ceiling === undefined) return undefined
  let retain: number
  if (policy.retainTail === false) {
    retain = 0
  } else if (policy.retainTokens !== undefined) {
    retain = policy.retainTokens
  } else {
    const fraction = policy.retainRatio ?? DSH_COMPACTION_RETAIN_RATIO
    if (!Number.isSafeInteger(reserved) || reserved < 0
      || contextWindow - reserved <= 0
      || !Number.isFinite(fraction) || fraction < 0 || fraction >= 1) return undefined
    retain = Math.floor((contextWindow - reserved) * fraction)
  }
  if (!Number.isSafeInteger(retain) || retain < 0 || retain >= ceiling) return undefined
  return { ceiling, retain }
}

/** Meter and soft-watermark estimates tolerate incomplete reservations on small windows. */
export function resolveDshCompactionCeiling(
  input: DshCompactionCeilingInput,
): number | undefined {
  const window = input.contextWindow
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return undefined
  const deductsOutput = input.deductsOutputReservation === true
  const defaultRatio = deductsOutput ? DSH_COMPACTION_THRESHOLD_RATIO : DSH_COMPACTION_V2_THRESHOLD_RATIO
  const defaultHeadroom = deductsOutput ? DSH_COMPACTION_HEADROOM_TOKENS : DSH_COMPACTION_V2_HEADROOM_TOKENS
  const thresholdRatio = typeof input.thresholdRatio === 'number'
    && Number.isFinite(input.thresholdRatio)
    && input.thresholdRatio > 0
    && input.thresholdRatio <= 1
    ? input.thresholdRatio
    : defaultRatio
  const headroom = typeof input.headroomTokens === 'number'
    && Number.isFinite(input.headroomTokens)
    && input.headroomTokens >= 0
    ? Math.floor(input.headroomTokens)
    : defaultHeadroom
  const reserved = typeof input.reservedOutputTokens === 'number'
    && Number.isFinite(input.reservedOutputTokens)
    && input.reservedOutputTokens > 0
    ? Math.floor(input.reservedOutputTokens)
    : 0

  const fixedRetain = input.retainTokens
  const retainRatio = typeof input.retainRatio === 'number' && input.retainRatio >= 0 && input.retainRatio < 1
    ? input.retainRatio : DSH_COMPACTION_RETAIN_RATIO
  const retainTokens = typeof fixedRetain === 'number' && Number.isSafeInteger(fixedRetain) && fixedRetain >= 0
    ? fixedRetain : undefined

  if (!deductsOutput) {
    const threshold = dshPressureThreshold(window, 0, headroom, thresholdRatio, false)
    const retainOk = threshold !== undefined && (
      input.retainTail === false
      || (retainTokens !== undefined
        ? retainTokens < threshold
        : Math.floor(Math.max(0, window - reserved) * retainRatio) < threshold)
    )
    if (threshold !== undefined && retainOk) return threshold
    return Math.max(1, Math.floor(window * thresholdRatio))
  }

  // Try the real request first. Only retry without its reservation for inconsistent small-window defaults.
  const threshold = dshPressureThreshold(window, reserved, headroom, thresholdRatio, true)
  if (threshold !== undefined && (retainTokens ?? Math.floor((window - reserved) * retainRatio)) < threshold) return threshold
  if (reserved > 0) {
    const fallback = dshPressureThreshold(window, 0, headroom, thresholdRatio, true)
    if (fallback !== undefined && (retainTokens ?? Math.floor(window * retainRatio)) < fallback) return fallback
  }
  return Math.max(1, Math.floor(window * thresholdRatio))
}

export interface CompactionWatermarkInput extends DshCompactionCeilingInput {
  readonly contextTokens?: number | undefined
  /** Compatibility name for callers that distinguish DSH and local ratios. */
  readonly dshThresholdRatio?: number | undefined
  readonly capabilityTier?: ModelCapabilityTier | undefined
  readonly softRatio?: number | undefined
  readonly hardRatio?: number | undefined
  /** 防降帽安全最小输出预留（tokens）；低于原硬水位且高于软水位时钳位硬水位。 */
  readonly minSafeOutputTokens?: number | undefined
  /** 超大窗口绝对软上限（tokens）；仅当小于硬水位时钳位软水位。 */
  readonly maxSoftTokens?: number | undefined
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
  /** 当前 contextTokens 是否挤占了 reservedOutputTokens 预留区。 */
  readonly outputCapRisk: boolean
}

const MAX_SOFT_WINDOW_THRESHOLD = 512_000
const MIN_SAFE_OUTPUT_WINDOW_THRESHOLD = 65_536
const MAX_SAFE_OUTPUT_FLOOR_TOKENS = 24_576

/** 超大窗口（>= 512K）按能力档位给出的绝对软水位建议上限。 */
export function defaultMaxSoftTokens(
  contextWindow: number | undefined,
  capabilityTier?: ModelCapabilityTier,
): number | undefined {
  if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow < MAX_SOFT_WINDOW_THRESHOLD) {
    return undefined
  }
  if (capabilityTier === 'frontier') return 320_000
  if (capabilityTier === 'lightweight') return 160_000
  return 240_000
}

/** 窗口 >= 64K 且输出预留有效时，返回防降帽最小安全输出预留（上限 24,576）。 */
export function defaultMinSafeOutputTokens(
  reservedOutputTokens: number | undefined,
  contextWindow: number | undefined,
): number | undefined {
  if (
    typeof reservedOutputTokens !== 'number' || !Number.isSafeInteger(reservedOutputTokens) || reservedOutputTokens <= 0
    || typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow < MIN_SAFE_OUTPUT_WINDOW_THRESHOLD
  ) {
    return undefined
  }
  return Math.min(reservedOutputTokens, MAX_SAFE_OUTPUT_FLOOR_TOKENS)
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
 * Evaluate dual-watermark compaction state against DSH's resolved compaction ceiling.
 * Current engines leave completion reservation outside the pressure limit; legacy
 * engines must select that formula explicitly. Monotonic in `contextTokens`.
 */
export function evaluateCompactionWatermarks(
  input: CompactionWatermarkInput,
  verifiedCeiling?: number,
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
  const effectiveCeilingTokens = verifiedCeiling ?? resolveDshCompactionCeiling(input.dshThresholdRatio === undefined
    ? input : { ...input, thresholdRatio: input.dshThresholdRatio })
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
      outputCapRisk: false,
    }
  }

  const rawReserved = input.reservedOutputTokens
  const reservedOutputTokens = typeof rawReserved === 'number' && Number.isFinite(rawReserved) && rawReserved > 0
    ? Math.floor(rawReserved)
    : 0
  const outputCapRisk = reservedOutputTokens > 0 && tokens > window - reservedOutputTokens

  const ratio = tokens / effectiveCeilingTokens
  const windowRatio = tokens / window
  const rawSoftThresholdTokens = effectiveSoftRatio > 0
    ? Math.floor(effectiveCeilingTokens * effectiveSoftRatio)
    : undefined
  const rawHardThresholdTokens = Math.floor(effectiveCeilingTokens * effectiveHardRatio)

  // 先钳位超大窗口绝对软上限，再基于防降帽安全输出预留钳位硬水位，确保硬水位始终高于软水位。
  const maxSoftTokens = input.maxSoftTokens
  const softClamped = rawSoftThresholdTokens !== undefined
    && typeof maxSoftTokens === 'number'
    && Number.isSafeInteger(maxSoftTokens)
    && maxSoftTokens > 0
    && maxSoftTokens < rawHardThresholdTokens
    && maxSoftTokens < rawSoftThresholdTokens
  const softThresholdTokens = softClamped
    ? Math.min(rawSoftThresholdTokens, maxSoftTokens)
    : rawSoftThresholdTokens

  const minSafeOutputTokens = input.minSafeOutputTokens
  const safeHardCandidate = typeof minSafeOutputTokens === 'number'
    && Number.isSafeInteger(minSafeOutputTokens)
    && minSafeOutputTokens > 0
    ? window - minSafeOutputTokens
    : undefined
  const hardClamped = safeHardCandidate !== undefined
    && safeHardCandidate < rawHardThresholdTokens
    && safeHardCandidate > (softThresholdTokens ?? 0)
  const hardThresholdTokens = hardClamped
    ? Math.min(rawHardThresholdTokens, safeHardCandidate)
    : rawHardThresholdTokens

  const ceilingFields = {
    ratio,
    windowRatio,
    effectiveCeilingTokens,
    ...(softThresholdTokens === undefined ? {} : { softThresholdTokens }),
    hardThresholdTokens,
    outputCapRisk,
  }

  const hitHard = hardClamped ? tokens >= hardThresholdTokens : ratio >= effectiveHardRatio
  if (hitHard) {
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

  const hitSoft = softThresholdTokens !== undefined
    && (softClamped ? tokens >= softThresholdTokens : (effectiveSoftRatio > 0 && ratio >= effectiveSoftRatio))
  if (hitSoft) {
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

export interface IdleExpiryCompactionPlanInput extends DshCompactionCeilingInput {
  readonly enabled: boolean
  readonly pendingWork: boolean
  readonly unfinishedWork?: boolean
  readonly contextTokens?: number | undefined
  readonly capabilityTier?: ModelCapabilityTier | undefined
  readonly softRatio?: number | undefined
  readonly minSafeOutputTokens?: number | undefined
  readonly maxSoftTokens?: number | undefined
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
  const watermark = evaluateCompactionWatermarks({ ...input, compactBeforeCacheExpiry: true })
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
