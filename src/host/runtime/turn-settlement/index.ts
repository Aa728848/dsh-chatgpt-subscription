import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { appendSessionRecord } from '../session-records.ts'
import { hasPendingInbox } from '../no-answer-resume/index.ts'
import { accumulateUsage, assistantOutput, recoveryText, type DeliveryIssue, type ReportedUsage, type RecoveryKind } from './delivery.ts'
import { asRuntimeEventHost, subscribeRuntimeEvent } from '../event-host.ts'
import { readSessionTaskLine, renderDoneWhenBlock } from '../deepseek-v41-flash/state-anchor.ts'
import { readScopeRoute } from '../deepseek-v41-flash/match.ts'
import { absorbGoalMessages, classifyGoalIntake, createGoalLedger, currentContractKey, currentDoneWhen, type GoalIntake, type GoalLedger } from '../deepseek-v41-flash/goal-intake.ts'
import { PLUGIN_VERSION } from '../../../compat.ts'
import {
  businessAcceptanceStatus,
  observeAcceptanceConditions,
  type AcceptanceConditionObservation,
  type BusinessAcceptanceStatus,
  type TurnBlocker,
} from './acceptance-evidence.ts'

export { appendAcceptanceEvidence } from './acceptance-evidence.ts'
export type { AcceptanceEvidenceInput, AcceptanceEvidenceRef } from './acceptance-evidence.ts'

export const TURN_SETTLEMENT_RECORD = 'plugin:dsh-chatgpt-subscription/turn-settle'
export const TURN_WAIT_LINK_RECORD = 'plugin:dsh-chatgpt-subscription/turn-wait-link'
export const TURN_REMINDER_RECORD = 'plugin:dsh-chatgpt-subscription/turn-reminder'
const ASK_TOOLS = new Set(['ask_user_question', 'ask_user', 'request_user_input', 'enter_plan_mode', 'exit_plan_mode', 'leave_plan_mode'])
const BLOCKERS = new Set(['credential', 'user-decision', 'destructive-confirm', 'safety', 'external-env', 'tool-failure'])
const HANDOFF_STATUS = /(?:^|\n)\s*(?:status|状态)\s*[:：]\s*(?:hand_back|blocked|failed|dropped)\b|hand_back_reason/i
const HIGH_RISK = /重启|合并|删除|发布|推送|提交|凭据|权限|授权|安全|人机|验证|restart|merge|delete|publish|push|credential|permission|authorize|safety|destructive|production|confirm|approval/i
const LOW_RISK_QUESTION_MAX_CHARS = 500
const TRAILING_QUESTION_WINDOW_CHARS = 400
const TRAILING_QUESTION_AFTER_MAX_CHARS = 100
const TRAILING_ZH_QUESTION = /(?:要我|需要我|是否要我|是否需要我|我可以|你希望我|你想让我|请问(?:要|是否|按哪种|如何)|按哪种方式|接下来(?:要|是否|怎么)|是否继续)[^？?\n]{0,120}(?:[？?]|吗$)/g
const TRAILING_EN_QUESTION = /\b(?:shall I|should I|would you like me to|do you want me to|how would you like (?:me )?to|which option (?:would you|do you) prefer)\b[^?\n]{0,120}\?/gi

export type TrailingQuestionKind = 'low-risk' | 'high-risk'

export type TurnSettlementCategory = 'waiting' | 'open-todos' | 'asked' | 'done' | 'output-limit'
export type { TurnBlocker }

export type WaitReference =
  | { readonly kind: 'job'; readonly jobId: string }
  | { readonly kind: 'subagent'; readonly runId: string; readonly childSessionId: string }
  | { readonly kind: 'pending-work' }

export interface TurnRequestDiagnostics {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly finishReason?: string
  readonly reportedUsage?: ReportedUsage
  readonly deliveryIssue?: DeliveryIssue
  readonly pluginVersion: string
}

export interface TurnWaitLinkRecordData {
  readonly version: 1
  readonly waitTurn: number
  readonly resumeTurn: number
  readonly sourceKind: 'tool-jobs' | 'subagent-settled' | 'user' | 'session-auto-resume'
  readonly messageId?: string
  readonly status: 'resumed' | 'ambiguous' | 'resume-candidate' | 'duplicate-candidate' | 'user-resumed' | 'host-restarted'
  readonly references: readonly WaitReference[]
}

export interface TurnReminderRecordData {
  readonly version: 1
  readonly turn: number
  readonly sender: 'turn-settlement'
  readonly kind: 'open-todos' | 'delivery-gate' | 'question' | RecoveryKind
  readonly status: 'steered' | 'failed'
  readonly noticeMessageId: string
}

export interface TurnSettlementRecordData {
  readonly version: 2
  readonly turn: number
  readonly category: TurnSettlementCategory
  readonly taskLine: string
  readonly asked: boolean
  readonly blocker?: TurnBlocker
  readonly openTodoSettlements: number
  readonly reminders: number
  readonly remindersWithTools: number
  readonly acceptanceStatus: BusinessAcceptanceStatus
  readonly acceptanceItems: readonly AcceptanceConditionObservation[]
  readonly waitingOn: readonly WaitReference[]
  readonly diagnostics: TurnRequestDiagnostics
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:dsh-chatgpt-subscription/turn-settle': TurnSettlementRecordData
    'plugin:dsh-chatgpt-subscription/turn-wait-link': TurnWaitLinkRecordData
    'plugin:dsh-chatgpt-subscription/turn-reminder': TurnReminderRecordData
  }
}

export interface TurnSettlementOptions {
  readonly enabled?: () => boolean
  readonly completionCheck?: () => boolean
  readonly observeAuxiliary?: (request: unknown) => void
  readonly questionCheck?: () => boolean
  readonly markersEnabled?: () => boolean
  readonly allowSteering?: (session: unknown) => boolean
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
  currentTurn: number
  recovery: 'unarmed' | 'available' | 'spent'
  revision: number
  readonly reminderKeys: Set<string>
  readonly deliveryGateKeys: Set<string>
  readonly activeSubagents: Map<string, { runId: string; childSessionId: string }>
  readonly settledJobs: Set<string>
  readonly waits: WaitState[]
  readonly processedWakeMessages: Set<string>
}

interface WaitState {
  readonly turn: number
  readonly references: readonly WaitReference[]
  resolved: boolean
}

function waitReferenceKey(references: readonly WaitReference[]): string {
  return references.map(ref => ref.kind === 'job'
    ? `job:${ref.jobId}`
    : ref.kind === 'subagent' ? `subagent:${ref.runId}` : 'pending-work').sort().join('\n')
}

interface EventLike { readonly type?: unknown; readonly data?: unknown }
interface SessionLike {
  readonly id?: unknown
  readonly header?: unknown
  readonly events?: readonly EventLike[]
  snapshotEvents?(): readonly EventLike[]
}

function isSubagentSession(session: SessionLike): boolean {
  const header = isRecord(session.header) ? session.header : undefined
  if (header?.['origin'] === 'subagent') return true
  const depth = header?.['delegationDepth']
  return typeof depth === 'number' && depth > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function createState(): SettlementState {
  return { goals: createGoalLedger(), turns: new Set(), goal: '', remindersForGoal: 0, reminders: 0, remindersWithTools: 0, openTodoSettlements: 0, currentTurn: 0, revision: 0, recovery: 'unarmed', reminderKeys: new Set(), deliveryGateKeys: new Set(), activeSubagents: new Map(), settledJobs: new Set(), waits: [], processedWakeMessages: new Set() }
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

function endsInCodeFence(text: string): boolean {
  if (!text.includes('```') && !text.includes('~~~')) return false
  let inFence = false
  let lastLineWasFence = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    if (line.startsWith('```') || line.startsWith('~~~')) {
      inFence = !inFence
      lastLineWasFence = true
    } else {
      lastLineWasFence = false
    }
  }
  return inFence || lastLineWasFence
}

function hasTrailingQuestion(paragraph: string): boolean {
  for (const pattern of [TRAILING_ZH_QUESTION, TRAILING_EN_QUESTION]) {
    pattern.lastIndex = 0
    let lastEnd = -1
    for (let match = pattern.exec(paragraph); match !== null; match = pattern.exec(paragraph)) {
      lastEnd = match.index + match[0].length
    }
    if (lastEnd === -1) continue
    const after = paragraph.slice(lastEnd).trim()
    if (!after.includes('\n') && after.length <= TRAILING_QUESTION_AFTER_MAX_CHARS) return true
  }
  return false
}

/**
 * 识别末尾段落中的反问并按全篇风险分流：含高风险词或超过 500 字的长汇报归 `high-risk`，
 * 只提醒改用 `ask_user_question`，绝不催促直接执行破坏性操作。
 */
export function classifyTrailingQuestion(text: string): TrailingQuestionKind | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0 || endsInCodeFence(trimmed)) return undefined
  const tail = trimmed.length > TRAILING_QUESTION_WINDOW_CHARS
    ? trimmed.slice(trimmed.length - TRAILING_QUESTION_WINDOW_CHARS)
    : trimmed
  const parts = tail.split(/\r?\n\s*\r?\n/)
  const lastParagraph = (parts[parts.length - 1] ?? '').trim()
  if (lastParagraph.length === 0 || !hasTrailingQuestion(lastParagraph)) return undefined
  if (trimmed.length > LOW_RISK_QUESTION_MAX_CHARS || HIGH_RISK.test(trimmed)) return 'high-risk'
  return 'low-risk'
}

export function isLowRiskQuestion(text: string): boolean {
  return classifyTrailingQuestion(text) === 'low-risk'
}

const subscribe = (host: unknown, event: string, listener: (...args: never[]) => unknown) =>
  subscribeRuntimeEvent(asRuntimeEventHost(host), event, listener)

function finalFacts(events: readonly EventLike[], turn: number, capped: boolean) {
  let step = 0
  let hasTools = false
  let asked = false
  let toolError = false
  let last: Record<string, unknown> | undefined
  let usage: ReportedUsage | undefined
  const jobs = new Map<string, boolean>()
  for (const event of events) {
    if (!isRecord(event.data)) continue
    const data = event.data
    if (event.type === 'job/registered' && typeof data['jobId'] === 'string') jobs.set(data['jobId'], true)
    if (event.type === 'job/settled' && typeof data['jobId'] === 'string') jobs.set(data['jobId'], false)
    if (data['turn'] !== turn) continue
    if (event.type === 'step/start' && typeof data['step'] === 'number' && data['step'] > step) {
      step = data['step']
      last = undefined
    }
    if (event.type === 'tool/call') {
      if (data['step'] === step) hasTools = true
      if (typeof data['name'] === 'string' && ASK_TOOLS.has(data['name'])) asked = true
    }
    if (event.type === 'tool/result' && isRecord(data['message']) && data['message']['isError'] === true) toolError = true
    if (event.type === 'assistant/message') {
      usage = accumulateUsage(usage, data['usage'])
      if (typeof data['step'] === 'number' && data['step'] >= step) {
        step = data['step']
        last = data
      }
    }
  }
  const { text, finishReason, issue } = assistantOutput(last, capped)
  return { hasTools, asked, toolError, text, finishReason, issue, usage, openJobIds: [...jobs].filter(([, open]) => open).map(([jobId]) => jobId) }
}

function requestDiagnostics(events: readonly EventLike[], turn: number, facts: ReturnType<typeof finalFacts>): TurnRequestDiagnostics {
  let provider: string | undefined
  let model: string | undefined
  let reasoningEffort: string | undefined
  const { finishReason } = facts
  for (const event of events) {
    if (!isRecord(event.data)) continue
    const data = event.data
    if (event.type === 'model/selection') {
      provider = typeof data['provider'] === 'string' ? data['provider'] : undefined
      model = typeof data['model'] === 'string' ? data['model'] : undefined
      reasoningEffort = typeof data['reasoningEffort'] === 'string' ? data['reasoningEffort'] : undefined
    }
    if (event.type === 'request/context') {
      provider ??= typeof data['provider'] === 'string' ? data['provider'] : undefined
      model ??= typeof data['model'] === 'string' ? data['model'] : undefined
    }
    if (event.type === 'turn/end' && data['turn'] === turn) break
  }
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(facts.usage && Object.keys(facts.usage).length ? { reportedUsage: facts.usage } : {}),
    ...(facts.issue === undefined ? {} : { deliveryIssue: facts.issue }),
    pluginVersion: PLUGIN_VERSION,
  }
}

function turnNotice(taskLine: string, questionKind: TrailingQuestionKind | undefined, conditions: readonly string[], deliveryGate: boolean, markersEnabled: boolean, recovery?: RecoveryKind): unknown {
  if (recovery) return createUserMessage({
    content: [{ type: 'text', text: recoveryText(recovery) }],
    source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: boundContextSummary('Delivery check') },
  })
  const contract = renderDoneWhenBlock(conditions).join('\n')
  const blockerHint = markersEnabled
    ? 'state the blocking category using a standalone [DSH-BLOCK: <category>] line.'
    : 'explain the concrete blocker in your final message.'
  const text = questionKind === 'low-risk'
    ? '[Turn Completion Check] If this only asks for permission to do reversible in-scope work, do it now. Otherwise call ask_user_question for a genuine decision.'
    : questionKind === 'high-risk'
      ? '[Turn Completion Check] Your final message asks the user a question in plain text. Do NOT bypass authorization or perform destructive/high-risk actions on your own; call ask_user_question for any genuine decision or approval. Complete any independent, non-destructive in-scope steps first if appropriate.'
      : deliveryGate
        ? `[Turn Delivery Gate] Before finalizing, verify every task-stated completion condition with tool evidence.\n${contract}\nIf an equivalent check already passed, do not rerun it; if any remains unmet, continue; if concretely blocked, ${blockerHint}`
        : `[Turn Completion Check] Unfinished todos: ${taskLine}.${contract.length > 0 ? `\n${contract}` : ''} Continue with them, or ${blockerHint}`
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

  // `dsh-session-store` sets `entry.appending = true` while notifying `session/event`
  // observers and rejects reentrant appends until `commit()` returns.
  const scheduleRecord = (
    session: SessionLike,
    type: typeof TURN_SETTLEMENT_RECORD | typeof TURN_WAIT_LINK_RECORD,
    record: TurnSettlementRecordData | TurnWaitLinkRecordData,
    warnMessage: string,
  ): void => {
    queueMicrotask(() => {
      if (disposed) return
      if (!appendSessionRecord(session, type, record)) options.logger?.warn(warnMessage)
    })
  }

  const appendWaitLink = (session: SessionLike, record: TurnWaitLinkRecordData): void => {
    if (!enabled(options.enabled, true)) return
    scheduleRecord(session, TURN_WAIT_LINK_RECORD, record, 'turn-settlement: could not append wait link')
  }

  const observeWake = (session: SessionLike, state: SettlementState, data: Record<string, unknown>, intakeKind: GoalIntake['kind']): void => {
    if (state.waits.length === 0) return
    const messageId = typeof data['id'] === 'string' ? data['id'] : undefined
    if (messageId !== undefined) {
      if (state.processedWakeMessages.has(messageId)) return
      state.processedWakeMessages.add(messageId)
    }
    const resumeTurn = typeof data['turn'] === 'number' ? data['turn'] : state.currentTurn
    const source = isRecord(data['source']) ? data['source'] : undefined
    const sourceKind = source?.['kind']
    const ordered = [...state.waits].reverse()
    let wait: WaitState | undefined
    let references: readonly WaitReference[] = []
    let linkSource: TurnWaitLinkRecordData['sourceKind'] | undefined
    let status: TurnWaitLinkRecordData['status'] | undefined
    if (sourceKind === 'tool-jobs') {
      linkSource = 'tool-jobs'
      wait = ordered.find(candidate => !candidate.resolved && candidate.references.some(ref =>
        ref.kind === 'pending-work' || (ref.kind === 'job' && state.settledJobs.has(ref.jobId))))
        ?? ordered.find(candidate => candidate.resolved && candidate.references.some(ref => ref.kind === 'job' && state.settledJobs.has(ref.jobId)))
      if (wait !== undefined) {
        references = wait.references.filter(ref => ref.kind === 'job' && state.settledJobs.has(ref.jobId))
        if (wait.resolved) status = 'duplicate-candidate'
        else if (references.length === 1) status = 'resumed'
        else if (references.length > 1) status = 'ambiguous'
        else {
          status = 'resume-candidate'
          references = wait.references.filter(ref => ref.kind === 'pending-work')
        }
      }
    } else if (sourceKind === 'subagent-settled' && typeof source?.['senderSessionId'] === 'string') {
      linkSource = 'subagent-settled'
      const childSessionId = source['senderSessionId']
      wait = ordered.find(candidate => !candidate.resolved && candidate.references.some(ref => ref.kind === 'subagent' && ref.childSessionId === childSessionId))
        ?? ordered.find(candidate => candidate.resolved && candidate.references.some(ref => ref.kind === 'subagent' && ref.childSessionId === childSessionId))
      if (wait !== undefined) {
        references = wait.references.filter(ref => ref.kind === 'subagent' && ref.childSessionId === childSessionId)
        status = wait.resolved ? 'duplicate-candidate' : 'resumed'
        for (const ref of references) if (ref.kind === 'subagent') state.activeSubagents.delete(ref.runId)
      }
    } else if (sourceKind === 'session-auto-resume') {
      // Host 重启会中断内存态后台作业与子代理，解除全部未决等待并落盘审计记录。
      state.activeSubagents.clear()
      for (const pendingWait of state.waits) {
        if (pendingWait.resolved) continue
        appendWaitLink(session, {
          version: 1,
          waitTurn: pendingWait.turn,
          resumeTurn,
          sourceKind: 'session-auto-resume',
          status: 'host-restarted',
          references: pendingWait.references,
          ...(messageId === undefined ? {} : { messageId }),
        })
        pendingWait.resolved = true
      }
      return
    } else if (intakeKind === 'instruction' || intakeKind === 'continue' || intakeKind === 'reply') {
      linkSource = 'user'
      wait = ordered.find(candidate => !candidate.resolved)
      if (wait !== undefined) {
        references = wait.references
        status = 'user-resumed'
      }
    }
    if (wait === undefined || linkSource === undefined || status === undefined) return
    appendWaitLink(session, {
      version: 1, waitTurn: wait.turn, resumeTurn, sourceKind: linkSource, status, references,
      ...(messageId === undefined ? {} : { messageId }),
    })
    if (status !== 'duplicate-candidate') wait.resolved = true
  }

  const onSessionEvent = (session: SessionLike, event: EventLike): void => {
    if (disposed || !isRecord(session) || typeof session.id !== 'string') return
    const id = session.id
    const state = stateFor(id)
    const data = isRecord(event.data) ? event.data : {}
    if (event.type === 'turn/start' && typeof data['turn'] === 'number') {
      state.revision += 1
      state.currentTurn = data['turn']
      return
    }
    if (event.type === 'job/registered') state.revision += 1
    if (event.type === 'job/settled' && typeof data['jobId'] === 'string') {
      state.settledJobs.add(data['jobId'])
      return
    }
    if (event.type === 'user/message') {
      state.revision += 1
      const intake = classifyGoalIntake(data)
      absorbGoalMessages(state.goals, [data], typeof data['turn'] === 'number' ? data['turn'] : undefined)
      observeWake(session, state, data, intake.kind)
      if (intake.kind === 'instruction' || intake.kind === 'reply' || intake.kind === 'continue') {
        state.recovery = 'available'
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
    if (event.type !== 'turn/end' || !isRecord(data['reason']) || typeof data['turn'] !== 'number') return
    const turn = data['turn']
    if (state.turns.has(turn)) return
    state.turns.add(turn)
    const capped = data['reason']['kind'] === 'max-tokens'
    if (!capped && data['reason']['kind'] !== 'completed') {
      state.revision += 1
      state.blocker = undefined
      state.recovery = 'unarmed'
      return
    }
    const events = eventsOf(session)
    const facts = finalFacts(events, turn, capped)
    const diagnostics = requestDiagnostics(events, turn, facts)
    if (!facts.text.trim() && !facts.hasTools && diagnostics.provider === 'antigravity-acp') return
    const handedBack = HANDOFF_STATUS.test(facts.text)
    const delegatedSession = isSubagentSession(session)
    const acceptanceItems = observeAcceptanceConditions(state.goals, events)
    const acceptanceStatus = businessAcceptanceStatus(acceptanceItems)
    const taskLine = readSessionTaskLine(ctx, { session }) ?? ''
    const openTodos = hasOpenTasks(taskLine)
    const pendingWork = (() => { try { return options.pendingWork?.(id) === true } catch { return false } })()
    const waitingOn: WaitReference[] = [
      ...facts.openJobIds.map(jobId => ({ kind: 'job' as const, jobId })),
      ...[...state.activeSubagents.values()].map(ref => ({ kind: 'subagent' as const, ...ref })),
      ...pendingWork ? [{ kind: 'pending-work' as const }] : [],
    ]
    const waiting = waitingOn.length > 0
    if (waiting) {
      const key = waitReferenceKey(waitingOn)
      if (!state.waits.some(wait => !wait.resolved && waitReferenceKey(wait.references) === key)) {
        state.waits.push({ turn, references: waitingOn, resolved: false })
        if (state.waits.length > 20) state.waits.splice(0, state.waits.length - 20)
      }
    }
    const category = capped ? 'output-limit' : classifyTurnSettlement({ waiting, openTodos, asked: facts.asked })
    if (category === 'open-todos') state.openTodoSettlements += 1
    const blocker = state.blocker
    state.blocker = undefined
    if (enabled(options.enabled, true)) {
      const record: TurnSettlementRecordData = {
        version: 2, turn, category, taskLine, asked: facts.asked,
        ...(blocker === undefined ? {} : { blocker }),
        openTodoSettlements: state.openTodoSettlements, reminders: state.reminders, remindersWithTools: state.remindersWithTools,
        acceptanceStatus, acceptanceItems, waitingOn, diagnostics,
      }
      scheduleRecord(session, TURN_SETTLEMENT_RECORD, record, `turn-settlement: could not append session record for ${id}`)
      options.logger?.info?.(`turn-settlement: session ${id} turn ${turn} ${category}${blocker === undefined ? '' : ` blocker=${blocker}`}`)
    }

    const contractKey = currentContractKey(state.goals) || state.goal
    if (contractKey !== state.goal) { state.goal = contractKey; state.remindersForGoal = 0 }
    // 子代理的一轮结束就是向主代理交付；hand_back/blocked 等报告本身就是退出信号。
    if (delegatedSession || handedBack) return
    if (options.allowSteering !== undefined) {
      try {
        if (!options.allowSteering(session)) return
      } catch {
        // Guard failure stays conservative and skips proactive steering.
        return
      }
    }
    const checking = enabled(options.completionCheck, false)
    const recovery = facts.issue === 'partial-limit' ? undefined : facts.issue
    // A sticky cap may belong to an earlier step. Never auto-continue partial text or tool calls.
    if (capped && !recovery) return
    if (state.remindersForGoal >= 3 || waiting || facts.asked || blocker !== undefined || acceptanceItems.some(item => item.status === 'blocked')) return
    if (state.recovery === 'spent') return
    if (recovery && (!checking || state.recovery !== 'available' || facts.toolError || facts.hasTools)) return
    const conditions = currentDoneWhen(state.goals)
    const questionKind = !recovery && enabled(options.questionCheck, false) ? classifyTrailingQuestion(facts.text) : undefined
    const question = questionKind !== undefined
    const incomplete = checking && category === 'open-todos'
    const deliveryGate = !recovery && checking && category === 'done' && conditions.length > 0 && acceptanceStatus !== 'verified'
    // 普通待办提醒尊重“本回合已用工具”；交付门禁必须继续核对显式契约。
    if (facts.hasTools && !deliveryGate) return
    if (!recovery && !question && !incomplete && !deliveryGate) return
    const agent = agentFor(id)
    if (!isRecord(agent) || typeof agent['steer'] !== 'function') return
    if (deliveryGate) {
      if (state.deliveryGateKeys.has(contractKey)) return
      state.deliveryGateKeys.add(contractKey)
    }
    const reminderKey = `${turn}:${contractKey}`
    if (state.reminderKeys.has(reminderKey)) return
    state.reminderKeys.add(reminderKey)
    state.remindersForGoal += 1
    if (recovery) state.recovery = 'spent'
    const notice = turnNotice(taskLine, questionKind, conditions, deliveryGate, enabled(options.markersEnabled, false), recovery)
    const noticeMessageId = isRecord(notice) && typeof notice['id'] === 'string' ? notice['id'] : ''
    const kind: TurnReminderRecordData['kind'] = recovery ?? (question ? 'question' : deliveryGate ? 'delivery-gate' : 'open-todos')
    const recordReminder = (status: TurnReminderRecordData['status']): void => {
      if (disposed || states.get(id) !== state || !enabled(options.enabled, true)) return
      appendSessionRecord(session, TURN_REMINDER_RECORD, { version: 1, turn, sender: 'turn-settlement', kind, status, noticeMessageId } satisfies TurnReminderRecordData)
    }
    const revision = state.revision
    const origin = readScopeRoute(agent)
    const steer = () => {
      if (disposed || states.get(id) !== state || state.revision !== revision) return
      try {
        const current = readScopeRoute(agent)
        if (origin.provider !== current.provider || origin.model !== current.model || hasPendingInbox(agent)) return
        if (options.allowSteering && !options.allowSteering(session)) return
        if (!enabled(question ? options.questionCheck : options.completionCheck, false)) return
        if (state.activeSubagents.size || options.pendingWork?.(id)) return
        (agent['steer'] as (message: unknown) => void)(notice)
        state.reminders += 1
        state.pendingReminderTurn = turn
        recordReminder('steered')
      } catch (error) {
        if (deliveryGate) state.deliveryGateKeys.delete(contractKey)
        recordReminder('failed')
        options.logger?.warn(`turn-settlement: steer failed for ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      if (typeof agent['whenIdle'] === 'function') Promise.resolve((agent['whenIdle'] as () => unknown)()).then(steer, () => recordReminder('failed'))
      else queueMicrotask(steer)
    } catch { queueMicrotask(() => recordReminder('failed')) }
  }

  const onStream = (request: { sessionId?: string; purpose?: string }, next: () => AsyncIterable<{ type: string; text?: string; index?: number; block?: unknown }>): AsyncIterable<{ type: string; text?: string; index?: number; block?: unknown }> => (async function* () {
    if (request.purpose !== undefined && enabled(options.enabled, true)) {
      try { options.observeAuxiliary?.(request) } catch { /* Diagnostics must not prevent the request. */ }
    }
    const id = request.sessionId
    if (id === undefined || request.purpose !== undefined || !enabled(options.markersEnabled, false)) {
      for await (const chunk of next()) yield chunk
      return
    }
    const state = stateFor(id)
    let markerBuffer = ''
    let markerFenced = false
    const markerOnLine = (line: string): TurnBlocker | undefined => {
      const match = /^\[DSH-BLOCK: ([a-z-]+)\]$/.exec(line.trim())
      return match !== null && BLOCKERS.has(match[1]!) ? match[1] as TurnBlocker : undefined
    }
    const processLine = (line: string): string | undefined => {
      const trimmed = line.trim()
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) { markerFenced = !markerFenced; return line }
      const blocker = markerOnLine(line)
      if (!markerFenced && blocker !== undefined) {
        state.blocker = blocker
        return undefined
      }
      return line
    }
    const filterBlockText = (text: string): string => {
      // `block-end` carries the authoritative block text, so filter the complete block, not deltas.
      const parts = text.split(/(\r?\n)/)
      let fenced = false
      let output = ''
      for (let index = 0; index < parts.length; index += 2) {
        const line = parts[index]!
        const trimmed = line.trim()
        const newline = parts[index + 1] ?? ''
        if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) { fenced = !fenced; output += line + newline; continue }
        const blocker = markerOnLine(line)
        if (!fenced && blocker !== undefined) { state.blocker = blocker; continue }
        output += line + newline
      }
      return output
    }
    let textIndex = 0
    const flushPending = (): { type: 'text-delta'; index: number; text: string } | undefined => {
      if (markerBuffer.length === 0) return undefined
      const text = processLine(markerBuffer)
      markerBuffer = ''
      return text !== undefined && text.length > 0 ? { type: 'text-delta', index: textIndex, text } : undefined
    }
    for await (const chunk of next()) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        const nextIndex = typeof chunk.index === 'number' ? chunk.index : textIndex
        // Consecutive text blocks can arrive without block-end: flush the old partial line with
        // the old index before switching.
        if (nextIndex !== textIndex && markerBuffer.length > 0) {
          const pending = flushPending()
          if (pending !== undefined) yield pending
        }
        textIndex = nextIndex
        const parts = (markerBuffer + chunk.text).split(/(\r?\n)/)
        markerBuffer = parts.pop() ?? ''
        let text = ''
        for (let index = 0; index < parts.length; index += 2) {
          const processed = processLine(parts[index]!)
          if (processed !== undefined) text += processed + (parts[index + 1] ?? '')
        }
        if (text.length > 0) yield { ...chunk, text }
        continue
      }
      // Flush before block-end / usage / finish so no delta is emitted after the terminal chunk
      // and the buffered line keeps its original index.
      const pending = flushPending()
      if (pending !== undefined) yield pending
      if (chunk.type === 'block-end' && isRecord(chunk.block) && chunk.block['type'] === 'text' && typeof chunk.block['text'] === 'string') {
        yield { ...chunk, block: { ...chunk.block, text: filterBlockText(chunk.block['text']) } }
        continue
      }
      yield chunk
    }
    const pending = flushPending()
    if (pending !== undefined) yield pending
  })()

  const onSubagentStart = (info: unknown): void => {
    if (!isRecord(info) || typeof info['parentSessionId'] !== 'string' || typeof info['runId'] !== 'string' || typeof info['id'] !== 'string') return
    stateFor(info['parentSessionId']).activeSubagents.set(info['runId'], { runId: info['runId'], childSessionId: info['id'] })
  }
  const onSubagentEnd = (info: unknown): void => {
    if (!isRecord(info) || typeof info['parentSessionId'] !== 'string' || typeof info['runId'] !== 'string') return
    states.get(info['parentSessionId'])?.activeSubagents.delete(info['runId'])
  }
  const offSubagentStart = subscribe(ctx, 'subagent/start', onSubagentStart as never)
  const offSubagentEnd = subscribe(ctx, 'subagent/end', onSubagentEnd as never)
  const offSession = subscribe(ctx, 'session/event', onSessionEvent as never)
  const offStream = subscribe(ctx, 'llm/stream', onStream as never)
  const offDispose = subscribe(ctx, 'agent/disposed', ((payload: { agent?: unknown }) => {
    const route = readScopeRoute(payload?.agent)
    if (route.sessionId !== undefined) { states.delete(route.sessionId); agents.delete(route.sessionId) }
  }) as never)
  const offAssemble = subscribe(ctx, 'system-prompt/assemble', (async (assembly: { sections?: unknown[] }, _context: { agent?: unknown; scope?: unknown }, next: () => Promise<{ sections?: unknown[] }>) => {
    const result = await next()
    if (!enabled(options.markersEnabled, false)) return result
    const sections = Array.isArray(result.sections) ? [...result.sections] : []
    if (!sections.some(section => isRecord(section) && section['name'] === 'plugin:turn-blocker-guidance')) {
      sections.push({ name: 'plugin:turn-blocker-guidance', order: 20010, text: TURN_BLOCKER_GUIDANCE, interpolate: false })
    }
    return { ...result, sections }
  }) as never)

  return () => {
    if (disposed) return
    disposed = true
    for (const off of [offSession, offStream, offDispose, offAssemble, offSubagentStart, offSubagentEnd]) {
      try { off?.() } catch {  }
    }
    states.clear()
    agents.clear()
  }
}
