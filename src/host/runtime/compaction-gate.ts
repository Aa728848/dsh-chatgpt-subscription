/**
 * 「全部任务完成后压缩」的判定。
 *
 * 一个纯函数，运行时只负责把事实喂进来：开关、阈值、还有没有委托任务在跑、
 * 主对话上次写入的缓存档。把它做成纯函数是为了让三条口径能各自被测试到，
 * 而不是埋在事件监听里要靠真机验证。
 *
 * 两条口径来自用户：
 * - **全部任务完成** = 自动续热不再生效，即该会话没有在跑的子代理或后台任务；
 * - **两条 Claude 线路**只在主对话 1 小时档（自动续热生效的那一档）上生效。
 *
 * 阈值 0 表示不限制；上下文长度未知时按「够得着」处理——开关是用户显式打开的，
 * 缺一个测量值就静默失效比多压一次更难排查。
 *
 * @module dsh-chatgpt-subscription/host/compaction-gate
 */

/** 压缩阈值在插件 Config 里的字段名，与 `src/index.ts` 的 schema 逐字一致。 */
export const COMPACT_AFTER_TASKS_THRESHOLD_SETTING = 'compactAfterTasksThreshold'

/** 阈值默认值：0 表示不限制。 */
export const COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT = 0

/** 迟滞值：volatile 字段在运行时是活引用。 */
interface ConfigRef<T> {
  get(): T | undefined
}

/** 判定读到的配置切片。 */
export interface CompactGateConfigFields {
  /** 压缩阈值；活引用或普通值。 */
  compactAfterTasksThreshold?: number | ConfigRef<number> | undefined
}

/**
 * 读一次当前阈值。
 * @param config - 插件配置（活引用或普通值）。
 * @returns 正整数阈值，或 0（不限制）。
 */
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

/** 判定需要的事实，全部由调用方观测而来。 */
export interface TaskCompleteFacts {
  /** 该线路「全部任务完成后压缩」开关。 */
  readonly enabled: boolean
  /** 压缩阈值；0 表示不限制。 */
  readonly threshold: number
  /** 该会话还有在跑的子代理或后台任务（自动续热仍然生效）。 */
  readonly pendingWork: boolean
  /** 主对话上一次请求的 prompt 规模（上下文长度）。 */
  readonly contextTokens?: number | undefined
  /** 主对话上一次写入的缓存档；未记录时为 undefined。 */
  readonly writtenTtlMs?: number | undefined
  /** 该线路自动续热所用的缓存档；线路没有续热时为 undefined。 */
  readonly keepaliveTtlMs?: number | undefined
}

/**
 * 上下文是否不到阈值。
 * @param threshold - 阈值；0 表示不限制。
 * @param contextTokens - 上下文长度；未知时按够得着处理。
 * @returns 是否应当跳过。
 */
export function belowThreshold(threshold: number, contextTokens: number | undefined): boolean {
  return threshold > 0 && contextTokens !== undefined && contextTokens < threshold
}

/**
 * 主会话「全部任务完成后压缩」的判定。
 * @param facts - 观测到的事实。
 * @returns 跳过原因，或 undefined（压缩）。
 */
export function taskCompleteSkipReason(facts: TaskCompleteFacts): CompactionSkipReason | undefined {
  if (!facts.enabled) return 'off'
  if (facts.pendingWork) return 'keepalive-pending'
  if (facts.writtenTtlMs !== undefined && facts.keepaliveTtlMs !== undefined && facts.writtenTtlMs !== facts.keepaliveTtlMs) {
    return 'other-tier'
  }
  if (belowThreshold(facts.threshold, facts.contextTokens)) return 'below-threshold'
  return undefined
}
