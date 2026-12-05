/**
 * 开源模型共享 Append-Only 零改前缀尾部状态锚（State Anchor）。
 *
 * 当前画像按以下架构事实分档；触发步数、门槛与水位仍是产品启发式，不是论文结论：
 * - **阵营 A（Kimi K3 KDA+Gated MLA、K3.1 KDA+Gated DSA、Qwen GDN+Gated/QSA、
 *   GLM-5.3-Flash KDA+DSA、Ling 7:1 KDA+Gated MLA）**：
 *   固定递推状态与全注意力/稀疏路径并存；显式路径与符号是否有益仍是产品假设；
 * - **阵营 B（GLM-5.2/5.3 IndexShare、MiniMax M3/M3.1 MSA、MiniMax M4 MSA2、
 *   DeepSeek V4 CSA+HCA、Hy4）**：
 *   MiniMax M3 每个 GQA 组选 2,048 tokens、4 组合计 8,192；M4 全部 query head 共享 2,048；
 * - **阵营 C（Step-3.5/3.7 SWA W=512、Step-5 局部 SWA + Sparse GQA、MiMo-V2.6 SWA W=128）**：
 *   局部层窗口很窄，但 full/global/sparse 路径仍可访问更远历史；不能把局部窗口写成全模型可见范围。
 *
 * 仅在步数周期、上下文水位首次跨越或连续工具失败时，于 `agent/pre-step` 尾部追加一段
 * 紧凑的状态锚——0% 破坏前方前缀缓存，严格排除 DeepSeek V4.1 Flash
 * 与全部闭源模型。
 *
 * @module @eddyskywalker/dsh-chatgpt-subscription/host/open-models/state-anchor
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

/** 开源模型共享状态锚的消息来源 kind。 */
export const OPEN_MODEL_ANCHOR_SOURCE_KIND = 'open-model-state-anchor'

/** 锚点文本固定前缀（供检索意图分类器与自身幂等检查识别）。 */
export const OPEN_MODEL_ANCHOR_PREFIX = '[Open-Model State Anchor'

/** 连续工具失败触发即时纠偏锚点的默认次数。 */
export const OPEN_MODEL_CONSECUTIVE_ERROR_THRESHOLD = 2

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** 本包面向开源长上下文/稀疏/线性/SWA 模型在尾部追加的零改前缀状态锚。 */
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

/** 短窗/SWA 阵营把契约与规则放在尾部；块稀疏、混合线性与稠密模型保持契约靠前。 */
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
  /** 最近几个回合的目标；GOAL 取最新回合，更早回合仅作参考。 */
  goals: GoalLedger
  stepsInTurn: number
  lastAnchoredStep: number
  crossedWatermarkIndex: number
  consecutiveToolErrors: number
  lastErrorTool: string | undefined
  errorAnchorPending: boolean
  activeFiles: string[]
  /** 最近一次 `todo_write` 或持久化 `todos` / `todoReminder` 投影归纳出的紧凑任务进度。 */
  taskLine: string
  /** 未完成任务清单连续未变化的步数。 */
  taskLineAgeSteps: number
  /** 宿主已注入换模型 notice，等待下一次状态锚完成一次待办交接。 */
  modelHandoffPending: boolean
  /** 最近一次 notice 文本；同一 notice 重复注入时不重复交接。 */
  lastModelSwitchNotice: string | undefined
  observedChars: number
}

export interface OpenModelStateAnchorOptions {
  /** 活引用读取器；返回 false 时彻底旁路。默认 true。 */
  readonly enabled?: () => boolean
  /** 显式实验开关；省略时遵循画像，生产画像默认关闭。 */
  readonly stateAnchorEnabledOverride?: boolean
  /** 可选自定义步数周期覆盖（测试用）。 */
  readonly stepIntervalOverride?: number
  /** 可选自定义低上下文周期静默门槛覆盖（测试用；0 表示不静默）。 */
  readonly minPeriodicTokensOverride?: number
  /** 可选自定义水位表覆盖（测试用）。 */
  readonly contextWatermarksOverride?: readonly number[]
  /** 可选连续工具报错阈值（默认 2）。 */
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

/** 渲染紧凑尾部状态锚文本（保持简短以减少噪声与 token 开销）。 */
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
 * 安装面向开源模型共享的尾部状态锚点。
 */
export function installOpenModelStateAnchor(
  ctx: unknown,
  options: OpenModelStateAnchorOptions = {},
): () => void {
  const host = typeof ctx === 'object' && ctx !== null ? (ctx as EventHostLike) : undefined
  const errorThreshold = Math.max(1, options.consecutiveErrorThreshold ?? OPEN_MODEL_CONSECUTIVE_ERROR_THRESHOLD)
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

    // 只有真人（或上级代理）消息能改写目标；“继续”这类短句保留原目标但开启新回合。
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

    if (state.errorAnchorPending && state.consecutiveToolErrors >= errorThreshold) {
      trigger = 'consecutive-errors'
      state.errorAnchorPending = false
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
      consecutiveErrors: state.consecutiveToolErrors,
      lastErrorTool: state.lastErrorTool,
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

    // Code Mode 中 `todo_write` 以嵌套调用出现，任务进度同样需要实时采集。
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

    if (isError) {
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
        // 忽略单点卸载异常。
      }
    }
    statesBySessionId.clear()
  }
}
