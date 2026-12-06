/**
 * 开源模型共享的 Append-Only 尾部状态锚。触发步数、门槛与水位是产品启发式，按家族
 * 画像分档；追加发生在请求尾部，不改写既有前缀，因此缓存仍可命中。
 */
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import {
  ANCHOR_TASK_STALE_STEP_THRESHOLD,
  defaultEstimateContextTokens,
  hasOpenTaskLine,
  modelSwitchNoticeText,
  readSessionTaskLine,
  renderStateAnchorText,
  summarizeTodos,
} from '../deepseek-v41-flash/state-anchor.ts'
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
} from '../deepseek-v41-flash/goal-intake.ts'
import type { GoalSummaryLookup } from '../goal-summary/index.ts'
import { matchOpenModelScope, type OpenModelProfile } from './profiles.ts'

export const OPEN_MODEL_ANCHOR_SOURCE_KIND = 'open-model-state-anchor'

export const OPEN_MODEL_ANCHOR_PREFIX = '[Open-Model State Anchor'

/** 兼容旧配置保留的阈值；状态锚不再因工具失败触发。 */
export const OPEN_MODEL_CONSECUTIVE_ERROR_THRESHOLD = 2

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'open-model-state-anchor': { kind: 'open-model-state-anchor' } & { form?: 'notice'; summary?: string }
  }
}

const MAX_ACTIVE_FILES = 4
const MAX_FILE_LABEL_CHARS = 36
const DELIVERY_RULE_TAIL = /;?\s*(?:finish|deliver|converge) once [^.]*\.?$/i

/** 周期锚只重申状态与契约；交付语义交给纪律段和可选 Turn Delivery Gate。 */
function neutralRuleLine(ruleLine: string, doneWhen: readonly string[]): string {
  const base = ruleLine.replace(DELIVERY_RULE_TAIL, '').trim().replace(/[;,.]$/, '')
  const continuation = doneWhen.length > 0
    ? 'continue from TASKS/NOW; verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check.'
    : 'continue from TASKS/NOW.'
  return `${base}; ${continuation}`
}

/** 短窗/SWA 家族把契约与规则放尾部；块稀疏、混合线性与稠密模型保持契约靠前。 */
function tailPackAnchor(profile: Pick<OpenModelProfile, 'camp'>): boolean {
  return profile.camp === 'swa-short' || profile.camp === 'swa-deep'
}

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
}

interface AnchorSessionState {
  goals: GoalLedger
  stepsInTurn: number
  lastAnchoredStep: number
  crossedWatermarkIndex: number
  activeFiles: string[]
  taskLine: string
  taskLineAgeSteps: number
  modelHandoffPending: boolean
  lastModelSwitchNotice: string | undefined
  observedChars: number
}

export interface OpenModelStateAnchorOptions {
  readonly enabled?: () => boolean
  readonly stateAnchorEnabledOverride?: boolean
  readonly stepIntervalOverride?: number
  readonly minPeriodicTokensOverride?: number
  readonly contextWatermarksOverride?: readonly number[]
  readonly consecutiveErrorThreshold?: number
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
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
    activeFiles: [],
    taskLine: '',
    taskLineAgeSteps: 0,
    modelHandoffPending: false,
    lastModelSwitchNotice: undefined,
    observedChars: 0,
  }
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

export function renderOpenModelStateAnchorText(input: {
  readonly profile: Pick<OpenModelProfile, 'label' | 'anchorRuleLine' | 'camp'>
  readonly step: number
  readonly reason: 'periodic' | 'watermark' | 'consecutive-errors'
  readonly goal: string
  readonly doneWhen?: readonly string[] | undefined
  readonly goalMerged?: boolean | undefined
  readonly earlierGoal?: string | undefined
  readonly tasks?: string | undefined
  readonly taskStaleSteps?: number | undefined
  readonly taskHandoff?: boolean | undefined
  readonly activeFiles: readonly string[]
  readonly consecutiveErrors: number
  readonly lastErrorTool?: string
}): string {
  return renderStateAnchorText({
    prefix: OPEN_MODEL_ANCHOR_PREFIX,
    modelLabel: input.profile.label,
    goalMerged: input.goalMerged,
    ruleLine: neutralRuleLine(input.profile.anchorRuleLine, input.doneWhen ?? []),
    step: input.step,
    reason: input.reason,
    goal: input.goal,
    doneWhen: input.doneWhen,
    tailPack: tailPackAnchor(input.profile),
    earlierGoal: input.earlierGoal,
    tasks: input.tasks,
    taskStaleSteps: input.taskStaleSteps,
    taskHandoff: input.taskHandoff,
    activeFiles: input.activeFiles,
    consecutiveErrors: input.consecutiveErrors,
    lastErrorTool: input.lastErrorTool,
  })
}

function createAnchorMessage(text: string, label: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: OPEN_MODEL_ANCHOR_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary(`${label} long-horizon state anchor`),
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
        }
      }
    } catch {
      continue
    }
  }
  return undefined
}

/** 安装面向开源模型的尾部状态锚。 */
export function installOpenModelStateAnchor(
  ctx: unknown,
  options: OpenModelStateAnchorOptions = {},
): () => void {
  const host = typeof ctx === 'object' && ctx !== null ? (ctx as EventHostLike) : undefined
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

    const matched = matchOpenModelScope(payload?.agent, payload?.modelSelection)
    if (matched === undefined || !(options.stateAnchorEnabledOverride ?? matched.profile.stateAnchor)) return decision

    const { route, profile } = matched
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

    // 只有真人或上级代理消息能改写目标；“继续”这类短句保留原目标但开启新回合。
    const currentTurn = typeof payload?.turn === 'number' ? payload.turn : undefined
    if (absorbGoalMessages(state.goals, incoming, currentTurn)) {
      options.goalSummary?.request(route.sessionId, currentGoalSource(state.goals), route)
      state.stepsInTurn = 0
      state.lastAnchoredStep = 0
      return decision
    }

    state.stepsInTurn += 1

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

    const stepInterval = Math.max(1, options.stepIntervalOverride ?? profile.anchorStepInterval)
    const minPeriodicTokens = Math.max(0, options.minPeriodicTokensOverride ?? profile.anchorMinPeriodicTokens)
    const watermarks = options.contextWatermarksOverride ?? profile.anchorWatermarks

    // 先同步持久化 todo 投影，供低上下文周期门控与锚点正文共用。
    const projectedTasks = readSessionTaskLine(host, payload?.agent)
    if (projectedTasks !== undefined && projectedTasks !== state.taskLine) {
      state.taskLine = projectedTasks
      state.taskLineAgeSteps = 0
    } else if (hasOpenTaskLine(state.taskLine)) {
      state.taskLineAgeSteps += 1
    }
    const hasOpenTasks = hasOpenTaskLine(state.taskLine)

    let trigger: 'periodic' | 'watermark' | 'consecutive-errors' | undefined
    let nextWatermarkIndex = state.crossedWatermarkIndex
    for (let i = state.crossedWatermarkIndex + 1; i < watermarks.length; i += 1) {
      if (approxTokens >= watermarks[i]!) nextWatermarkIndex = i
    }

    const stepsSinceAnchor = state.stepsInTurn - state.lastAnchoredStep
    const periodicEligible = approxTokens >= minPeriodicTokens
      || hasOpenTasks
      || stepsSinceAnchor >= stepInterval * 2

    if (nextWatermarkIndex > state.crossedWatermarkIndex) {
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
    // 周期锚只是重申；既无目标也无待办任务时没有可重申的内容。
    if (trigger === 'periodic' && goal.length === 0 && doneWhen.length === 0 && state.taskLine.length === 0) return decision

    if (incoming.some(msg => isRecord(msg) && isRecord(msg['source']) && msg['source']['kind'] === OPEN_MODEL_ANCHOR_SOURCE_KIND)) {
      return decision
    }

    state.lastAnchoredStep = state.stepsInTurn
    const taskHandoff = state.modelHandoffPending
      && hasOpenTasks
      && state.taskLineAgeSteps >= ANCHOR_TASK_STALE_STEP_THRESHOLD
    const text = renderOpenModelStateAnchorText({
      profile,
      step: state.stepsInTurn,
      reason: trigger,
      goal,
      doneWhen,
      goalMerged: state.goals.turns[state.goals.turns.length - 1]?.merged === true,
      earlierGoal: earlierGoals(state.goals),
      tasks: state.taskLine,
      taskStaleSteps: hasOpenTasks ? state.taskLineAgeSteps : 0,
      taskHandoff,
      activeFiles: state.activeFiles,
      consecutiveErrors: 0,
    })
    state.modelHandoffPending = false
    const existingMessages = Array.isArray(decision.messages) ? decision.messages : []
    return {
      ...decision,
      messages: [...existingMessages, createAnchorMessage(text, profile.label)],
    }
  }

  const onPostExecute = async (
    exec: ToolExecutionLike,
    result: ToolExecutionResultLike,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const decision = await next()
    if (disposed || !isEnabled(options.enabled)) return decision
    const matched = matchOpenModelScope(exec?.agent)
    if (matched === undefined || !(options.stateAnchorEnabledOverride ?? matched.profile.stateAnchor)) return decision

    const state = stateFor(exec?.agent, matched.route.sessionId)
    if (state === undefined) return decision

    // Code Mode 中 `todo_write` 以嵌套调用出现，任务进度同样需要采集。
    const isError = result?.isError === true || (isRecord(decision) && decision['kind'] === 'block')
    if (!isError && exec?.name === 'todo_write') {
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
    const matched = matchOpenModelScope(payload?.agent)
    if (matched?.route.sessionId !== undefined) {
      statesBySessionId.delete(matched.route.sessionId)
    }
  }

  const offPreStep = subscribe(host, 'agent/pre-step', onPreStep as never)
  const offPostExec = subscribe(host, 'tools/post-execute', onPostExecute as never)
  const offDisposed = subscribe(host, 'agent/disposed', onDisposed as never)

  return () => {
    if (disposed) return
    disposed = true
    for (const off of [offPreStep, offPostExec, offDisposed]) {
      try {
        off?.()
      } catch {
      }
    }
    statesBySessionId.clear()
  }
}
