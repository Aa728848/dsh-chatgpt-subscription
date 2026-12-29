/**
 * 长推理本身不是停滞。只有不同步骤重复相同证据，才可加速升级或中断下一次纯推理。
 * 独立的推理坍塌守卫负责处理流内复读。
 * enableStreamCut 为 false 时只被动累计推理长度并发送尾部软提醒，不取消请求、不截断流式输出。
 */
import { allowsModelGuidance, type ModelScaffoldingOptions } from '../scaffolding-policy.ts'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import {
  resolveRegisteredAgent,
  type GuardAgentLike,
  type ReasoningCollapseContext,
} from '../reasoning-collapse-guard/index.ts'
import { isDeepSeekV41Flash, readScopeRoute } from './match.ts'
import { isRealUserMessage } from './state-anchor.ts'
import { subscribeRuntimeEvent as subscribe } from '../event-host.ts'

export const DEEPSEEK_V41_FLASH_PROGRESS_PREFIX = '[V4.1-Flash Progress Check'

/** 一、二、三级干预对应的无进展步数门槛。 */
export const PROGRESS_STEP_THRESHOLDS: readonly [number, number, number] = Object.freeze([6, 10, 14] as const)

/** 一、二、三级干预对应的无进展累计推理字符门槛。 */
export const PROGRESS_REASONING_CHAR_THRESHOLDS: readonly [number, number, number] = Object.freeze([24_000, 48_000, 80_000] as const)

export const PROGRESS_STREAM_CUT_CHARS = 32_000

const DEFAULT_MAX_STREAM_CUTS = 2
const DEFAULT_MAX_NOTICES = 6
const MAX_EVIDENCE = 256
const MAX_FINGERPRINT_CHARS = 32_768

/** 成功即视为实质修改的工具。 */
const MUTATING_TOOL = /^(?:edit|write|multi_?edit|apply_patch|notebook_edit|str_replace\w*|create_file|delete_file|rename_file|move_file)$/
/** 返回用户输入的工具：得到回答即视为新信息。 */
const USER_INPUT_TOOLS: ReadonlySet<string> = new Set(['ask_user_question', 'ask_user', 'request_user_input', 'exit_plan_mode'])
/** 不代表任务推进、也不计入证据的协调类工具。 */
const IGNORED_TOOLS: ReadonlySet<string> = new Set(['progress_update', 'dispatch_ledger', 'code_tools_list', 'code_tools_search', 'code_tools_describe'])

type Level = 0 | 1 | 2 | 3

export interface ProgressGovernorOptions extends ModelScaffoldingOptions {
  readonly enabled?: () => boolean
  readonly stepThresholds?: readonly [number, number, number]
  readonly reasoningCharThresholds?: readonly [number, number, number]
  readonly streamCutChars?: number
  readonly maxStreamCutsPerRequest?: number
  readonly maxNoticesPerRequest?: number
  /** Route predicate; defaults to exact DeepSeek V4.1 Flash matching. */
  readonly matchModel?: (model: unknown, provider?: unknown) => boolean
  /** Evidence mode counts child results and the program output, not edits to the wrapper code or description. */
  readonly programOutputEvidence?: (model: string | undefined, provider: string | undefined) => boolean
  /** When false, reasoning chunks are only counted passively and never cut or steered. */
  readonly enableStreamCut?: boolean
  /** Header tag of emitted notices; constant per installation so prefixes never drift mid-session. */
  readonly noticePrefix?: string
  /** Summary label stored on emitted notice messages. */
  readonly noticeSummary?: string
  /** Model label used in host warning logs. */
  readonly logLabel?: string
  /** Cancellation reason when stream cutting is enabled. */
  readonly cancelReason?: string
}

interface GovernorState {
  readonly routeKey: string
  stepsSinceProgress: number
  reasoningSinceProgress: number
  repeatedSteps: number
  repeatedThisStep: boolean
  advancedThisStep: boolean
  level: Level
  deliveredLevel: Level
  noticesThisRequest: number
  cutsThisRequest: number
  evidence: Map<string, true>
  todoStatuses: Map<string, string>
}

interface StreamRequestLike {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly sessionId?: string | undefined
  readonly purpose?: string | undefined
}

interface StreamChunkLike {
  readonly type?: string
  readonly text?: string | undefined
  readonly blockType?: string
  readonly block?: { readonly type?: string }
}

interface HostLike extends ReasoningCollapseContext {
  off?(name: string, listener: (...args: never[]) => unknown): unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function assertThresholds(name: string, value: readonly number[]): void {
  if (value.length !== 3 || value.some(item => !Number.isInteger(item) || item < 1) || !(value[0]! < value[1]! && value[1]! < value[2]!)) {
    throw new Error(`progress-governor: ${name} must be three strictly increasing positive integers`)
  }
}

function assertPositive(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw new Error(`progress-governor: ${name} must be an integer >= 1`)
}

function createState(routeKey: string): GovernorState {
  return {
    routeKey,
    stepsSinceProgress: 0,
    reasoningSinceProgress: 0,
    repeatedSteps: 0,
    repeatedThisStep: false,
    advancedThisStep: false,
    level: 0,
    deliveredLevel: 0,
    noticesThisRequest: 0,
    cutsThisRequest: 0,
    evidence: new Map(),
    todoStatuses: new Map(),
  }
}

function markProgress(state: GovernorState): void {
  state.stepsSinceProgress = 0
  state.reasoningSinceProgress = 0
  state.repeatedSteps = 0
  state.repeatedThisStep = false
  state.advancedThisStep = true
  state.level = 0
  state.deliveredLevel = 0
}

function boundText(text: string): string {
  if (text.length <= MAX_FINGERPRINT_CHARS) return text
  const half = MAX_FINGERPRINT_CHARS / 2
  return `${text.slice(0, half)}\u0000${text.length}\u0000${text.slice(-half)}`
}

function stableStringify(value: unknown, depth = 0): string {
  if (depth > 6) return '"…"'
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item, depth + 1)).join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key], depth + 1)}`).join(',')}}`
  }
  if (typeof value === 'bigint') return value.toString()
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return 'null'
  }
}

function resultText(result: unknown): string {
  if (!isRecord(result)) return ''
  const parts: string[] = []
  if (Array.isArray(result['content'])) {
    for (const block of result['content']) {
      if (isRecord(block) && typeof block['text'] === 'string') parts.push(block['text'])
    }
  }
  if (result['value'] !== undefined) parts.push(stableStringify(result['value']))
  return parts.join('\n')
}

function digest(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36) + ':' + text.length.toString(36)
}

function todoProgress(state: GovernorState, args: unknown): boolean {
  if (!isRecord(args) || !Array.isArray(args['todos'])) return false
  const next = new Map<string, string>()
  let progressed = false
  for (const todo of args['todos']) {
    if (!isRecord(todo) || typeof todo['content'] !== 'string' || typeof todo['status'] !== 'string') continue
    if (todo['status'] === 'completed' && state.todoStatuses.get(todo['content']) !== 'completed') progressed = true
    next.set(todo['content'], todo['status'])
  }
  state.todoStatuses = next
  return progressed
}

/** Only retain digests; the source may contain local paths, commands and file contents. */
export function toolEvidenceKey(name: string, args: unknown, result: unknown): string {
  return `${name}\u0000${digest(boundText(stableStringify(args)))}\u0000${digest(boundText(resultText(result)))}`
}

/** A new range or changed output is evidence; alternating two seen reads is not. Keep only bounded digests. */
export function rememberToolEvidence(seen: Map<string, true>, name: string, args: unknown, result: unknown): boolean {
  const fingerprint = toolEvidenceKey(name, args, result)
  const repeated = seen.delete(fingerprint)
  seen.set(fingerprint, true)
  if (seen.size > MAX_EVIDENCE) {
    const oldest = seen.keys().next().value
    if (oldest !== undefined) seen.delete(oldest)
  }
  return !repeated
}

function classifyProgress(state: GovernorState, name: string, args: unknown, result: unknown): boolean {
  if (USER_INPUT_TOOLS.has(name)) return true
  if (name === 'todo_write') return todoProgress(state, args)
  if (MUTATING_TOOL.test(name)) return true
  return rememberToolEvidence(state.evidence, name, args, result)
}

export function renderProgressNotice(input: {
  readonly level: 1 | 2 | 3
  readonly steps: number
  readonly interrupted: boolean
  readonly prefix?: string
}): string {
  // 推理字符数只用于内部分级，不暴露给模型，避免被误读为推理或上下文额度。
  const header = `${input.prefix ?? DEEPSEEK_V41_FLASH_PROGRESS_PREFIX} | level=${input.level} | steps=${input.steps}${input.interrupted ? ' | interrupted' : ''}]`
  const lead = input.interrupted
    ? 'Your previous reasoning was stopped because the task has made no progress since the last check. '
    : 'Check the current evidence before continuing. '
  const body = input.level === 1
    ? 'If a fact is uncertain, make one minimal tool call to test it. Keep useful progress; do not repeat passed checks.'
    : input.level === 2
      ? 'Identify the first unresolved fact. Change the hypothesis or choose a single next action that distinguishes alternatives.'
      : 'Try a different safe approach or report the concrete blocker. Use ask_user_question only for a missing user decision, credential or required approval. Do not claim the task is complete without verification.'
  return `${header}\n${lead}${body}`
}

function createNotice(text: string, summary = 'DeepSeek V4.1 Flash progress check'): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: PLUGIN_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary(summary),
    },
  })
}

/** 安装 V4.1 Flash 进展治理器；非法阈值立即抛错。 */
export function installDeepSeekV41FlashProgressGovernor(
  ctx: unknown,
  options: ProgressGovernorOptions = {},
): () => void {
  const stepThresholds = options.stepThresholds ?? PROGRESS_STEP_THRESHOLDS
  const charThresholds = options.reasoningCharThresholds ?? PROGRESS_REASONING_CHAR_THRESHOLDS
  const cutChars = options.streamCutChars ?? PROGRESS_STREAM_CUT_CHARS
  const maxCuts = options.maxStreamCutsPerRequest ?? DEFAULT_MAX_STREAM_CUTS
  const maxNotices = options.maxNoticesPerRequest ?? DEFAULT_MAX_NOTICES
  const matchModel = options.matchModel ?? isDeepSeekV41Flash
  const streamCutEnabled = options.enableStreamCut !== false
  const noticePrefix = options.noticePrefix ?? DEEPSEEK_V41_FLASH_PROGRESS_PREFIX
  const noticeSummary = options.noticeSummary ?? 'DeepSeek V4.1 Flash progress check'
  const logLabel = options.logLabel ?? 'DeepSeek V4.1 Flash'
  const cancelReason = options.cancelReason ?? 'deepseek-v41-flash-progress-governor'
  assertThresholds('stepThresholds', stepThresholds)
  assertThresholds('reasoningCharThresholds', charThresholds)
  assertPositive('streamCutChars', cutChars)
  assertPositive('maxStreamCutsPerRequest', maxCuts)
  assertPositive('maxNoticesPerRequest', maxNotices)

  if (!isRecord(ctx)) return () => {}
  const host = ctx as HostLike
  const states = new Map<string, GovernorState>()
  let disposed = false

  const enabled = (): boolean => {
    if (disposed) return false
    if (options.enabled === undefined) return true
    try { return options.enabled() !== false } catch { return false }
  }

  const stateFor = (sessionId: string, model?: string, provider?: string): GovernorState => {
    let state = states.get(sessionId)
    const routeKey = JSON.stringify([provider, model])
    if (state === undefined || state.routeKey !== routeKey) {
      state = createState(routeKey)
      states.set(sessionId, state)
    }
    return state
  }

  const levelFor = (state: GovernorState): Level => {
    let level: Level = 0
    for (let i = 0; i < 3; i += 1) {
      const longStall = state.reasoningSinceProgress >= charThresholds[i]! && (i === 0 || state.repeatedSteps >= 2)
      if (state.stepsSinceProgress >= stepThresholds[i]! || longStall) level = (i + 1) as Level
    }
    return level
  }

  const warn = (message: string): void => {
    try { host.logger?.warn(`[dsh-chatgpt-subscription] ${message}`) } catch {  }
  }

  const onPreStep = async (
    payload: { readonly agent?: unknown; readonly messages?: readonly unknown[]; readonly modelSelection?: unknown; readonly signal?: { readonly aborted?: boolean } } | undefined,
    next: () => Promise<{ readonly kind?: string; readonly messages?: readonly unknown[] } | undefined>,
  ): Promise<unknown> => {
    const decision = await next()
    if (decision === undefined || decision.kind === 'reject' || payload?.signal?.aborted === true) return decision
    const route = readScopeRoute(payload?.agent, payload?.modelSelection)
    if (route.sessionId === undefined) return decision
    if (!enabled() || !matchModel(route.model, route.provider) || !allowsModelGuidance(options, payload?.agent, route)) {
      states.delete(route.sessionId)
      return decision
    }
    const state = stateFor(route.sessionId, route.model, route.provider)
    const incoming = Array.isArray(decision.messages) ? decision.messages : Array.isArray(payload?.messages) ? payload.messages : []

    // 新的真实用户输入就是新信息：清零停滞计量，并重开本次请求的干预预算。
    if (incoming.some(isRealUserMessage)) {
      markProgress(state)
      state.advancedThisStep = false
      state.evidence.clear()
      state.todoStatuses.clear()
      state.noticesThisRequest = 0
      state.cutsThisRequest = 0
      return decision
    }

    // Child calls and their wrapper form one observation. New evidence wins in either order.
    state.repeatedSteps = state.repeatedThisStep && !state.advancedThisStep ? state.repeatedSteps + 1 : 0
    state.repeatedThisStep = false
    state.advancedThisStep = false
    state.stepsSinceProgress += 1
    const target = levelFor(state)
    if (target > state.level) state.level = target
    if (state.level === 0 || state.level <= state.deliveredLevel || state.noticesThisRequest >= maxNotices) return decision

    state.deliveredLevel = state.level
    state.noticesThisRequest += 1
    const text = renderProgressNotice({
      level: state.level as 1 | 2 | 3,
      steps: state.stepsSinceProgress,
      interrupted: false,
      prefix: noticePrefix,
    })
    const existing = Array.isArray(decision.messages) ? decision.messages : []
    return { ...decision, messages: [...existing, createNotice(text, noticeSummary)] }
  }

  const onPostExecute = async (
    exec: { readonly name?: unknown; readonly arguments?: unknown; readonly agent?: unknown } | undefined,
    result: unknown,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const decision = await next()
    if (!enabled()) return decision
    const route = readScopeRoute(exec?.agent)
    if (route.sessionId === undefined || !matchModel(route.model, route.provider)) return decision
    if (!allowsModelGuidance(options, exec?.agent, route)) return decision
    const name = typeof exec?.name === 'string' ? exec.name : ''
    if (!name || IGNORED_TOOLS.has(name) || (isRecord(decision) && decision['kind'] === 'block')) return decision
    const failed = isRecord(result) && result['isError'] === true
    const state = stateFor(route.sessionId, route.model, route.provider)
    const wrapper = (name === 'code_run' || name === 'run_code')
      && options.programOutputEvidence?.(route.model, route.provider) !== false
    const args = wrapper ? undefined : exec?.arguments
    if (failed) {
      if (!rememberToolEvidence(state.evidence, `error:${name}`, args, result)) state.repeatedThisStep = true
    } else if (classifyProgress(state, name, args, result)) {
      markProgress(state)
    } else if (name !== 'todo_write') {
      state.repeatedThisStep = true
    }
    return decision
  }

  const cut = (state: GovernorState, agent: GuardAgentLike, sessionId: string): void => {
    state.cutsThisRequest += 1
    const level = Math.min(3, Math.max(state.level, state.deliveredLevel) + 1) as 1 | 2 | 3
    state.level = level
    state.deliveredLevel = level
    state.noticesThisRequest += 1
    const text = renderProgressNotice({ level, steps: state.stepsSinceProgress, interrupted: true, prefix: noticePrefix })
    warn(`${logLabel} progress governor stopped no-progress reasoning at level ${level} (cut ${state.cutsThisRequest}/${maxCuts}, session ${sessionId})`)
    agent.cancel?.({ kind: 'hook', reason: cancelReason }, { keepInbox: true })
    queueMicrotask(() => {
      if (!enabled() || states.get(sessionId) !== state || state.deliveredLevel !== level) return
      try {
        agent.steer?.(createNotice(text, noticeSummary))
      } catch (error) {
        warn(`${logLabel} progress governor could not queue the resume: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  const onStream = (
    request: StreamRequestLike | undefined,
    next: () => AsyncIterable<StreamChunkLike>,
  ): AsyncIterable<StreamChunkLike> => {
    const sessionId = request?.sessionId
    if (!enabled() || request?.purpose !== undefined || typeof sessionId !== 'string') return next()
    const agent = resolveRegisteredAgent(host, sessionId)
    const route = agent === undefined ? undefined : readScopeRoute(agent)
    const model = request?.model ?? route?.model
    const provider = request?.provider ?? route?.provider
    if (!matchModel(model, provider)) return next()
    const streamRoute = { ...(model ? { model } : {}), ...(provider ? { provider } : {}) }
    if (!allowsModelGuidance(options, agent, streamRoute)) return next()
    const state = stateFor(sessionId, model, provider)
    const canCut = streamCutEnabled && typeof agent?.cancel === 'function' && typeof agent.steer === 'function'

    return (async function* guarded(): AsyncIterable<StreamChunkLike> {
      let attempt = 0
      let pureReasoning = true
      for await (const chunk of next()) {
        if (chunk.type === 'text-delta' || chunk.type === 'tool-call-delta'
          || (chunk.type === 'block-start' && chunk.blockType !== 'reasoning')
          || (chunk.type === 'block-end' && chunk.block?.type !== 'reasoning')) pureReasoning = false
        if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          attempt += chunk.text.length
          state.reasoningSinceProgress += chunk.text.length
          if (
            canCut
            && enabled()
            && pureReasoning
            && states.get(sessionId) === state
            && state.deliveredLevel >= 1
            && state.repeatedSteps >= 2 && state.stepsSinceProgress >= stepThresholds[0]
            && state.noticesThisRequest < maxNotices
            && attempt >= cutChars
            && state.cutsThisRequest < maxCuts
            && allowsModelGuidance(options, agent, streamRoute)
          ) {
            cut(state, agent!, sessionId)
            return
          }
        }
        yield chunk
      }
    })()
  }

  const onDisposed = (payload: { readonly agent?: unknown } | undefined): void => {
    const sessionId = readScopeRoute(payload?.agent).sessionId
    if (sessionId !== undefined) states.delete(sessionId)
  }

  const releases = [
    subscribe(host, 'agent/pre-step', onPreStep as never, true),
    subscribe(host, 'tools/post-execute', onPostExecute as never, true),
    subscribe(host, 'llm/stream', onStream as never, true),
    subscribe(host, 'agent/disposed', onDisposed as never, true),
  ]

  return () => {
    if (disposed) return
    disposed = true
    for (const release of releases) {
      try { release?.() } catch {  }
    }
    states.clear()
  }
}
