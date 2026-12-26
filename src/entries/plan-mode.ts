/**
 * Plan Mode service, forked in the dispatch preset so entering or leaving Plan Mode never
 * rebuilds the provider's content-prefix cache. Guidance travels as a trailing message.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../host/common/tool-environment-compat.ts'
import { z as zod } from 'zod'
import { hasRunningChildSubagent, isDelegatedCaller } from '../host/runtime/guards/dispatch-execution-guard.ts'

export const name = 'dsh-chatgpt-subscription-plan-mode'

/** Approval exit tool name; part of the frozen contract. */
export const EXIT_PLAN_MODE = 'exit_plan_mode'

/** Official guidance section name; this fork deliberately does not register it. */
export const PLAN_POLICY_SECTION = 'plan:policy'

export const PLAN_STATUS_SECTION = 'plan:status'

/** Plan projection key shared across presets; it cannot be renamed. */
export const PLAN_PROJECTION_KEY = 'plan'

/** Session event type for the plan switch, kept compatible with the official projection. */
export const PLAN_MODE_EVENT = 'plan/mode'

/** Current projection state version. */
export const PLAN_STATE_VERSION = 5

export const LEGACY_PLAN_STATE_VERSION = 3

export const REVIEW_ID = 'plan-review'

export const APPROVE_LABEL = 'Approve'

export const KEEP_PLANNING_LABEL = 'Keep planning'

/** Tail-notice message source kind owned by this package. */
export const PLAN_NOTICE_SOURCE_KIND = 'plan-mode-notice'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'plan-mode-notice': { kind: 'plan-mode-notice' } & { form?: 'notice', summary?: string }
  }
}

/**
 * Routable Plan Mode error codes shared with the official service: inactive session,
 * interrupted review, revision requested, and state-version conflicts.
 */
export type PlanModeErrorCode =
  | 'PLAN_NOT_ACTIVE'
  | 'PLAN_REVIEW_INTERRUPTED'
  | 'PLAN_REVISION_REQUESTED'
  | 'PLAN_STATE_UNAVAILABLE'

export class PlanModeError extends HarnessError {
  readonly code: PlanModeErrorCode

  constructor(message: string, code: PlanModeErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
    this.name = 'PlanModeError'
  }
}

class PlanToolArgsError extends HarnessError {
  readonly violations: string[]

  constructor(message: string, violations: string[]) {
    super(message, 'INVALID_ARGS')
    this.violations = violations
    this.name = 'ToolArgsError'
  }
}

class PlanToolContextUnavailableError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'TOOL_CONTEXT_UNAVAILABLE', options)
    this.name = 'ToolContextUnavailableError'
  }
}

export interface PlanModeConfig {
  /** Guidance delivered through a trailing message, never through a system section. */
  section: string
}

/** Validate deployment config at mount time; missing, blank or unknown fields fail loudly. */
export function resolveConfig(config: PlanModeConfig): PlanModeConfig {
  const section = (config as Partial<PlanModeConfig> | undefined)?.section
  if (typeof section !== 'string') {
    throw new Error('PlanModeConfig needs a string `section`')
  }
  if (section.trim() === '') {
    throw new Error('PlanModeConfig needs a non-empty `section`')
  }
  const unknown = Object.keys(config ?? {}).filter(key => key !== 'section')
  if (unknown.length > 0) {
    throw new Error('PlanModeConfig has unknown key(s) ' + unknown.join(', ') + ' — config is { section }')
  }
  return { section }
}


export interface PlanUnitState {
  active: boolean
  wanted: boolean | null
  running: { commandId: string; wanted: boolean } | null
  activeAtLastHeader: boolean | null
  entered: boolean
}

export interface PlanProjectionView {
  active: boolean
  pending: boolean
}

export interface PlanEventLike {
  readonly type: string
  readonly data?: unknown
}

export interface PlanProjectionDefinition {
  key: string
  stateVersion: number
  stateSchema: { parse(value: unknown): PlanUnitState }
  init(): PlanUnitState
  apply(state: PlanUnitState, event: PlanEventLike): PlanUnitState
  wire: {
    viewSchema: { parse(value: unknown): PlanProjectionView }
    view(state: PlanUnitState): PlanProjectionView
  }
}

/** Projection schema accepts every supported generation: generation-dependent fields are optional and default to null. */
const planUnitStateSchema = zod.object({
  active: zod.boolean(),
  wanted: zod.boolean().nullable(),
  running: zod.object({
    commandId: zod.string(),
    wanted: zod.boolean(),
  }).nullable(),
  activeAtLastHeader: zod.boolean().nullable().optional().default(null),
  entered: zod.boolean().default(false),
})

const planProjectionViewSchema = zod.object({
  active: zod.boolean(),
  pending: zod.boolean(),
})

/**
 * Build the plan projection. Folding must stay equivalent to the official one, because the
 * host may have registered the same key under another state version.
 */
export function createPlanProjectionDefinition(stateVersion: number = PLAN_STATE_VERSION): PlanProjectionDefinition {
  return {
    key: PLAN_PROJECTION_KEY,
    stateVersion,
    stateSchema: planUnitStateSchema,
    init: () => ({ active: false, wanted: null, running: null, activeAtLastHeader: null, entered: false }),
    apply: (state, event) => {
      const data = (event.data ?? {}) as Record<string, unknown>
      if (event.type === 'command/run' && data.name === 'plan') {
        if (data.args === undefined) return state
        const wanted = typeof data.args === 'string' ? data.args.trim() !== 'off' : false
        return { ...state, running: { commandId: String(data.commandId ?? ''), wanted } }
      }
      if (event.type === 'command/done' && state.running !== null && data.commandId === state.running.commandId) {
        const wanted = data.kind === 'success' && state.running.wanted !== state.active
          ? state.running.wanted
          : null
        return { ...state, wanted, running: null }
      }
      if (event.type === PLAN_MODE_EVENT) {
        const active = data.active === true
        return { ...state, active, wanted: null, entered: state.entered || active }
      }
      if (event.type === 'request/header') {
        return { ...state, activeAtLastHeader: state.active }
      }
      return state
    },
    wire: {
      viewSchema: planProjectionViewSchema,
      view: (state) => {
        const wanted = state.running?.wanted ?? state.wanted
        return { active: state.active, pending: wanted !== null && wanted !== state.active }
      },
    },
  }
}

export const planProjectionDefinition: PlanProjectionDefinition = createPlanProjectionDefinition()


interface PlanProjectionHandleLike {
  stateOf(session: unknown): unknown
}

interface SessionProjectionsLike {
  register(definition: unknown): unknown
  stateOf?(session: unknown, key: string): unknown
}

interface ToolsRegistryLike {
  register(definition: ToolDefinition): unknown
}

interface AgentsLike {
  turnBoundaryOf?(session: unknown): { openTurnStartSeq?: unknown } | undefined
}

interface SessionLike {
  append?(type: string, data: unknown): unknown
}

interface UserQuestionsLike {
  ask(request: unknown): Promise<{ answers?: readonly UserQuestionAnswerLike[] }>
}

interface UserQuestionAnswerLike {
  id: string
  selected: readonly string[]
  custom?: string
}

interface CommandsRegistryLike {
  register(definition: unknown): unknown
}

interface AgentLike {
  readonly session?: unknown
  inject?(message: unknown): void
  steer?(message: unknown): void
}

interface EventHostLike {
  /** Subscribe with cordis options when supported; some hosts throw on the third argument. */
  on?(
    name: string,
    listener: (...args: never[]) => unknown,
    options?: { global?: boolean },
  ): (() => void) | undefined
}

interface InjectHostLike {
  inject?(deps: string[], callback: (scope: unknown) => void): unknown
}

interface EffectHostLike {
  effect?(body: () => () => void, label?: string): unknown
}

interface LoggerLike {
  info(message: string): void
  warn(message: string, ...rest: unknown[]): void
}

interface ExitExecutionLike {
  agent?: unknown
  callId?: unknown
  signal?: unknown
  concludeTurn?(): void
}

interface PreStepDecisionLike {
  kind?: string
  messages?: unknown[]
}

interface PreStepPayloadLike {
  agent?: AgentLike
  signal?: { aborted?: boolean }
}

interface PendingIntent {
  active: boolean
  narrate: boolean
}

const EMPTY_PLAN_STATE: PlanUnitState = Object.freeze({
  active: false,
  wanted: null,
  running: null,
  activeAtLastHeader: null,
  entered: false,
})

function serviceOf<T>(ctx: unknown, service: string): T | undefined {
  const read = (ctx as { get?: (name: string) => unknown } | undefined)?.get
  if (typeof read !== 'function') return undefined
  try {
    return read.call(ctx, service) as T | undefined
  } catch {
    return undefined
  }
}

function log(ctx: unknown, level: 'info' | 'warn', message: string): void {
  const logger = (ctx as { logger?: LoggerLike } | undefined)?.logger
  try {
    if (level === 'warn') logger?.warn(message)
    else logger?.info(message)
  } catch {
  }
}

function objectKey(session: unknown): object | undefined {
  return typeof session === 'object' && session !== null ? session as object : undefined
}

function conflictingStateVersion(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : String(error)
  const match = /already registered at stateVersion (\d+)/.exec(message)
  if (match === null) return undefined
  const version = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(version) && version >= 0 ? version : undefined
}

async function handleOf(ready: unknown, projections: SessionProjectionsLike): Promise<PlanProjectionHandleLike | undefined> {
  const thenable = ready as { then?: unknown } | undefined
  if (typeof thenable?.then === 'function') {
    const handle = await (ready as Promise<unknown>)
    return typeof (handle as PlanProjectionHandleLike | undefined)?.stateOf === 'function'
      ? handle as PlanProjectionHandleLike
      : legacyHandle(projections)
  }
  return legacyHandle(projections)
}

function legacyHandle(projections: SessionProjectionsLike): PlanProjectionHandleLike | undefined {
  if (typeof projections.stateOf !== 'function') return undefined
  return {
    stateOf: (session: unknown) => projections.stateOf?.(session, PLAN_PROJECTION_KEY),
  }
}

function subscribe(
  ctx: unknown,
  event: string,
  listener: (...args: never[]) => unknown,
  options?: { global?: boolean },
): (() => void) | undefined {
  const on = (ctx as EventHostLike | undefined)?.on
  if (typeof on !== 'function') return undefined
  if (options !== undefined) {
    try {
      return on.call(ctx, event, listener, options)
    } catch {
    }
  }
  try {
    return on.call(ctx, event, listener)
  } catch {
    return undefined
  }
}

export type PlanTransition = 'committed' | 'queued' | 'cancelled' | 'noop'

export interface PlanSetOptions {
  narrate?: boolean
}

/** The `ctx.planMode` controller; all state is bucketed per session or agent. */
export class PlanModeController extends Service {
  /** Dependencies deliberately exclude systemPrompt: this fork registers no prompt section. */
  static inject = ['tools', 'sessionProjections', 'agents']

  private readonly section: string

  private planProjectionHandle: PlanProjectionHandleLike | undefined

  private readonly pendingIntents = new WeakMap<object, PendingIntent>()

  private readonly memoryStates = new WeakMap<object, PlanUnitState>()

  /** The service disappeared under its own feet: pending plans must be re-presented. */
  private disposed = false

  constructor(ctx: Context, config: PlanModeConfig = { section: '' }) {
    super(ctx, 'planMode')
    this.section = resolveConfig(config).section
  }

  /** Mount projection first, then pre-step and the approval tool, so both can read state. */
  protected async [Service.init](): Promise<void> {
    const ctx: unknown = this.ctx
    this.planProjectionHandle = await this.acquirePlanProjection()
    const effect = (ctx as EffectHostLike | undefined)?.effect
    if (typeof effect === 'function') {
      try {
        effect.call(ctx, () => () => { this.disposed = true }, 'dsh-chatgpt-subscription: close plan-mode service')
      } catch {
      }
    }
    this.subscribePreStep()
    this.subscribeExitReminder()
    this.registerExitTool()
    this.registerPlanCommand()
  }

  /** Warn after a text-only finish; `selectedActive` includes a pending choice. */
  private subscribeExitReminder(): void {
    const controller = this
    const dispose = installPlanModeExitReminder(this.ctx, {
      isActive: (agent) => controller.selectedActive((agent as AgentLike | undefined)?.session),
    })
    if (dispose === undefined) return
    const effect = (this.ctx as unknown as EffectHostLike | undefined)?.effect
    if (typeof effect !== 'function') return
    try {
      effect.call(this.ctx, () => dispose, 'dsh-chatgpt-subscription: close the plan-mode exit reminder')
    } catch {
      dispose()
    }
  }


  /** Register the projection, retrying once at the conflicting state version if the host already has the key. */
  private async acquirePlanProjection(): Promise<PlanProjectionHandleLike | undefined> {
    const projections = serviceOf<SessionProjectionsLike>(this.ctx, 'sessionProjections')
    if (projections === undefined || typeof projections.register !== 'function') {
      log(this.ctx, 'info', '[dsh-chatgpt-subscription] plan mode has no sessionProjections service: '
        + 'plan mode works but its state is not persisted in this host')
      return undefined
    }
    let stateVersion = PLAN_STATE_VERSION
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const definition = createPlanProjectionDefinition(stateVersion)
      try {
        return await handleOf(projections.register(definition), projections)
      } catch (error: unknown) {
        const reported = conflictingStateVersion(error)
        if (reported === undefined || reported === stateVersion) {
          log(this.ctx, 'warn', '[dsh-chatgpt-subscription] plan mode could not register the plan projection: '
            + (error instanceof Error ? error.message : String(error)))
          return undefined
        }
        stateVersion = reported
      }
    }
    return undefined
  }


  /** Whether the controller was unloaded; a stale registration must stop influencing the host. */
  isDisposed(): boolean {
    return this.disposed
  }

  /**
   * Bind each observed session into a process-wide registry, so a root-scope guard can read
   * this controller from an isolated preset realm where `ctx.get` cannot see it.
   */
  private bindSession(session: unknown): void {
    if (this.disposed) return
    const key = objectKey(session)
    if (key === undefined) return
    exitReminderRegistry().controllers.set(key, this)
  }

  private planState(session: unknown): PlanUnitState {
    this.bindSession(session)
    const handle = this.planProjectionHandle
    if (handle !== undefined) {
      try {
        const state = handle.stateOf(session)
        if (typeof state === 'object' && state !== null && typeof (state as PlanUnitState).active === 'boolean') {
          return state as PlanUnitState
        }
      } catch {
      }
    }
    const key = objectKey(session)
    return key === undefined ? EMPTY_PLAN_STATE : this.memoryStates.get(key) ?? EMPTY_PLAN_STATE
  }

  loggedActive(session: unknown): boolean {
    return this.planState(session).active
  }

  selectedActive(session: unknown): boolean {
    const key = objectKey(session)
    const pending = key === undefined ? undefined : this.pendingIntents.get(key)
    return pending?.active ?? this.loggedActive(session)
  }

  loggedActiveAtLastHeader(session: unknown): boolean | undefined {
    return this.planState(session).activeAtLastHeader ?? undefined
  }

  /**
   * Whether the session has an open turn: agents.turnBoundaryOf, then projection state, then
   * treat it as closed, matching the official immediate-commit behaviour outside a turn.
   */
  hasOpenTurn(session: unknown): boolean {
    const agents = serviceOf<AgentsLike>(this.ctx, 'agents')
    if (typeof agents?.turnBoundaryOf === 'function') {
      try {
        const boundary = agents.turnBoundaryOf(session)
        if (boundary !== undefined) return boundary?.openTurnStartSeq !== null
      } catch {
      }
    }
    const projections = serviceOf<SessionProjectionsLike>(this.ctx, 'sessionProjections')
    if (typeof projections?.stateOf === 'function') {
      try {
        const boundary = projections.stateOf(session, 'turnBoundary') as { openTurnStartSeq?: unknown } | undefined
        if (boundary !== undefined) return boundary?.openTurnStartSeq !== null
      } catch {
      }
    }
    return false
  }

  get(agent: AgentLike): { active: boolean; pending?: boolean } {
    const session = agent?.session
    const active = this.loggedActive(session)
    const key = objectKey(session)
    const pending = key === undefined ? undefined : this.pendingIntents.get(key)
    return pending === undefined ? { active } : { active, pending: pending.active }
  }


  /**
   * Select Plan Mode. Outside a turn the event is written immediately with a notice; inside a
   * turn the choice stays pending until the next accepted pre-step. Repeating a value is a no-op.
   */
  set(agent: AgentLike, active: boolean, options: PlanSetOptions = {}): PlanTransition {
    const session = agent?.session
    const key = objectKey(session)
    if (key === undefined) return 'noop'
    this.bindSession(session)
    const narrate = options.narrate !== false
    const pending = this.pendingIntents.get(key)
    const target = pending?.active ?? this.loggedActive(session)
    if (active === target) return 'noop'
    if (this.hasOpenTurn(session)) {
      this.pendingIntents.set(key, { active, narrate })
      return this.loggedActive(session) === active ? 'cancelled' : 'queued'
    }
    if (active === this.loggedActive(session)) {
      this.pendingIntents.delete(key)
      return 'cancelled'
    }
    this.appendMode(session, active)
    this.pendingIntents.delete(key)
    const narration = this.narration(session, active)
    if (narration !== undefined) this.injectMessage(agent, narration)
    return 'committed'
  }

  private onBoundary(session: unknown): void {
    const key = objectKey(session)
    if (key === undefined) return
    const pending = this.pendingIntents.get(key)
    if (pending === undefined) return
    const target = pending.active
    if (target === this.loggedActive(session)) {
      this.pendingIntents.delete(key)
      return
    }
    this.appendMode(session, target)
    this.pendingIntents.delete(key)
  }

  /** Append the mode event and update memory only after the append succeeds. */
  private appendMode(session: unknown, active: boolean): void {
    const append = (session as SessionLike | undefined)?.append
    if (typeof append === 'function') {
      append.call(session, PLAN_MODE_EVENT, { active })
    }
    const key = objectKey(session)
    if (key === undefined) return
    const current = this.memoryStates.get(key) ?? EMPTY_PLAN_STATE
    this.memoryStates.set(key, { ...current, active, wanted: null, entered: current.entered || active })
  }

  private injectMessage(agent: AgentLike, message: unknown): void {
    const inject = agent?.inject
    if (typeof inject === 'function') {
      inject.call(agent, message)
      return
    }
    const steer = agent?.steer
    if (typeof steer === 'function') steer.call(agent, message)
  }

  /**
   * Build the mode-switch notice. Entering carries the deployment guidance in the tail instead
   * of a dynamic system section, so the guidance is paid once and never rebuilds the prefix.
   */
  narration(session: unknown, target: boolean): unknown {
    const told = this.loggedActiveAtLastHeader(session)
    if (target) {
      if (told === true) return undefined
      return createPlanNotice('The user switched this session to plan mode.', this.section)
    }
    if (told !== true) return undefined
    return createPlanNotice('The user switched this session back to the default mode.')
  }


  /** Await `next()` first, then write the pending choice and append the notice to the message tail. */
  private subscribePreStep(): void {
    const listener = async (
      payload: PreStepPayloadLike,
      next: () => Promise<PreStepDecisionLike | undefined>,
    ): Promise<PreStepDecisionLike | undefined> => {
      const decision = await next()
      const agent = payload?.agent
      const session = agent?.session
      const key = objectKey(session)
      if (decision === undefined || decision.kind === 'reject' || key === undefined) return decision
      if (payload?.signal?.aborted === true) return decision
      // Register each session immediately so a root-scope guard sees pending choices before it claims.
      if (!this.disposed) this.bindSession(session)
      const pending = this.pendingIntents.get(key)
      if (pending === undefined) return decision
      const narration = this.narration(session, pending.active)
      try {
        this.onBoundary(session)
      } catch (error: unknown) {
        log(this.ctx, 'warn', '[dsh-chatgpt-subscription] failed to append the selected plan mode at step start: '
          + (error instanceof Error ? error.message : String(error)))
        return decision
      }
      if (pending.narrate === false || narration === undefined) return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      return { ...decision, messages: [...messages, narration] }
    }
    subscribe(this.ctx, 'agent/pre-step', listener as unknown as (...args: never[]) => unknown)
  }


  /**
   * Register `exit_plan_mode` without `{ when }`: conditional admission would grow the tool
   * table on entry and rebuild both the tool list and the PTC binding. Admission is in execute.
   */
  private registerExitTool(): void {
    const tools = serviceOf<ToolsRegistryLike>(this.ctx, 'tools')
    if (tools === undefined || typeof tools.register !== 'function') {
      log(this.ctx, 'info', '[dsh-chatgpt-subscription] plan mode has no tools service: '
        + 'exit_plan_mode was not registered, so the plan can only be left through /plan off')
      return
    }
    try {
      tools.register(this.exitDefinition())
    } catch (error: unknown) {
      log(this.ctx, 'warn', '[dsh-chatgpt-subscription] plan mode could not register exit_plan_mode: '
        + (error instanceof Error ? error.message : String(error)))
    }
  }

  private exitDefinition(): ToolDefinition {
    const ctx = this.ctx
    const controller = this
    // No `{ when }`: the tool table must not change when Plan Mode toggles.
    return withToolEnvironment(defineTool({
      name: EXIT_PLAN_MODE,
      description: 'Use only in plan mode. Present your plan for the user\'s review and, on approval, leave plan mode. '
        + 'The user may approve (carry out the plan from your next step) or keep '
        + 'planning — their feedback comes back in the tool result; revise and present again.',
      parameters: {
        plan: {
          type: 'string',
          required: true,
          description: 'The complete plan, as markdown, starting with a # heading that names it.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            approved: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => {
          const approved = (value as { approved?: unknown } | undefined)?.approved === true
          return [{
            type: 'text',
            text: approved
              ? 'Plan approved — plan mode exited; carry out the plan starting with your next step.'
              : 'The user dismissed the plan review to reply in their own words; plan mode remains active.',
          }] as ContentBlock[]
        },
      },
      async execute(args, exec): Promise<{ approved: boolean }> {
        const execution = exec as unknown as ExitExecutionLike
        const agent = execution.agent as AgentLike | undefined
        // The tool is always listed; execute is the only gate that requires Plan Mode.
        if (agent === undefined || agent === null) {
          throw new PlanToolContextUnavailableError(EXIT_PLAN_MODE + ' is only available in plan mode')
        }
        if (!controller.loggedActive(agent.session)) {
          throw new PlanModeError(EXIT_PLAN_MODE + ' is only available in plan mode', 'PLAN_NOT_ACTIVE')
        }
        const plan = typeof (args as { plan?: unknown }).plan === 'string' ? (args as { plan: string }).plan : ''
        if (!/^#\s+\S/.test(plan.trim())) {
          const message = EXIT_PLAN_MODE + ' requires a non-empty markdown plan starting with a # heading'
          throw new PlanToolArgsError(message, ['plan: ' + message])
        }
        const interaction = serviceOf<UserQuestionsLike>(ctx, 'userQuestions')
        if (interaction === undefined || typeof interaction.ask !== 'function') {
          throw new PlanToolContextUnavailableError('no user-questions channel is available to review the plan; '
            + 'ask the user to switch the session mode instead')
        }
        let answer: { answers?: readonly UserQuestionAnswerLike[] }
        try {
          answer = await interaction.ask({
            questions: [{
              id: REVIEW_ID,
              header: 'Plan review',
              question: 'Approve this plan and leave plan mode?',
              detail: plan,
              options: [
                { label: APPROVE_LABEL, description: 'Leave plan mode; the plan is carried out from the next step.' },
                { label: KEEP_PLANNING_LABEL, description: 'Stay in plan mode; feedback goes back to the model.' },
              ],
              intent: { kind: 'plan-review', approve: APPROVE_LABEL, callId: execution.callId },
            }],
            agent,
            signal: execution.signal,
          })
        } catch (cause: unknown) {
          // Revoking review ends the turn instead of spending a request to wait; cancellation keeps its own failure.
          if ((cause as { code?: unknown } | undefined)?.code === 'ASK_CANCELLED') {
            if (typeof execution.concludeTurn === 'function') {
              execution.concludeTurn()
              return { approved: false }
            }
            throw new PlanToolContextUnavailableError('the user dismissed the plan review and this harness generation cannot conclude the turn '
              + 'from a tool; present the plan again or switch the session mode instead')
          }
          throw cause
        }
        // The review can outlive this fiber. Without a pre-step listener a pending choice would never commit.
        if (controller.disposed) {
          throw new PlanModeError('the plan-mode service was reloaded while the plan was under review; '
            + 'present the plan again', 'PLAN_REVIEW_INTERRUPTED')
        }
        const items = (answer?.answers ?? []).filter(entry => entry.id === REVIEW_ID)
        const item = items.length === 1 ? items[0] : undefined
        if (item?.selected.length !== 1 || item.selected[0] !== APPROVE_LABEL || item.custom !== undefined) {
          const feedback = typeof item?.custom === 'string' ? item.custom : ''
          throw new PlanModeError(
            feedback === ''
              ? 'The user chose to keep planning; revise the plan and present it again.'
              : 'The user chose to keep planning; their feedback: ' + feedback,
            'PLAN_REVISION_REQUESTED',
          )
        }
        // The silent choice commits before the next accepted pre-step; its tool result already explains the switch.
        const key = objectKey(agent.session)
        if (key !== undefined) controller.pendingIntents.set(key, { active: false, narrate: false })
        return { approved: true }
      },
    }), 'independent')
  }


  /** Register the optional /plan command; a host without commands simply skips it. */
  private registerPlanCommand(): void {
    const ctx = this.ctx
    const inject = (ctx as unknown as InjectHostLike).inject
    if (typeof inject !== 'function') return
    try {
      inject.call(ctx, ['commands'], (scope: unknown) => {
        const commands = serviceOf<CommandsRegistryLike>(scope, 'commands')
        if (commands === undefined || typeof commands.register !== 'function') return
        try {
          commands.register({
            definitionId: name,
            name: 'plan',
            description: 'Enter or leave plan mode',
            input: { hint: '[off|message]', attachments: true },
            handler: (payload: { agent: AgentLike, rawInput?: string, attachments?: unknown[] }) => {
              const raw = typeof payload?.rawInput === 'string' ? payload.rawInput.trim() : ''
              const attachments = Array.isArray(payload?.attachments) ? payload.attachments : []
              if (raw === 'off' && attachments.length > 0) {
                return { kind: 'error', text: 'Attachments cannot accompany /plan off.' }
              }
              if (raw === 'off') {
                switch (this.set(payload.agent, false)) {
                  case 'committed':
                    return { kind: 'success', text: 'Plan mode off.' }
                  case 'queued':
                    return { kind: 'success', text: 'Leaving plan mode (applies from the next step).' }
                  case 'cancelled':
                    return { kind: 'success', text: 'Plan mode entry cancelled.' }
                  case 'noop':
                    return this.loggedActive(payload.agent?.session)
                      ? { kind: 'success', text: 'Leaving plan mode (applies from the next step).' }
                      : { kind: 'success', text: 'Plan mode is already inactive.' }
                }
              }
              const outcome = this.set(payload.agent, true)
              if (raw !== '' || attachments.length > 0) {
                const steer = payload.agent?.steer
                if (typeof steer === 'function') {
                  steer.call(payload.agent, createUserMessage({
                    content: [
                      ...attachments as ContentBlock[],
                      ...(raw === '' ? [] : [{ type: 'text' as const, text: raw }]),
                    ],
                    source: { kind: 'user' },
                  }))
                }
              }
              return {
                kind: 'success',
                text: outcome === 'committed'
                  ? 'Plan mode on. Use /plan off to leave.'
                  : 'Entering plan mode (applies from the next step). Use /plan off to leave.',
              }
            },
          })
        } catch {
        }
      })
    } catch {
    }
  }
}


/** Reminder after a text-only finish; delivered as a trailing message, never as a system section. */
export const PLAN_EXIT_REMINDER_TEXT = 'Plan mode is still active, and the previous response ended in plain text '
  + 'without calling a tool. If the plan is ready, make ONE code_run program whose only sub-call is exit_plan_mode '
  + 'with the complete markdown plan (starting with a # heading), as the sole top-level tool call. If an unsettled '
  + 'user decision blocks planning, call ask_user_question inside code_run instead. If the user explicitly asked to '
  + 'abandon planning, call leave_plan_mode inside code_run.'

interface ExitReminderState {
  consecutive: number
  pending: boolean
}

/** Process-wide reminder registry unifying claimed requests and per-session counters. */
export interface PlanModeExitReminderRegistry {
  claimed: WeakSet<object>
  states: WeakMap<object, ExitReminderState>
  /**
   * Controllers registered by session. A root-scope guard and an isolated preset controller may
   * coexist, so `ctx.get('planMode')` alone cannot see the pending state.
   */
  controllers: WeakMap<object, RegisteredPlanController>
}

export interface RegisteredPlanController {
  selectedActive(session: unknown): boolean
  isDisposed(): boolean
}

const EXIT_REMINDER_KEY = Symbol.for('dsh-chatgpt-subscription.plan-mode.exit-reminder.claimed')

/** `Symbol.for` keeps two package instances sharing one registry. */
function exitReminderRegistry(): PlanModeExitReminderRegistry {
  const holder = globalThis as unknown as Record<symbol, PlanModeExitReminderRegistry | undefined>
  const existing = holder[EXIT_REMINDER_KEY]
  if (
    existing !== undefined
    && existing.claimed instanceof WeakSet
    && existing.states instanceof WeakMap
    && existing.controllers instanceof WeakMap
  ) {
    return existing
  }
  const created: PlanModeExitReminderRegistry = {
    claimed: new WeakSet<object>(),
    states: new WeakMap<object, ExitReminderState>(),
    controllers: new WeakMap<object, RegisteredPlanController>(),
  }
  holder[EXIT_REMINDER_KEY] = created
  return created
}

/**
 * Ask this package's controller whether the session is in Plan Mode, without a realm boundary:
 * the registry is on `globalThis`, so root-scope guards see preset controllers too.
 */
export function registeredPlanControllerActive(session: unknown): boolean | undefined {
  const key = objectKey(session)
  if (key === undefined) return undefined
  const controller = exitReminderRegistry().controllers.get(key)
  if (controller === undefined || controller.isDisposed()) return undefined
  try {
    const active = controller.selectedActive(session)
    return typeof active === 'boolean' ? active : undefined
  } catch {
    return undefined
  }
}

function reminderBucket(agent: unknown): object | undefined {
  const session = (agent as { session?: unknown } | undefined)?.session
  return objectKey(session) ?? objectKey(agent)
}

function reminderStateOf(registry: PlanModeExitReminderRegistry, bucket: object): ExitReminderState {
  let state = registry.states.get(bucket)
  if (state === undefined) {
    state = { consecutive: 0, pending: false }
    registry.states.set(bucket, state)
  }
  return state
}

function agentRegistryOf(ctx: unknown): { get(id: unknown): unknown } | undefined {
  const viaGetter = serviceOf<{ get?: unknown }>(ctx, 'agents')
  if (typeof viaGetter?.get === 'function') return viaGetter as { get(id: unknown): unknown }
  let direct: unknown
  try {
    direct = (ctx as { agents?: unknown } | undefined)?.agents
  } catch {
    return undefined
  }
  return typeof (direct as { get?: unknown } | undefined)?.get === 'function'
    ? direct as { get(id: unknown): unknown }
    : undefined
}

interface ReminderStreamRequestLike {
  readonly sessionId?: unknown
  readonly purpose?: unknown
}

interface ReminderChunkLike {
  readonly type?: unknown
  readonly text?: unknown
  readonly blockType?: unknown
  readonly reason?: { readonly kind?: unknown } | null
}

interface ReminderAgentLike {
  readonly session?: unknown
  readonly whenIdle?: () => unknown
  readonly steer?: (message: unknown) => void
  readonly inject?: (message: unknown) => void
}

export interface PlanModeExitReminderOptions {
  /**
   * Whether the session is in Plan Mode now. `undefined` means this host cannot tell, and a
   * wrong reminder is worse than a missed one, so no reminder is queued.
   */
  isActive?(agent: unknown): boolean | undefined
}

/** Whether a chunk carries visible text; whitespace-only output belongs to no-answer-resume. */
function isVisibleTextChunk(chunk: ReminderChunkLike | undefined): boolean {
  return chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.trim() !== ''
}

function isToolCallChunk(chunk: ReminderChunkLike | undefined): boolean {
  if (chunk?.type === 'tool-call-delta') return true
  return chunk?.type === 'block-start' && chunk.blockType === 'tool-call'
}

function isStopFinish(chunk: ReminderChunkLike | undefined): boolean {
  return chunk?.type === 'finish' && chunk.reason?.kind === 'stop'
}

/** Dispose a subscription handle of either cordis generation. */
function releaseSubscription(handle: unknown): void {
  if (typeof handle === 'function') {
    handle()
    return
  }
  const disposable = handle as { dispose?: () => void } | null | undefined
  try {
    disposable?.dispose?.()
  } catch {
  }
}

/**
 * Install the Plan Mode finish reminder: after a completed text-only conversation stream, wake
 * the agent once it is idle so it presents or withdraws the plan instead of stopping silently.
 */
export function installPlanModeExitReminder(
  ctx: unknown,
  options: PlanModeExitReminderOptions = {},
): (() => void) | undefined {
  const on = (ctx as EventHostLike | undefined)?.on
  if (typeof on !== 'function') return undefined
  const registry = exitReminderRegistry()
  let closed = false

  const activeOf = (agent: unknown): boolean | undefined => {
    if (typeof options.isActive !== 'function') return undefined
    try {
      return options.isActive(agent)
    } catch {
      return undefined
    }
  }

  const resolveAgent = (sessionId: unknown): ReminderAgentLike | undefined => {
    if (typeof sessionId !== 'string') return undefined
    let resolved: unknown
    try {
      resolved = agentRegistryOf(ctx)?.get(sessionId)
    } catch {
      return undefined
    }
    return objectKey(resolved) === undefined ? undefined : resolved as ReminderAgentLike
  }

  /** Re-check delivery conditions at wake time: the plugin, session, mode or children may have changed. */
  const fire = (state: ExitReminderState, agent: ReminderAgentLike): void => {
    state.pending = false
    if (closed) return
    // A child never receives the root's reminder: the plan belongs to the controller session.
    if (isDelegatedCaller(agent, ctx)) return
    const active = activeOf(agent)
    if (active !== true) {
      // No readable state: neither count this finish nor spend the reminder allowance.
      if (active === false) state.consecutive = 0
      return
    }
    if (hasRunningChildSubagent(agent, ctx)) {
      // Children still running: the root may legitimately end its turn and wait, so do not disturb it.
      state.consecutive = 0
      return
    }
    // Only a real delivery spends the single reminder for this run of text-only finishes.
    if (state.consecutive >= 1) return
    state.consecutive += 1
    const message = createPlanNotice(PLAN_EXIT_REMINDER_TEXT, undefined, 'Plan mode exit reminder')
    try {
      if (typeof agent.steer === 'function') agent.steer(message)
      else if (typeof agent.inject === 'function') agent.inject(message)
    } catch (error: unknown) {
      log(ctx, 'warn', '[dsh-chatgpt-subscription] could not queue the plan-mode exit reminder: '
        + (error instanceof Error ? error.message : String(error)))
    }
  }

  /**
   * Wait for `whenIdle` before steering: steering a running turn only fills the inbox with no
   * wake behind it. Older hosts fall back to a microtask, still delivering.
   */
  const queue = (state: ExitReminderState, agent: ReminderAgentLike): void => {
    const whenIdle = agent.whenIdle
    let idle: unknown
    if (typeof whenIdle === 'function') {
      try {
        idle = whenIdle.call(agent)
      } catch {
        idle = undefined
      }
    }
    if (idle === undefined || idle === null) {
      queueMicrotask(() => fire(state, agent))
      return
    }
    Promise.resolve(idle).then(
      () => fire(state, agent),
      () => fire(state, agent),
    )
  }

  const settleTurn = (
    request: unknown,
    observed: { visibleText: boolean; toolCall: boolean; stopped: boolean },
  ): void => {
    const call = request as ReminderStreamRequestLike | undefined
    const agent = resolveAgent(call?.sessionId)
    const bucket = reminderBucket(agent)
    if (observed.toolCall) {
      if (bucket !== undefined) reminderStateOf(registry, bucket).consecutive = 0
      return
    }
    if (call?.purpose !== undefined) return
    if (!observed.visibleText || !observed.stopped) return
    if (agent === undefined || bucket === undefined) return
    if (typeof agent.steer !== 'function' && typeof agent.inject !== 'function') return
    if (closed) return
    const state = reminderStateOf(registry, bucket)
    if (state.pending || state.consecutive >= 1) return
    if (activeOf(agent) === false) {
      state.consecutive = 0
      return
    }
    state.pending = true
    queue(state, agent)
  }

  /** Pass every chunk through while recording the three facts needed to classify the finish. */
  const watch = (request: unknown, next: () => AsyncIterable<unknown>): AsyncIterable<unknown> => {
    return (async function* () {
      let visibleText = false
      let toolCall = false
      let stopped = false
      let completed = false
      try {
        for await (const chunk of next()) {
          const seen = chunk as ReminderChunkLike | undefined
          if (isVisibleTextChunk(seen)) visibleText = true
          else if (isToolCallChunk(seen)) toolCall = true
          else if (isStopFinish(seen)) stopped = true
          yield chunk
        }
        completed = true
      } finally {
        if (completed) settleTurn(request, { visibleText, toolCall, stopped })
      }
    })()
  }

  const onStream = (request: unknown, next: () => AsyncIterable<unknown>): AsyncIterable<unknown> => {
    const claim = objectKey(request)
    if (claim !== undefined) {
      if (registry.claimed.has(claim)) return next()
      registry.claimed.add(claim)
    }
    return watch(request, next)
  }

  /** Drop a session's counters when it disposes; the streak belongs to that session. */
  const onAgentDisposed = (payload: { agent?: unknown }): void => {
    const bucket = reminderBucket(payload?.agent)
    if (bucket === undefined) return
    registry.states.delete(bucket)
  }

  const offStream = subscribe(
    ctx,
    'llm/stream',
    onStream as unknown as (...args: never[]) => unknown,
    { global: true },
  )
  const offDisposed = subscribe(ctx, 'agent/disposed', onAgentDisposed as unknown as (...args: never[]) => unknown)
  if (offStream === undefined && offDisposed === undefined) return undefined
  return () => {
    closed = true
    releaseSubscription(offStream)
    releaseSubscription(offDisposed)
  }
}

/**
 * Build a Plan Mode tail notice with the harness message factory: a hand-written message would
 * be rejected for missing id/source on the first steer.
 */
export function createPlanNotice(text: string, section?: string, summary?: string): unknown {
  const body = section === undefined || section.trim() === '' ? text : text + '\n\n' + section
  return createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: PLAN_NOTICE_SOURCE_KIND, form: 'notice', summary: summary ?? text },
  })
}

export default PlanModeController
