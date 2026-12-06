/**
 * 「全部任务完成后压缩」的纯判定：输入开关、阈值、在跑任务与缓存档，输出跳过原因。
 * 「全部任务完成」指自动续热已不生效，即没有在跑的子代理或后台任务；策略只对
 * 用户显式开启的线路与一次性开关生效。
 */

/** 压缩阈值在插件 Config 里的字段名，必须与 `src/index.ts` 的 schema 完全一致。 */
export const COMPACT_AFTER_TASKS_THRESHOLD_SETTING = 'compactAfterTasksThreshold'

export const COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT = 0

interface ConfigRef<T> {
  get(): T | undefined
}

export interface CompactGateConfigFields {
  compactAfterTasksThreshold?: number | ConfigRef<number> | undefined
}

export function resolveCompactThreshold(config?: CompactGateConfigFields): number {
  const field = config?.compactAfterTasksThreshold
  let value: unknown = field
  if (field !== null && typeof field === 'object' && typeof (field as ConfigRef<number>).get === 'function') {
    try {
      value = (field as ConfigRef<number>).get()
    } catch {
      value = undefined
    }
  }
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT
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
