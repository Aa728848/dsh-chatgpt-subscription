/**
 * DeepSeek V4.1 Flash 专属 Append-Only 紧凑状态锚点与 Effort 缓存诊断。
 *
 * ## 设计依据（arXiv:2609.19969）
 *
 * 1. **长链路目标与任务状态重申**：长链路步数累积、上下文跨越 180K/350K/550K/750K
 *    水位线、上下文压缩完成或遭遇工具连败时，在 `agent/pre-step` 尾部 Append-Only
 *    追加一段紧凑状态锚（目标、任务进度、活动文件），不改写前方前缀缓存。
 *    论文中的 `n_win = 128` 是每层 SWA 分支窗口与 Bounded Replay 的重放窗口，
 *    并非提示词长度上限；锚点保持紧凑是减少噪声与 token 开销的工程选择。
 * 2. **Section 5.1.4 `reasoning_effort` 前缀破缓存诊断**：
 *    `Reasoning Effort: {b}` 渲染在 `<|System|>` 最前端，会话中途已有较大上下文
 *    时切换档位会 100% 击穿整段前缀缓存。本模块在检测到长上下文会话中途改档时
 *    记录一条清晰的 `logger.warn`（绝不阻断用户显式操作）。
 *
 * ## 绝对隔离
 *
 * 仅当 `isDeepSeekV41FlashScope(payload.agent, payload.modelSelection)` 为真时激活；
 * 任何其它线路或其它模型直接原样返回 `next()` 结果，零触碰、零状态分配。
 *
 * @module @eddyskywalker/dsh-chatgpt-subscription/host/deepseek-v41-flash/state-anchor
 */
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { isDeepSeekV41Flash, readScopeRoute } from './match.ts'
import {
  absorbGoalMessages,
  createGoalLedger,
  currentGoal,
  currentGoalSource,
  currentDoneWhen,
  earlierGoals,
  messageText,
  recoverGoalFromEvents,
  type GoalLedger,
} from './goal-intake.ts'
import type { GoalSummaryLookup } from '../goal-summary/index.ts'

export { compactGoalSummary, completionConditions, isRealUserMessage, mergeGoalUpdate } from './goal-intake.ts'

/** 尾部状态锚的消息来源 kind（本包自有，不冒充真实用户输入）。 */
export const DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND = 'deepseek-v41-flash-anchor'

/** 锚点文本固定开头（也用于检索意图分类器识别并跳过）。 */
export const DEEPSEEK_V41_FLASH_ANCHOR_PREFIX = '[V4.1-Flash State Anchor'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** 本包仅对 DeepSeek V4.1 Flash 在长步/高水位/压缩/连败节点追加的紧凑状态锚。 */
    'deepseek-v41-flash-anchor': { kind: 'deepseek-v41-flash-anchor' } & { form?: 'notice'; summary?: string }
  }
}

/** 同一自主回合每隔多少步追加一次周期状态锚（匹配 CSA2 + FP4 890B/tok 压缩后的长链路节奏）。 */
export const ANCHOR_STEP_INTERVAL = 14

/** 周期状态锚的低上下文静默门槛（低于该值且无未完成待办时跳过周期锚，达到 2× 步数仍兜底）。 */
export const ANCHOR_MIN_PERIODIC_TOKENS = 64_000

/** 触发上下文水位锚定的估算 token 门槛（对应 CSA2 候选池竞争开始加剧的区间）。 */
export const ANCHOR_CONTEXT_WATERMARKS: readonly number[] = Object.freeze([
  200_000,
  400_000,
  650_000,
])

/** 连续工具失败达到该次数时，立即注入一次防自反馈重试死循环锚点。 */
export const ANCHOR_CONSECUTIVE_ERROR_THRESHOLD = 2

/** 估算上下文达到该阈值后再中途切换 `reasoningEffort`，发出 50x 破缓存诊断告警。 */
export const EFFORT_DRIFT_WARN_MIN_TOKENS = 32_000

/** 可变状态部分最大字符数；超出时依次压缩 FILES、TASKS，ALERT 与 GOAL 始终保留。 */
const MAX_ANCHOR_CHARS = 640
/** DONE-WHEN 契约使用独立预算，不挤占可变状态；超限时明确标注还有多少条未展开。 */
const MAX_DONE_WHEN_CHARS = 600
/** 未完成任务清单连续多少步没有变化时，在 TASKS 行标注老化。 */
export const ANCHOR_TASK_STALE_STEP_THRESHOLD = 8
/** 任务状态中单项描述的最大字符数。 */
const MAX_TASK_ITEM_CHARS = 48
/** 活动文件列表最大条目数。 */
const MAX_ACTIVE_FILES = 4
/** 单个文件名片段最大字符数。 */
const MAX_FILE_LABEL_CHARS = 36

interface SessionEventLike {
  readonly type?: unknown
  readonly data?: unknown
}

interface AgentLike {
  readonly id?: unknown
  readonly session?: {
    readonly header?: { readonly parentSession?: unknown }
    readonly events?: readonly SessionEventLike[]
    snapshotEvents?(): readonly SessionEventLike[]
  }
}

interface PreStepPayloadLike {
  readonly agent?: AgentLike
  readonly messages?: readonly unknown[]
  readonly turn?: unknown
  readonly step?: unknown
  readonly signal?: { readonly aborted?: boolean }
  readonly modelSelection?: unknown
}

interface PreStepDecisionLike {
  readonly kind?: string
  readonly messages?: readonly unknown[]
  readonly [key: string]: unknown
}

interface ToolExecutionLike {
  readonly name?: unknown
  readonly arguments?: unknown
  readonly agent?: unknown
  readonly parent?: unknown
}

interface ToolExecutionResultLike {
  readonly isError?: unknown
}

interface EventHostLike {
  on?(name: string, listener: (...args: never[]) => unknown, options?: unknown): unknown
  off?(name: string, listener: (...args: never[]) => unknown): unknown
  get?(name: string): unknown
  logger?: { warn?(message: string, ...rest: unknown[]): void }
}

interface AnchorSessionState {
  /** 最近几个回合的目标；GOAL 取最新回合，更早回合仅作参考且有任务清单时不渲染。 */
  goals: GoalLedger
  stepsInTurn: number
  lastAnchoredStep: number
  crossedWatermarkIndex: number
  consecutiveToolErrors: number
  lastErrorTool: string | undefined
  errorAnchorPending: boolean
  activeFiles: string[]
  /** 最近一次 `todo_write` 归纳出的紧凑任务进度。 */
  taskLine: string
  /** 当前未完成任务清单连续未变化的步数（用于提示老化待办）。 */
  taskLineAgeSteps: number
  /** 宿主已注入换模型 notice，等待下一次状态锚完成一次待办交接。 */
  modelHandoffPending: boolean
  /** 最近一次 notice 文本；请求头落盘前宿主会重复注入同一 notice，不能重复交接。 */
  lastModelSwitchNotice: string | undefined
  /** 上下文压缩完成后，下一步立即重新锚定。 */
  compactionAnchorPending: boolean
  lastEffort: string | undefined
  lastEffortWarnedTransition: string | undefined
  /** 仅当没有原生 token 数据时使用的保守累计字符估算。 */
  observedChars: number
}

export interface StateAnchorOptions {
  /** 活引用读取器；返回 false 时彻底旁路。默认 true。 */
  readonly enabled?: () => boolean
  /** 可选自定义步数周期（测试用，默认 14）。 */
  readonly stepInterval?: number
  /** 可选自定义低上下文周期静默门槛（测试用，默认 64_000；0 表示不静默）。 */
  readonly minPeriodicTokens?: number
  /** 可选自定义水位表（测试用）。 */
  readonly contextWatermarks?: readonly number[]
  /** 可选自定义连败阈值（测试用，默认 2）。 */
  readonly consecutiveErrorThreshold?: number
  /** 可选上下文 token 估算覆盖（测试用）。 */
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
  /** 可选目标摘要服务；未就绪或校验失败时继续使用确定性 GOAL。 */
  readonly goalSummary?: GoalSummaryLookup
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isEnabled(read: (() => boolean) | undefined): boolean {
  if (read === undefined) return true
  try {
    return read() !== false
  } catch {
    return false
  }
}

function createSessionState(): AnchorSessionState {
  return {
    goals: createGoalLedger(),
    stepsInTurn: 0,
    lastAnchoredStep: 0,
    crossedWatermarkIndex: -1,
    consecutiveToolErrors: 0,
    lastErrorTool: undefined,
    errorAnchorPending: false,
    activeFiles: [],
    taskLine: '',
    taskLineAgeSteps: 0,
    modelHandoffPending: false,
    lastModelSwitchNotice: undefined,
    compactionAnchorPending: false,
    lastEffort: undefined,
    lastEffortWarnedTransition: undefined,
    observedChars: 0,
  }
}

/** 把原始 `TodoItem[]` 归纳成紧凑进度行：完成数/总数、进行中与下一项。 */
export function summarizeTodoItems(rawTodos: readonly unknown[]): string {
  const todos = rawTodos.filter(isRecord)
  if (todos.length === 0) return ''
  const label = (todo: Record<string, unknown>): string => {
    const text = typeof todo['content'] === 'string' ? todo['content'].replace(/\s+/g, ' ').trim() : ''
    return text.length <= MAX_TASK_ITEM_CHARS ? text : text.slice(0, MAX_TASK_ITEM_CHARS - 3).trimEnd() + '...'
  }
  const done = todos.filter(todo => todo['status'] === 'completed').length
  const now = todos.find(todo => todo['status'] === 'in_progress')
  const pending = todos.find(todo => todo['status'] === 'pending')
  const parts = [`${done}/${todos.length} done`]
  if (now !== undefined && label(now).length > 0) parts.push(`NOW: ${label(now)}`)
  if (pending !== undefined && label(pending).length > 0) parts.push(`NEXT: ${label(pending)}`)
  return parts.join(' | ')
}

/** 紧凑任务行里是否仍有未完成项。 */
export function hasOpenTaskLine(taskLine: string): boolean {
  const match = /^(\d+)\/(\d+)\s+done/.exec(taskLine)
  if (match === null) return taskLine.length > 0
  return Number(match[1]) < Number(match[2])
}

/** 把 `todo_write` 参数归纳成紧凑进度行：完成数/总数、进行中与下一项。 */
export function summarizeTodos(args: unknown): string | undefined {
  if (!isRecord(args) || !Array.isArray(args['todos'])) return undefined
  return summarizeTodoItems(args['todos'])
}

/**
 * 从持久化会话投影（优先 `todos`，次选 DSH 0.2.3-alpha.3+ `todoReminder.unfinishedTodos`）
 * 或历史 `todo/write` 事件读取当前紧凑任务进度。
 *
 * 解决会话冷恢复与跨回合未完成待办无法从进程内内存恢复的问题；无投影且无 `todo/write`
 * 事件时返回 `undefined`，让调用方保留内存态（向后兼容老代宿主与精简单测）。
 */
export function readSessionTaskLine(ctx: unknown, agent: unknown): string | undefined {
  if (!isRecord(agent) || !isRecord(agent['session'])) return undefined
  const session = agent['session']
  if (isRecord(ctx) && typeof ctx['get'] === 'function') {
    let projections: unknown
    try {
      projections = (ctx['get'] as (name: string) => unknown).call(ctx, 'sessionProjections')
    } catch {
      projections = undefined
    }
    if (isRecord(projections) && typeof projections['stateOf'] === 'function') {
      const stateOf = projections['stateOf'] as (target: unknown, key: string) => unknown
      try {
        const currentTodos = stateOf.call(projections, session, 'todos')
        if (Array.isArray(currentTodos)) return summarizeTodoItems(currentTodos)
      } catch {
        // 未注册 `todos` 投影时静默回退。
      }
      try {
        const reminder = stateOf.call(projections, session, 'todoReminder')
        if (isRecord(reminder) && Array.isArray(reminder['unfinishedTodos']) && reminder['unfinishedTodos'].length > 0) {
          return summarizeTodoItems(reminder['unfinishedTodos'])
        }
      } catch {
        // 老代宿主没有 `todoReminder` 投影时静默回退。
      }
    }
  }
  const sessionLike = session as { events?: readonly SessionEventLike[]; snapshotEvents?: () => readonly SessionEventLike[] }
  let events: readonly SessionEventLike[] | undefined
  if (Array.isArray(sessionLike.events)) {
    events = sessionLike.events
  } else if (typeof sessionLike.snapshotEvents === 'function') {
    try {
      const snap = sessionLike.snapshotEvents()
      if (Array.isArray(snap)) events = snap
    } catch {
      events = undefined
    }
  }
  if (events !== undefined) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'todo/write') continue
      if (isRecord(event.data) && Array.isArray(event.data['todos'])) {
        return summarizeTodoItems(event.data['todos'])
      }
    }
  }
  return undefined
}

function shortFileLabel(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim()
  if (normalized.length <= MAX_FILE_LABEL_CHARS) return normalized
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length >= 2) {
    const tail = parts.slice(-2).join('/')
    if (tail.length <= MAX_FILE_LABEL_CHARS) return '.../' + tail
  }
  return '...' + normalized.slice(-(MAX_FILE_LABEL_CHARS - 3))
}

function extractTargetFile(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined
  for (const key of ['path', 'file_path', 'filePath', 'target', 'file', 'AbsolutePath', 'Path']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return shortFileLabel(value)
    }
  }
  return undefined
}

function recordActiveFile(state: AnchorSessionState, file: string): void {
  const existing = state.activeFiles.indexOf(file)
  if (existing >= 0) state.activeFiles.splice(existing, 1)
  state.activeFiles.push(file)
  if (state.activeFiles.length > MAX_ACTIVE_FILES) {
    state.activeFiles.splice(0, state.activeFiles.length - MAX_ACTIVE_FILES)
  }
}

/** 宿主只在 provider/model 真正切换时注入这条 notice；仅改 effort 不会命中。 */
export function modelSwitchNoticeText(message: unknown): string | undefined {
  if (!isRecord(message) || !isRecord(message['source'])) return undefined
  const source = message['source']
  if (source['kind'] !== 'model-selection' || source['form'] !== 'notice') return undefined
  const text = messageText(message['content']).replace(/\s+/g, ' ').trim()
  return text.length > 0 ? text : undefined
}

/** 轻量估算会话当前上下文 token 数（零强依赖，跨代安全）。 */
export function defaultEstimateContextTokens(agent: unknown, observedChars: number): number {
  let chars = observedChars
  if (isRecord(agent) && isRecord(agent['session'])) {
    const session = agent['session'] as { events?: readonly SessionEventLike[]; snapshotEvents?: () => readonly SessionEventLike[] }
    let events: readonly SessionEventLike[] | undefined
    if (Array.isArray(session.events)) {
      events = session.events
    } else if (typeof session.snapshotEvents === 'function') {
      try {
        const snap = session.snapshotEvents()
        if (Array.isArray(snap)) events = snap
      } catch {
        events = undefined
      }
    }
    if (events !== undefined && events.length > 0) {
      let eventChars = 0
      for (const event of events) {
        const data = event?.data
        if (!isRecord(data)) continue
        const msg = isRecord(data['message']) ? data['message'] : data
        const content = msg['content']
        if (typeof content === 'string') {
          eventChars += content.length
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (!isRecord(block)) continue
            if (typeof block['text'] === 'string') eventChars += block['text'].length
            else if (typeof block['arguments'] === 'string') eventChars += block['arguments'].length
          }
        }
      }
      if (eventChars > chars) chars = eventChars
    }
  }
  // 混合代码/中英文保守按 3.5 字符 ≈ 1 token 估算。
  return Math.floor(chars / 3.5)
}

function formatApproxTokens(tokens: number): string {
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`
  return String(tokens)
}

/** 状态锚触发原因。 */
export type StateAnchorTrigger = 'periodic' | 'watermark' | 'compaction' | 'consecutive-errors'

/** 渲染不可变的任务完成条件；每条保持完整，超限只标记数量而不静默截断。 */
export function renderDoneWhenBlock(conditions: readonly string[]): string[] {
  if (conditions.length === 0) return []
  const header = 'DONE-WHEN (task-stated):'
  const lines = [header]
  let used = header.length
  let omitted = 0
  for (const condition of conditions) {
    const line = `- ${condition}`
    if (used + line.length + 1 > MAX_DONE_WHEN_CHARS) {
      omitted += 1
      continue
    }
    lines.push(line)
    used += line.length + 1
  }
  if (omitted > 0) lines.push(`- +${omitted} more in the original task request`)
  return lines
}

/**
 * 渲染紧凑状态锚正文：可变状态部分不超过 {@link MAX_ANCHOR_CHARS}，DONE-WHEN 契约另有独立预算。
 *
 * 预算优先级：头部、ALERT、GOAL、RULE 始终保留；剩余空间依次给 TASKS、EARLIER，再按新到旧给 FILES。
 * DONE-WHEN 使用独立预算；`tailPack` 把它放到 RULE 前，使关键契约位于请求尾部。
 * GOAL 只含最新回合；更早回合标注为仅供参考，且有任务清单时由 TASKS 承接连续性而不再渲染。
 */
export function renderStateAnchorText(input: {
  readonly step: number
  readonly reason: StateAnchorTrigger
  readonly goal: string
  /** 任务明确写出的完成条件；独立于 GOAL 正文，不参与普通摘要预算。 */
  readonly doneWhen?: readonly string[] | undefined
  /** DeepSeek V4.1 Flash：把 DONE-WHEN 与 RULE 放到锚点尾部。 */
  readonly tailPack?: boolean | undefined
  readonly earlierGoal?: string | undefined
  readonly tasks?: string | undefined
  /** 当前未完成任务清单连续未变化的步数；达到阈值时前置 STALE 提示。 */
  readonly taskStaleSteps?: number | undefined
  /** 换模型后的首个锚点：过期待办先由新模型核对并更新一次。 */
  readonly taskHandoff?: boolean | undefined
  readonly activeFiles: readonly string[]
  readonly consecutiveErrors: number
  readonly lastErrorTool?: string | undefined
  /** 共享渲染器时覆盖锚点头部前缀。 */
  readonly prefix?: string | undefined
  /** 共享渲染器时显示模型标签。 */
  readonly modelLabel?: string | undefined
  /** 同一回合内插话合并后的 GOAL 标注。 */
  readonly goalMerged?: boolean | undefined
  /** 共享渲染器时覆盖默认规则行。 */
  readonly ruleLine?: string | undefined
}): string {
  // 水位 token 只用于内部触发；渲染给模型会被误读成剩余预算或上下文上限。
  const header = `${input.prefix ?? DEEPSEEK_V41_FLASH_ANCHOR_PREFIX}${input.modelLabel === undefined ? '' : ` | model=${input.modelLabel}`} | step=${input.step} | trigger=${input.reason}]`
  const goalLine = input.goal.length > 0 ? `${input.goalMerged === true ? 'GOAL (later parts override earlier)' : 'GOAL'}: ${input.goal}` : undefined
  const toolLabel = input.lastErrorTool ? ` (${input.lastErrorTool})` : ''
  const alertLine = input.reason === 'consecutive-errors'
    ? `ALERT: ${input.consecutiveErrors} consecutive tool failures${toolLabel}. Do NOT retry the same approach; switch to minimal verification or inspect the root definition.`
    : undefined
  const hasTasks = input.tasks !== undefined && input.tasks.length > 0
  const earlier = !hasTasks && input.earlierGoal !== undefined ? input.earlierGoal : ''
  const doneWhen = renderDoneWhenBlock(input.doneWhen ?? [])
  const ruleLine = input.ruleLine === undefined
    ? (earlier.length > 0
      ? `RULE: GOAL refines EARLIER; keep EARLIER objectives unless explicitly cancelled; continue from TASKS/NOW${doneWhen.length > 0 ? '; verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check' : ''}.`
      : `RULE: GOAL is the latest request; later parts override earlier; verify via tools/PTC; continue from TASKS/NOW${doneWhen.length > 0 ? '; verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check' : ''}.`)
    : earlier.length > 0 && !input.ruleLine.includes('EARLIER')
      ? `${input.ruleLine} GOAL refines EARLIER; keep EARLIER objectives unless explicitly cancelled.`
      : input.ruleLine

  const fixed = [header, goalLine, alertLine, ruleLine].filter((line): line is string => line !== undefined)
  let remaining = MAX_ANCHOR_CHARS - fixed.reduce((sum, line) => sum + line.length + 1, 0)

  let tasksLine: string | undefined
  if (input.tasks !== undefined && input.tasks.length > 0) {
    const handoff = input.taskHandoff === true && hasOpenTaskLine(input.tasks)
      ? 'HANDOFF: verify/update TASKS once after model change'
      : ''
    const stale = input.taskStaleSteps !== undefined
      && input.taskStaleSteps >= ANCHOR_TASK_STALE_STEP_THRESHOLD
      && hasOpenTaskLine(input.tasks)
      ? `STALE ${String(input.taskStaleSteps)} steps; handle/update`
      : ''
    const rest = [stale, input.tasks].filter(part => part.length > 0).join(' | ')
    const details = [handoff, rest].filter(part => part.length > 0).join(' | ')
    const full = `TASKS: ${details}`
    if (full.length + 1 <= remaining) tasksLine = full
    else if (handoff.length > 0 && `TASKS: ${handoff}`.length + 1 <= remaining) {
      // 交接指令不可截断；空间不足时只压缩后续 STALE/进度详情。
      const required = `TASKS: ${handoff}`
      const detailBudget = remaining - 1 - required.length - 3 - 3
      tasksLine = detailBudget >= 8
        ? `${required} | ${rest.slice(0, detailBudget).trimEnd()}...`
        : required
    }
    else if (remaining - 1 >= 'TASKS: '.length + 8) tasksLine = full.slice(0, remaining - 4).trimEnd() + '...'
    if (tasksLine !== undefined) remaining -= tasksLine.length + 1
  }

  let earlierLine: string | undefined
  if (earlier.length > 0) {
    const prefix = 'EARLIER (context only): '
    const full = `${prefix}${earlier}`
    if (full.length + 1 <= remaining) earlierLine = full
    else if (remaining - 1 >= prefix.length + 8) earlierLine = full.slice(0, remaining - 4).trimEnd() + '...'
    if (earlierLine !== undefined) remaining -= earlierLine.length + 1
  }

  let filesLine: string | undefined
  const kept: string[] = []
  for (let i = input.activeFiles.length - 1; i >= 0; i -= 1) {
    const candidate = `FILES: ${[input.activeFiles[i]!, ...kept].join(', ')}`
    if (candidate.length + 1 > remaining) break
    kept.unshift(input.activeFiles[i]!)
    filesLine = candidate
  }

  const lines = [header]
  if (goalLine !== undefined) lines.push(goalLine)
  if (input.tailPack !== true) lines.push(...doneWhen)
  if (tasksLine !== undefined) lines.push(tasksLine)
  if (earlierLine !== undefined) lines.push(earlierLine)
  if (filesLine !== undefined) lines.push(filesLine)
  if (alertLine !== undefined) lines.push(alertLine)
  if (input.tailPack === true) lines.push(...doneWhen)
  lines.push(ruleLine)
  return lines.join('\n')
}

function createAnchorMessage(text: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary('DeepSeek V4.1 Flash long-horizon state anchor'),
    },
  })
}

function subscribe(
  host: EventHostLike | undefined,
  event: string,
  listener: (...args: never[]) => unknown,
): (() => void) | undefined {
  if (typeof host?.on !== 'function') return undefined
  const attempts: readonly unknown[] = [{ global: true }, undefined]
  for (const options of attempts) {
    try {
      const handle = options === undefined
        ? host.on(event, listener)
        : host.on(event, listener, options)
      if (typeof handle === 'function') return handle as () => void
      if (handle !== null && typeof handle === 'object' && typeof (handle as { dispose?: unknown }).dispose === 'function') {
        return () => { (handle as { dispose(): void }).dispose() }
      }
      return () => {
        try {
          host.off?.(event, listener)
        } catch {
          // 忽略已移除监听。
        }
      }
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * 安装仅对 DeepSeek V4.1 Flash 生效的紧凑状态锚点与 Effort 缓存诊断器。
 */
export function installDeepSeekV41FlashStateAnchor(
  ctx: unknown,
  options: StateAnchorOptions = {},
): () => void {
  const host = typeof ctx === 'object' && ctx !== null ? (ctx as EventHostLike) : undefined
  const stepInterval = Math.max(1, options.stepInterval ?? ANCHOR_STEP_INTERVAL)
  const minPeriodicTokens = Math.max(0, options.minPeriodicTokens ?? ANCHOR_MIN_PERIODIC_TOKENS)
  const watermarks = options.contextWatermarks ?? ANCHOR_CONTEXT_WATERMARKS
  const errorThreshold = Math.max(1, options.consecutiveErrorThreshold ?? ANCHOR_CONSECUTIVE_ERROR_THRESHOLD)
  const estimateTokens = options.estimateContextTokens ?? defaultEstimateContextTokens

  const states = new WeakMap<object, AnchorSessionState>()
  const statesBySessionId = new Map<string, AnchorSessionState>()
  let disposed = false

  const stateFor = (agent: unknown, sessionId?: string): AnchorSessionState | undefined => {
    if (sessionId !== undefined) {
      let existing = statesBySessionId.get(sessionId)
      if (existing === undefined) {
        existing = createSessionState()
        statesBySessionId.set(sessionId, existing)
      }
      if (typeof agent === 'object' && agent !== null) states.set(agent, existing)
      return existing
    }
    if (typeof agent !== 'object' || agent === null) return undefined
    let existing = states.get(agent)
    if (existing === undefined) {
      existing = createSessionState()
      states.set(agent, existing)
    }
    return existing
  }

  const onPreStep = async (
    payload: PreStepPayloadLike,
    next: () => Promise<PreStepDecisionLike | undefined>,
  ): Promise<PreStepDecisionLike | undefined> => {
    const decision = await next()
    if (disposed || decision === undefined || decision.kind === 'reject') return decision
    if (payload?.signal?.aborted === true || !isEnabled(options.enabled)) return decision

    const route = readScopeRoute(payload?.agent, payload?.modelSelection)
    if (!isDeepSeekV41Flash(route.model, route.provider)) return decision

    const state = stateFor(payload?.agent, route.sessionId)
    if (state === undefined) return decision

    const incoming = Array.isArray(decision.messages)
      ? decision.messages
      : Array.isArray(payload?.messages)
        ? payload.messages
        : []

    for (const msg of incoming) {
      if (isRecord(msg)) {
        state.observedChars += messageText(msg['content']).length
      }
      const notice = modelSwitchNoticeText(msg)
      if (notice !== undefined && notice !== state.lastModelSwitchNotice) {
        state.lastModelSwitchNotice = notice
        state.modelHandoffPending = true
      }
    }

    const approxTokens = estimateTokens(payload?.agent, state.observedChars)

    // 1. 检测会话中途 reasoningEffort 变动引发的 50x 前缀缓存失效风险（仅告警，不拦截）。
    if (route.reasoningEffort !== undefined) {
      if (
        state.lastEffort !== undefined
        && state.lastEffort !== route.reasoningEffort
        && approxTokens >= EFFORT_DRIFT_WARN_MIN_TOKENS
      ) {
        const transition = `${state.lastEffort}->${route.reasoningEffort}`
        if (state.lastEffortWarnedTransition !== transition) {
          state.lastEffortWarnedTransition = transition
          try {
            host?.logger?.warn?.(
              `[dsh-chatgpt-subscription] DeepSeek V4.1 Flash reasoningEffort changed (${transition}) `
              + `at ~${formatApproxTokens(approxTokens)} context tokens`
              + (route.sessionId ? ` (session ${route.sessionId})` : '')
              + '; changing effort mid-session rewrites the leading system prefix and invalidates the 50x KV prefix cache. '
              + 'Keep reasoningEffort static within one long session and route lower/higher effort work to subagents.',
            )
          } catch {
            // 日志失败不影响主流程。
          }
        }
      }
      state.lastEffort = route.reasoningEffort
    }

    // 2. 只有真人（或上级代理）消息能改写目标；“继续”这类短句保留原目标但开启新回合。
    const currentTurn = typeof payload?.turn === 'number' ? payload.turn : undefined
    if (absorbGoalMessages(state.goals, incoming, currentTurn)) {
      options.goalSummary?.request(route.sessionId, currentGoalSource(state.goals), route)
      state.stepsInTurn = 0
      state.lastAnchoredStep = 0
      state.consecutiveToolErrors = 0
      state.lastErrorTool = undefined
      state.errorAnchorPending = false
      return decision
    }

    state.stepsInTurn += 1

    // 若之前尚未捕获目标（例如中途接管会话），从历史事件补抓最近一条可作目标的消息。
    if (currentGoal(state.goals).length === 0 && isRecord(payload?.agent) && isRecord(payload.agent.session)) {
      const session = payload.agent.session
      let events: readonly SessionEventLike[] | undefined
      if (Array.isArray(session.events)) events = session.events
      else if (typeof session.snapshotEvents === 'function') {
        try { events = session.snapshotEvents() } catch { events = undefined }
      }
      if (events !== undefined) {
        const parentSession = isRecord(session.header) ? session.header['parentSession'] : undefined
        recoverGoalFromEvents(state.goals, events, currentTurn, { allowAgent: typeof parentSession === 'string' && parentSession.length > 0 })
        options.goalSummary?.request(route.sessionId, currentGoalSource(state.goals), route)
      }
    }

    // 先同步持久化 todo 投影，供低上下文周期门控与锚点正文共用。
    const projectedTasks = readSessionTaskLine(host, payload?.agent)
    if (projectedTasks !== undefined && projectedTasks !== state.taskLine) {
      state.taskLine = projectedTasks
      state.taskLineAgeSteps = 0
    } else if (hasOpenTaskLine(state.taskLine)) {
      // 任务行没有变化，才把这一步计入老化；任何实际更新都会清零。
      state.taskLineAgeSteps += 1
    }
    const hasOpenTasks = hasOpenTaskLine(state.taskLine)

    // 3. 检查三大克制触发条件（优先级：连败防卡死 > 压缩恢复 > 水位首次跨越 > 步数周期）。
    let trigger: StateAnchorTrigger | undefined
    let nextWatermarkIndex = state.crossedWatermarkIndex
    for (let i = state.crossedWatermarkIndex + 1; i < watermarks.length; i += 1) {
      if (approxTokens >= watermarks[i]!) nextWatermarkIndex = i
    }

    const stepsSinceAnchor = state.stepsInTurn - state.lastAnchoredStep
    const periodicEligible = approxTokens >= minPeriodicTokens
      || hasOpenTasks
      || stepsSinceAnchor >= stepInterval * 2

    if (state.errorAnchorPending && state.consecutiveToolErrors >= errorThreshold) {
      trigger = 'consecutive-errors'
      state.errorAnchorPending = false
    } else if (state.compactionAnchorPending) {
      trigger = 'compaction'
      state.compactionAnchorPending = false
      if (nextWatermarkIndex > state.crossedWatermarkIndex) state.crossedWatermarkIndex = nextWatermarkIndex
    } else if (nextWatermarkIndex > state.crossedWatermarkIndex) {
      trigger = 'watermark'
      state.crossedWatermarkIndex = nextWatermarkIndex
    } else if (
      state.stepsInTurn >= stepInterval
      && stepsSinceAnchor >= stepInterval
      && periodicEligible
    ) {
      trigger = 'periodic'
    }

    if (trigger === undefined) return decision
    const goalSource = currentGoalSource(state.goals)
    const goal = options.goalSummary?.lookup(goalSource, route) ?? currentGoal(state.goals)
    const doneWhen = currentDoneWhen(state.goals)
    // 周期锚只是重申；既无目标也无任务时没有可重申的内容。
    if (trigger === 'periodic' && goal.length === 0 && doneWhen.length === 0 && state.taskLine.length === 0) return decision

    // 避免同一条消息列表已被其它路径加过锚点。
    if (incoming.some(msg => isRecord(msg) && isRecord(msg['source']) && msg['source']['kind'] === DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND)) {
      return decision
    }

    state.lastAnchoredStep = state.stepsInTurn
    const taskHandoff = state.modelHandoffPending
      && hasOpenTasks
      && state.taskLineAgeSteps >= ANCHOR_TASK_STALE_STEP_THRESHOLD
    const text = renderStateAnchorText({
      step: state.stepsInTurn,
      reason: trigger,
      goal,
      doneWhen,
      tailPack: true,
      earlierGoal: earlierGoals(state.goals),
      tasks: state.taskLine,
      taskStaleSteps: hasOpenTasks ? state.taskLineAgeSteps : 0,
      taskHandoff,
      activeFiles: state.activeFiles,
      consecutiveErrors: state.consecutiveToolErrors,
      lastErrorTool: state.lastErrorTool,
    })
    // 交接提示只属于换模型后的首个锚点；后续重复 notice 不会再次触发。
    state.modelHandoffPending = false
    const existingMessages = Array.isArray(decision.messages) ? decision.messages : []
    return {
      ...decision,
      messages: [...existingMessages, createAnchorMessage(text)],
    }
  }

  const onPostExecute = async (
    exec: ToolExecutionLike,
    result: ToolExecutionResultLike,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const decision = await next()
    if (disposed || !isEnabled(options.enabled)) return decision
    const route = readScopeRoute(exec?.agent)
    if (!isDeepSeekV41Flash(route.model, route.provider)) return decision

    const state = stateFor(exec?.agent, route.sessionId)
    if (state === undefined) return decision

    // Code Mode 中 todo_write 以嵌套调用出现，任务进度同样需要采集。
    const failed = result?.isError === true || (isRecord(decision) && decision['kind'] === 'block')
    if (!failed && exec?.name === 'todo_write') {
      const tasks = summarizeTodos(exec.arguments)
      if (tasks !== undefined) {
        if (tasks !== state.taskLine) state.taskLineAgeSteps = 0
        state.taskLine = tasks
      }
    }
    if (exec?.parent !== undefined) return decision

    const targetFile = extractTargetFile(exec?.arguments)
    if (targetFile !== undefined) recordActiveFile(state, targetFile)

    if (failed) {
      state.consecutiveToolErrors += 1
      state.lastErrorTool = typeof exec?.name === 'string' ? exec.name : undefined
      if (state.consecutiveToolErrors >= errorThreshold) {
        state.errorAnchorPending = true
      }
    } else {
      state.consecutiveToolErrors = 0
      state.lastErrorTool = undefined
      state.errorAnchorPending = false
    }
    return decision
  }

  const onDisposed = (payload: { readonly agent?: unknown } | undefined): void => {
    const route = readScopeRoute(payload?.agent)
    if (route.sessionId !== undefined) statesBySessionId.delete(route.sessionId)
  }

  // 压缩完成后历史被摘要替换，下一步立即重申目标与任务状态。
  const onSessionEvent = (session: { readonly id?: unknown } | undefined, event: { readonly type?: unknown } | undefined): void => {
    if (disposed || event?.type !== 'compaction/end') return
    const id = session?.id
    if (typeof id !== 'string') return
    const state = statesBySessionId.get(id)
    if (state !== undefined) state.compactionAnchorPending = true
  }

  const offPreStep = subscribe(host, 'agent/pre-step', onPreStep as never)
  const offPostExec = subscribe(host, 'tools/post-execute', onPostExecute as never)
  const offDisposed = subscribe(host, 'agent/disposed', onDisposed as never)
  const offSessionEvent = subscribe(host, 'session/event', onSessionEvent as never)

  return () => {
    if (disposed) return
    disposed = true
    for (const off of [offPreStep, offPostExec, offDisposed, offSessionEvent]) {
      try {
        off?.()
      } catch {
        // 忽略单点卸载异常。
      }
    }
    statesBySessionId.clear()
  }
}
