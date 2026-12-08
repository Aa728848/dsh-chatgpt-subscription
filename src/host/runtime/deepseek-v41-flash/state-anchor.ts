/**
 * V4.1 Flash 专属 Append-Only 紧凑状态锚：在长步、高水位、压缩恢复等节点向请求尾部
 * 追加目标、任务、活动文件与完成条件，并在模型切换时发出缓存失效诊断。
 */
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { isDeepSeekV41Flash, readScopeRoute } from './match.ts'
type ScopeRoute = ReturnType<typeof readScopeRoute>
import {
  asRuntimeEventHost,
  disposeRuntimeSubscriptions,
  isRuntimeHookEnabled,
  subscribeRuntimeEvent,
  type RuntimeEventHost,
} from '../event-host.ts'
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

export const DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND = 'deepseek-v41-flash-anchor'

export const DEEPSEEK_V41_FLASH_ANCHOR_PREFIX = '[V4.1-Flash State Anchor'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'deepseek-v41-flash-anchor': { kind: 'deepseek-v41-flash-anchor' } & { form?: 'notice'; summary?: string }
  }
}

export const ANCHOR_STEP_INTERVAL = 14

export const ANCHOR_MIN_PERIODIC_TOKENS = 64_000

export const ANCHOR_CONTEXT_WATERMARKS: readonly number[] = Object.freeze([
  200_000,
  400_000,
  650_000,
])

export const ANCHOR_CONSECUTIVE_ERROR_THRESHOLD = 2

export const EFFORT_DRIFT_WARN_MIN_TOKENS = 32_000

const MAX_ANCHOR_CHARS = 640
const MAX_DONE_WHEN_CHARS = 600
export const ANCHOR_TASK_STALE_STEP_THRESHOLD = 8
const MAX_TASK_ITEM_CHARS = 48
const MAX_ACTIVE_FILES = 4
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

export interface AnchorSessionState {
  goals: GoalLedger
  stepsInTurn: number
  lastAnchoredStep: number
  crossedWatermarkIndex: number
  activeFiles: string[]
  taskLine: string
  taskLineAgeSteps: number
  modelHandoffPending: boolean
  lastModelSwitchNotice: string | undefined
  compactionAnchorPending: boolean
  lastEffort: string | undefined
  lastEffortWarnedTransition: string | undefined
  observedChars: number
}

export interface StateAnchorOptions {
  readonly enabled?: () => boolean
  readonly stepInterval?: number
  readonly minPeriodicTokens?: number
  readonly contextWatermarks?: readonly number[]
  readonly consecutiveErrorThreshold?: number
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
  readonly goalSummary?: GoalSummaryLookup
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function createSessionState(): AnchorSessionState {
  return {
    goals: createGoalLedger(),
    stepsInTurn: 0,
    lastAnchoredStep: 0,
    crossedWatermarkIndex: -1,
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

/** 把 `TodoItem[]` 归纳成完成数、进行中与下一项的紧凑行。 */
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

export function hasOpenTaskLine(taskLine: string): boolean {
  const match = /^(\d+)\/(\d+)\s+done/.exec(taskLine)
  if (match === null) return taskLine.length > 0
  return Number(match[1]) < Number(match[2])
}

/** 把 `todo_write` 参数归纳成完成数、进行中与下一项的紧凑行。 */
export function summarizeTodos(args: unknown): string | undefined {
  if (!isRecord(args) || !Array.isArray(args['todos'])) return undefined
  return summarizeTodoItems(args['todos'])
}

/**
 * 从持久化 `todos` / `todoReminder` 投影或历史 `todo/write` 事件恢复任务进度；两者都
 * 没有时返回 undefined，让调用方保留内存态并兼容旧代宿主。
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
      }
      try {
        const reminder = stateOf.call(projections, session, 'todoReminder')
        if (isRecord(reminder) && Array.isArray(reminder['unfinishedTodos']) && reminder['unfinishedTodos'].length > 0) {
          return summarizeTodoItems(reminder['unfinishedTodos'])
        }
      } catch {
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
  // 混合代码与中英文按 3.5 字符约 1 token 保守估算。
  return Math.floor(chars / 3.5)
}

function formatApproxTokens(tokens: number): string {
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`
  return String(tokens)
}

export type StateAnchorTrigger = 'periodic' | 'watermark' | 'compaction' | 'consecutive-errors'

/** 渲染不可变完成条件；每条保持完整，超限只标记数量而不静默截断。 */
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
 * 渲染紧凑锚点：头部、ALERT、GOAL、RULE 始终保留；剩余空间依次给 TASKS、EARLIER，
 * 再按新到旧给 FILES。DONE-WHEN 使用独立预算并放到 RULE 前，靠近请求尾部。
 */
export function renderStateAnchorText(input: {
  readonly step: number
  readonly reason: StateAnchorTrigger
  readonly goal: string
  /** 任务明确写出的完成条件；独立于 GOAL 正文，不参与普通摘要预算。 */
  readonly doneWhen?: readonly string[] | undefined
  /** V4.1 Flash：把 DONE-WHEN 与 RULE 放到锚点尾部。 */
  readonly tailPack?: boolean | undefined
  readonly earlierGoal?: string | undefined
  readonly tasks?: string | undefined
  /** 未完成任务连续未变化的步数；达到阈值时前置 STALE 提示。 */
  readonly taskStaleSteps?: number | undefined
  /** 换模型后的首个锚点：由新模型核对并更新一次过期待办。 */
  readonly taskHandoff?: boolean | undefined
  readonly activeFiles: readonly string[]
  readonly consecutiveErrors: number
  readonly lastErrorTool?: string | undefined
  readonly prefix?: string | undefined
  readonly modelLabel?: string | undefined
  readonly goalMerged?: boolean | undefined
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
      // 交接指令不可截断；空间不足时只压缩后续 STALE 与进度详情。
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

export interface StateAnchorScopeMatch<TData> {
  readonly route: ScopeRoute
  readonly stepInterval: number
  readonly minPeriodicTokens: number
  readonly watermarks: readonly number[]
  readonly data: TData
}

export interface StateAnchorCoreConfig<TData> {
  readonly enabled?: () => boolean
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
  readonly goalSummary?: GoalSummaryLookup
  readonly sourceKind: string
  readonly subscribeCompaction?: boolean
  readonly matchScope: (agent: unknown, modelSelection?: unknown) => StateAnchorScopeMatch<TData> | undefined
  readonly sessionIdOnDispose?: (agent: unknown) => string | undefined
  readonly onObservedTokens?: (state: AnchorSessionState, route: ScopeRoute, approxTokens: number, host: RuntimeEventHost | undefined) => void
  readonly renderAnchor: (input: {
    readonly state: AnchorSessionState
    readonly trigger: StateAnchorTrigger
    readonly goal: string
    readonly doneWhen: readonly string[]
    readonly taskStaleSteps: number
    readonly taskHandoff: boolean
    readonly data: TData
  }) => string
  readonly createMessage: (text: string, data: TData) => unknown
}

/** Shared append-only state-anchor loop parameterized by model-family scope and renderer. */
export function installStateAnchorCore<TData>(
  ctx: unknown,
  config: StateAnchorCoreConfig<TData>,
): () => void {
  const host = asRuntimeEventHost(ctx)
  const estimateTokens = config.estimateContextTokens ?? defaultEstimateContextTokens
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
    if (payload?.signal?.aborted === true || !isRuntimeHookEnabled(config.enabled)) return decision

    const matched = config.matchScope(payload?.agent, payload?.modelSelection)
    if (matched === undefined) return decision

    const { route, stepInterval, minPeriodicTokens, watermarks, data } = matched
    const state = stateFor(payload?.agent, route.sessionId)
    if (state === undefined) return decision

    const incoming = Array.isArray(decision.messages)
      ? decision.messages
      : Array.isArray(payload?.messages)
        ? payload.messages
        : []

    for (const msg of incoming) {
      if (isRecord(msg)) state.observedChars += messageText(msg['content']).length
      const notice = modelSwitchNoticeText(msg)
      if (notice !== undefined && notice !== state.lastModelSwitchNotice) {
        state.lastModelSwitchNotice = notice
        state.modelHandoffPending = true
      }
    }

    const approxTokens = estimateTokens(payload?.agent, state.observedChars)
    config.onObservedTokens?.(state, route, approxTokens, host)

    // 只有真人或上级代理消息能改写目标；“继续”这类短句保留原目标但开启新回合。
    const currentTurn = typeof payload?.turn === 'number' ? payload.turn : undefined
    if (absorbGoalMessages(state.goals, incoming, currentTurn)) {
      config.goalSummary?.request(route.sessionId, currentGoalSource(state.goals), route)
      state.stepsInTurn = 0
      state.lastAnchoredStep = 0
      return decision
    }

    state.stepsInTurn += 1

    // 尚未捕获目标时（例如中途接管会话），从历史事件补抓最近一条可作目标的消息。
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
        config.goalSummary?.request(route.sessionId, currentGoalSource(state.goals), route)
      }
    }

    const projectedTasks = readSessionTaskLine(host, payload?.agent)
    if (projectedTasks !== undefined && projectedTasks !== state.taskLine) {
      state.taskLine = projectedTasks
      state.taskLineAgeSteps = 0
    } else if (hasOpenTaskLine(state.taskLine)) {
      // 任务行没有变化才计入老化；任何实际更新都会清零。
      state.taskLineAgeSteps += 1
    }
    const hasOpenTasks = hasOpenTaskLine(state.taskLine)

    // 触发优先级：压缩恢复 > 水位首次跨越 > 步数周期。
    let trigger: StateAnchorTrigger | undefined
    let nextWatermarkIndex = state.crossedWatermarkIndex
    for (let i = state.crossedWatermarkIndex + 1; i < watermarks.length; i += 1) {
      if (approxTokens >= watermarks[i]!) nextWatermarkIndex = i
    }

    const stepsSinceAnchor = state.stepsInTurn - state.lastAnchoredStep
    const periodicEligible = approxTokens >= minPeriodicTokens
      || hasOpenTasks
      || stepsSinceAnchor >= stepInterval * 2

    if (config.subscribeCompaction && state.compactionAnchorPending) {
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
    const goal = config.goalSummary?.lookup(goalSource, route) ?? currentGoal(state.goals)
    const doneWhen = currentDoneWhen(state.goals)
    // 周期锚只是重申；既无目标也无任务时没有可重申的内容。
    if (trigger === 'periodic' && goal.length === 0 && doneWhen.length === 0 && state.taskLine.length === 0) return decision

    if (incoming.some(msg => isRecord(msg) && isRecord(msg['source']) && msg['source']['kind'] === config.sourceKind)) {
      return decision
    }

    state.lastAnchoredStep = state.stepsInTurn
    const taskHandoff = state.modelHandoffPending
      && hasOpenTasks
      && state.taskLineAgeSteps >= ANCHOR_TASK_STALE_STEP_THRESHOLD
    const text = config.renderAnchor({
      state,
      trigger,
      goal,
      doneWhen,
      taskStaleSteps: hasOpenTasks ? state.taskLineAgeSteps : 0,
      taskHandoff,
      data,
    })
    // 交接提示只属于换模型后的首个锚点；重复 notice 不会再次触发。
    state.modelHandoffPending = false
    const existingMessages = Array.isArray(decision.messages) ? decision.messages : []
    return {
      ...decision,
      messages: [...existingMessages, config.createMessage(text, data)],
    }
  }

  const onPostExecute = async (
    exec: ToolExecutionLike,
    result: ToolExecutionResultLike,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const decision = await next()
    if (disposed || !isRuntimeHookEnabled(config.enabled)) return decision
    const matched = config.matchScope(exec?.agent)
    if (matched === undefined) return decision

    const state = stateFor(exec?.agent, matched.route.sessionId)
    if (state === undefined) return decision

    // Code Mode 中 `todo_write` 以嵌套调用出现，任务进度同样需要采集。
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
    return decision
  }

  const onDisposed = (payload: { readonly agent?: unknown } | undefined): void => {
    const sessionId = config.sessionIdOnDispose
      ? config.sessionIdOnDispose(payload?.agent)
      : config.matchScope(payload?.agent)?.route.sessionId
    if (sessionId !== undefined) statesBySessionId.delete(sessionId)
  }

  const offs: (((() => void) | undefined))[] = [
    subscribeRuntimeEvent(host, 'agent/pre-step', onPreStep as never),
    subscribeRuntimeEvent(host, 'tools/post-execute', onPostExecute as never),
    subscribeRuntimeEvent(host, 'agent/disposed', onDisposed as never),
  ]
  if (config.subscribeCompaction) {
    // 压缩后历史被摘要替换，下一步立即重申目标与任务状态。
    const onSessionEvent = (session: { readonly id?: unknown } | undefined, event: { readonly type?: unknown } | undefined): void => {
      if (disposed || event?.type !== 'compaction/end') return
      const id = session?.id
      if (typeof id !== 'string') return
      const state = statesBySessionId.get(id)
      if (state !== undefined) state.compactionAnchorPending = true
    }
    offs.push(subscribeRuntimeEvent(host, 'session/event', onSessionEvent as never))
  }

  return () => {
    if (disposed) return
    disposed = true
    disposeRuntimeSubscriptions(offs)
    statesBySessionId.clear()
  }
}

/** 安装仅对 V4.1 Flash 生效的状态锚与 Effort 缓存诊断器。 */
export function installDeepSeekV41FlashStateAnchor(
  ctx: unknown,
  options: StateAnchorOptions = {},
): () => void {
  const stepInterval = Math.max(1, options.stepInterval ?? ANCHOR_STEP_INTERVAL)
  const minPeriodicTokens = Math.max(0, options.minPeriodicTokens ?? ANCHOR_MIN_PERIODIC_TOKENS)
  const watermarks = options.contextWatermarks ?? ANCHOR_CONTEXT_WATERMARKS
  return installStateAnchorCore<undefined>(ctx, {
    enabled: options.enabled,
    estimateContextTokens: options.estimateContextTokens,
    goalSummary: options.goalSummary,
    sourceKind: DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND,
    subscribeCompaction: true,
    matchScope: (agent, modelSelection) => {
      const route = readScopeRoute(agent, modelSelection)
      return isDeepSeekV41Flash(route.model, route.provider)
        ? { route, stepInterval, minPeriodicTokens, watermarks, data: undefined }
        : undefined
    },
    sessionIdOnDispose: (agent) => readScopeRoute(agent).sessionId,
    onObservedTokens: (state, route, approxTokens, host) => {
      // 检测会话中途 reasoningEffort 变动引发的 50x 前缀缓存失效风险（仅告警，不拦截）。
      if (route.reasoningEffort === undefined) return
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
          }
        }
      }
      state.lastEffort = route.reasoningEffort
    },
    renderAnchor: ({ state, trigger, goal, doneWhen, taskStaleSteps, taskHandoff }) => renderStateAnchorText({
      step: state.stepsInTurn,
      reason: trigger,
      goal,
      doneWhen,
      tailPack: true,
      earlierGoal: earlierGoals(state.goals),
      tasks: state.taskLine,
      taskStaleSteps,
      taskHandoff,
      activeFiles: state.activeFiles,
      consecutiveErrors: 0,
    }),
    createMessage: (text) => createAnchorMessage(text),
  })
}
