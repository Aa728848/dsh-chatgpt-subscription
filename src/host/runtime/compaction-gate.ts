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
 * 线路开关不是独立的压缩触发器：一次性的「本轮结束后压缩」才是压缩意图，
 * 线路开关只决定要不要把这次压缩推迟到全部任务结束。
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

/** 一次性开关在任务完成策略下应当走哪条路径。 */
export type ArmedTaskDecision = 'normal' | 'hold' | 'compact' | 'skip'

/** 判定一次性开关所需的线路事实；全部由调用方观测而来。 */
export interface ArmedTaskFacts {
  /** 该线路的「全部任务完成后压缩」是否生效。 */
  readonly enabled: boolean
  /** 该会话还有在跑的子代理或后台任务。 */
  readonly pendingWork: boolean
  /** 线路与阈值是否允许现在压缩；与 pendingWork 分开，避免把「等」误判成「跳过」。 */
  readonly eligible: boolean
}

/**
 * 一次性「本轮结束后压缩」的线路策略。
 * @param facts - 线路开关、任务与阈值事实；undefined 表示没有线路策略。
 * @returns normal 表示按一次性开关原本的规则压缩；hold 表示继续等待任务；
 * compact 表示现在压缩并关闭；skip 表示关闭开关但不压缩。
 */
export function armedTaskDecision(facts: ArmedTaskFacts | undefined): ArmedTaskDecision {
  if (facts === undefined || !facts.enabled) return 'normal'
  if (facts.pendingWork) return 'hold'
  return facts.eligible ? 'compact' : 'skip'
}
