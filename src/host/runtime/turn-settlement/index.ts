import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { appendSessionRecord } from '../session-records.ts'
import { readSessionTaskLine, renderDoneWhenBlock } from '../deepseek-v41-flash/state-anchor.ts'
import { isDeepSeekV41Flash, readScopeRoute } from '../deepseek-v41-flash/match.ts'
import { absorbGoalMessages, classifyGoalIntake, createGoalLedger, currentContractKey, currentDoneWhen, type GoalLedger } from '../deepseek-v41-flash/goal-intake.ts'
import { matchOpenModelProfile } from '../open-models/profiles.ts'

export const TURN_SETTLEMENT_RECORD = 'plugin:dsh-chatgpt-subscription/turn-settle'
const ASK_TOOLS = new Set(['ask_user_question', 'ask_user', 'request_user_input', 'enter_plan_mode', 'exit_plan_mode', 'leave_plan_mode'])
const BLOCKERS = new Set(['credential', 'user-decision', 'destructive-confirm', 'safety', 'external-env', 'tool-failure'])
const HIGH_RISK = /重启|合并|删除|发布|推送|提交|凭据|权限|安全|人机|验证|restart|merge|delete|publish|push|credential|permission|safety|destructive|production|confirm|approval/i

export type TurnSettlementCategory = 'waiting' | 'open-todos' | 'asked' | 'done'
export type TurnBlocker = 'credential' | 'user-decision' | 'destructive-confirm' | 'safety' | 'external-env' | 'tool-failure'

export interface TurnSettlementRecordData {
  readonly version: 1
  readonly turn: number
  readonly category: TurnSettlementCategory
  readonly taskLine: string
  readonly asked: boolean
  readonly blocker?: TurnBlocker
  readonly openTodoSettlements: number
  readonly reminders: number
  readonly remindersWithTools: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:dsh-chatgpt-subscription/turn-settle': TurnSettlementRecordData
  }
}

export interface TurnSettlementOptions {
  readonly enabled?: () => boolean
  readonly completionCheck?: () => boolean
  readonly questionCheck?: () => boolean
  readonly markersEnabled?: () => boolean
  readonly pendingWork?: (sessionId: string) => boolean
  readonly logger?: { info?(message: string): void; warn(message: string): void }
}

interface SettlementState {
  readonly goals: GoalLedger
  readonly turns: Set<number>
  goal: string
  remindersForGoal: number
  reminders: number
  remindersWithTools: number
  openTodoSettlements: number
  pendingReminderTurn?: number
  blocker?: TurnBlocker
  markerBuffer: string
  markerFenced: boolean
}

interface EventLike { readonly type?: unknown; readonly data?: unknown }
interface SessionLike {
  readonly id?: unknown
  readonly events?: readonly EventLike[]
  snapshotEvents?(): readonly EventLike[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function createState(): SettlementState {
  return { goals: createGoalLedger(), turns: new Set(), goal: '', remindersForGoal: 0, reminders: 0, remindersWithTools: 0, openTodoSettlements: 0, markerBuffer: '', markerFenced: false }
}

function eventsOf(session: SessionLike): readonly EventLike[] {
  if (Array.isArray(session.events)) return session.events
  try { return session.snapshotEvents?.() ?? [] } catch { return [] }
}

function hasOpenTasks(taskLine: string): boolean {
  const match = /^(\d+)\/(\d+)\s+done/.exec(taskLine)
  return match === null ? taskLine.length > 0 : Number(match[1]) < Number(match[2])
}

export function classifyTurnSettlement(input: { waiting: boolean; openTodos: boolean; asked: boolean }): TurnSettlementCategory {
  if (input.waiting) return 'waiting'
  if (input.openTodos) return 'open-todos'
  if (input.asked) return 'asked'
  return 'done'
}

export function isLowRiskQuestion(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 500 || HIGH_RISK.test(trimmed)) return false
  return /(?:要我|需要我|是否要我|我可以).*(?:吗|？)$/.test(trimmed)
    || /\b(?:shall I|would you like me to|do you want me to)\b[^?\n]*\?\s*$/i.test(trimmed)
}

function subscribe(host: unknown, event: string, listener: (...args: never[]) => unknown): (() => void) | undefined {
  if (!isRecord(host) || typeof host['on'] !== 'function') return undefined
  const on = host['on'] as (name: string, fn: (...args: never[]) => unknown, options?: unknown) => unknown
  for (const options of [{ global: true }, undefined]) {
    try {
      const handle = options === undefined ? on(event, listener) : on(event, listener, options)
      if (typeof handle === 'function') return handle as () => void
      if (isRecord(handle) && typeof handle['dispose'] === 'function') return () => { (handle['dispose'] as () => void)() }
      return () => { try { (host['off'] as ((name: string, fn: unknown) => unknown) | undefined)?.(event, listener) } catch { /* ignore */ } }
    } catch { /* try the next event shape */ }
  }
  return undefined
}

function finalFacts(events: readonly EventLike[], turn: number): { step: number; hasTools: boolean; asked: boolean; text: string; openJobs: boolean } {
  let step = 0
  let hasTools = false
  let asked = false
  let text = ''
  const jobs = new Map<string, boolean>()
  for (const event of events) {
    if (!isRecord(event.data)) continue
    const data = event.data
    if (event.type === 'job/registered' && typeof data['jobId'] === 'string') jobs.set(data['jobId'], true)
    if (event.type === 'job/settled' && typeof data['jobId'] === 'string') jobs.set(data['jobId'], false)
    if (data['turn'] !== turn) continue
    if (event.type === 'step/start' && typeof data['step'] === 'number') step = Math.max(step, data['step'])
    if (event.type === 'tool/call') {
      if (data['step'] === step) hasTools = true
      if (typeof data['name'] === 'string' && ASK_TOOLS.has(data['name'])) asked = true
    }
    if (event.type === 'assistant/message' && typeof data['step'] === 'number' && data['step'] >= step && isRecord(data['message'])) {
      const content = data['message']['content']
      if (Array.isArray(content)) text = content.map(block => isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string' ? block['text'] : '').join('\n')
    }
  }
  return { step, hasTools, asked, text, openJobs: [...jobs.values()].some(Boolean) }
}

function turnNotice(taskLine: string, question: boolean, conditions: readonly string[], deliveryGate: boolean): unknown {
  const contract = renderDoneWhenBlock(conditions).join('\n')
  const text = question
    ? '[Turn Completion Check] If this only asks for permission to do reversible in-scope work, do it now. Otherwise call ask_user_question for a genuine decision.'
    : deliveryGate
      ? `[Turn Delivery Gate] Before finalizing, verify every task-stated completion condition with tool evidence.\n${contract}\nIf any remains unmet, continue; if concretely blocked, state the blocking category using a standalone [DSH-BLOCK: <category>] line.`
      : `[Turn Completion Check] Unfinished todos: ${taskLine}.${contract.length > 0 ? `\n${contract}` : ''} Continue with them, or state the blocking category using a standalone [DSH-BLOCK: <category>] line.`
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: boundContextSummary('Turn completion check') },
  })
}

export const TURN_BLOCKER_GUIDANCE = 'When you stop for a concrete blocker, end with one standalone [DSH-BLOCK: credential|user-decision|destructive-confirm|safety|external-env|tool-failure] line naming it. Never use this line for finished work.'

export function installTurnSettlement(ctx: unknown, options: TurnSettlementOptions = {}): () => void {
  const states = new Map<string, SettlementState>()
  const agents = new Map<string, unknown>()
  let disposed = false
  const enabled = (read: (() => boolean) | undefined, fallback: boolean): boolean => {
    if (read === undefined) return fallback
    try { return read() } catch { return false }
  }
  const stateFor = (id: string): SettlementState => {
    let state = states.get(id)
    if (state === undefined) { state = createState(); states.set(id, state) }
    return state
  }
  const agentFor = (id: string): unknown => {
    const existing = agents.get(id)
    if (existing !== undefined) return existing
    try {
      const registry = isRecord(ctx) && typeof ctx['get'] === 'function' ? (ctx['get'] as (name: string) => unknown)('agents') : undefined
      if (isRecord(registry) && typeof registry['get'] === 'function') {
        const agent = (registry['get'] as (key: unknown) => unknown)(id)
        agents.set(id, agent)
        return agent
      }
    } catch { return undefined }
    return undefined
  }

  const onSessionEvent = (session: SessionLike, event: EventLike): void => {
    if (disposed || !isRecord(session) || typeof session.id !== 'string') return
    const id = session.id
    const state = stateFor(id)
    const data = isRecord(event.data) ? event.data : {}
    if (event.type === 'user/message') {
      const intake = classifyGoalIntake(data)
      absorbGoalMessages(state.goals, [data], typeof data['turn'] === 'number' ? data['turn'] : undefined)
      if (intake.kind === 'instruction' || intake.kind === 'reply' || intake.kind === 'continue') {
        state.goal = currentContractKey(state.goals)
        state.remindersForGoal = 0
        state.pendingReminderTurn = undefined
      }
      return
    }
    if (event.type === 'tool/call') {
      if (state.pendingReminderTurn !== undefined && data['turn'] !== state.pendingReminderTurn) {
        state.remindersWithTools += 1
        state.pendingReminderTurn = undefined
      }
      return
    }
    if (event.type !== 'turn/end' || !isRecord(data['reason']) || data['reason']['kind'] !== 'completed' || typeof data['turn'] !== 'number') return
    const turn = data['turn']
    if (state.turns.has(turn)) return
    state.turns.add(turn)
    const facts = finalFacts(eventsOf(session), turn)
    const taskLine = readSessionTaskLine(ctx, { session }) ?? ''
    const openTodos = hasOpenTasks(taskLine)
    const waiting = facts.openJobs || (() => { try { return options.pendingWork?.(id) === true } catch { return false } })()
    const category = classifyTurnSettlement({ waiting, openTodos, asked: facts.asked })
    if (category === 'open-todos') state.openTodoSettlements += 1
    const blocker = state.blocker
    state.blocker = undefined
    if (enabled(options.enabled, true)) {
      const record: TurnSettlementRecordData = {
        version: 1, turn, category, taskLine, asked: facts.asked,
        ...(blocker === undefined ? {} : { blocker }),
        openTodoSettlements: state.openTodoSettlements, reminders: state.reminders, remindersWithTools: state.remindersWithTools,
      }
      if (!appendSessionRecord(session, TURN_SETTLEMENT_RECORD, record)) options.logger?.warn(`turn-settlement: could not append session record for ${id}`)
      options.logger?.info?.(`turn-settlement: session ${id} turn ${turn} ${category}${blocker === undefined ? '' : ` blocker=${blocker}`}`)
    }

    const contractKey = currentContractKey(state.goals) || state.goal
    if (contractKey !== state.goal) { state.goal = contractKey; state.remindersForGoal = 0 }
    const conditions = currentDoneWhen(state.goals)
    const question = enabled(options.questionCheck, false) && isLowRiskQuestion(facts.text)
    const incomplete = enabled(options.completionCheck, false) && category === 'open-todos'
    const deliveryGate = enabled(options.completionCheck, false) && category === 'done' && conditions.length > 0
    if (state.remindersForGoal >= 3 || waiting || facts.asked || blocker !== undefined) return
    // 普通待办提醒仍尊重“本回合已用工具”；交付门禁必须继续核对显式契约。
    if (facts.hasTools && !deliveryGate) return
    if (!question && !incomplete && !deliveryGate) return
    const agent = agentFor(id)
    const route = readScopeRoute(agent)
    const openProfile = matchOpenModelProfile(route.model, route.provider)
    if (!isDeepSeekV41Flash(route.model, route.provider) && openProfile?.stateAnchor !== true) return
    if (!isRecord(agent) || typeof agent['steer'] !== 'function') return
    state.remindersForGoal += 1
    state.reminders += 1
    state.pendingReminderTurn = turn
    const steer = () => {
      if (disposed) return
      try { (agent['steer'] as (message: unknown) => void)(turnNotice(taskLine, question, conditions, deliveryGate)) } catch (error) {
        options.logger?.warn(`turn-settlement: steer failed for ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (typeof agent['whenIdle'] === 'function') Promise.resolve((agent['whenIdle'] as () => unknown)()).then(steer, steer)
    else queueMicrotask(steer)
  }

  const onStream = (request: { sessionId?: string; purpose?: string }, next: () => AsyncIterable<{ type: string; text?: string }>): AsyncIterable<{ type: string; text?: string }> => (async function* () {
    const id = request.sessionId
    const markerRoute = id === undefined ? {} : readScopeRoute(agentFor(id))
    if (id === undefined || request.purpose !== undefined || !enabled(options.markersEnabled, false)
      || !isDeepSeekV41Flash(markerRoute.model, markerRoute.provider)) {
      for await (const chunk of next()) yield chunk
      return
    }
    const state = stateFor(id)
    const processLine = (line: string): string | undefined => {
      const trimmed = line.trim()
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) { state.markerFenced = !state.markerFenced; return line }
      const match = /^\[DSH-BLOCK: ([a-z-]+)\]$/.exec(trimmed)
      if (!state.markerFenced && match !== null && BLOCKERS.has(match[1]!)) {
        state.blocker = match[1] as TurnBlocker
        return undefined
      }
      return line
    }
    for await (const chunk of next()) {
      if (chunk.type !== 'text-delta' || typeof chunk.text !== 'string' || chunk.text.length === 0) { yield chunk; continue }
      const parts = (state.markerBuffer + chunk.text).split(/(\r?\n)/)
      state.markerBuffer = parts.pop() ?? ''
      let text = ''
      for (let index = 0; index < parts.length; index += 2) {
        const processed = processLine(parts[index]!)
        if (processed !== undefined) text += processed + (parts[index + 1] ?? '')
      }
      if (text.length > 0) yield { ...chunk, text }
    }
    if (state.markerBuffer.length > 0) {
      const text = processLine(state.markerBuffer)
      state.markerBuffer = ''
      if (text !== undefined && text.length > 0) yield { type: 'text-delta', text }
    }
  })()

  const offSession = subscribe(ctx, 'session/event', onSessionEvent as never)
  const offStream = subscribe(ctx, 'llm/stream', onStream as never)
  const offDispose = subscribe(ctx, 'agent/disposed', ((payload: { agent?: unknown }) => {
    const route = readScopeRoute(payload?.agent)
    if (route.sessionId !== undefined) { states.delete(route.sessionId); agents.delete(route.sessionId) }
  }) as never)
  const offAssemble = subscribe(ctx, 'system-prompt/assemble', (async (assembly: { sections?: unknown[] }, context: { agent?: unknown; scope?: unknown }, next: () => Promise<{ sections?: unknown[] }>) => {
    const result = await next()
    if (!enabled(options.markersEnabled, false)) return result
    const route = readScopeRoute(context.agent ?? context.scope)
    if (!isDeepSeekV41Flash(route.model, route.provider)) return result
    const sections = Array.isArray(result.sections) ? [...result.sections] : []
    if (!sections.some(section => isRecord(section) && section['name'] === 'plugin:turn-blocker-guidance')) {
      sections.push({ name: 'plugin:turn-blocker-guidance', order: 20010, text: TURN_BLOCKER_GUIDANCE, interpolate: false })
    }
    return { ...result, sections }
  }) as never)

  return () => {
    if (disposed) return
    disposed = true
    for (const off of [offSession, offStream, offDispose, offAssemble]) {
      try { off?.() } catch { /* ignore unload errors */ }
    }
    states.clear()
    agents.clear()
  }
}
