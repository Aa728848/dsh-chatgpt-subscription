/**
 * Plan Mode pipeline loader row: registers `enter_plan_mode` / `leave_plan_mode` when the
 * host's plan-mode service arrives. The official approval tool is referenced, never replaced.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../host/common/tool-environment-compat.ts'

export const name = 'dsh-chatgpt-subscription-plan-mode-pipeline'

/**
 * Static `inject` stays empty so a host missing optional services still mounts this row.
 * Waiting for `planMode` happens inside `apply`; services are probed at call time.
 */
export const inject: string[] = []

/** Enter tool name; part of the frozen contract. */
export const ENTER_PLAN_MODE_TOOL = 'enter_plan_mode'

/** Leave-without-plan tool name; part of the frozen contract. */
export const LEAVE_PLAN_MODE_TOOL = 'leave_plan_mode'

/**
 * The real approval exit is the host's `exit_plan_mode`, admitted by the plan-mode service.
 * Registering another tool with that name makes the host fail to start.
 */
export const APPROVAL_EXIT_TOOL = 'exit_plan_mode'

/** Switch key shared by the profile, settings card and this row; frozen contract. */
export const SETTINGS_KEY = 'planModePipeline'

export type PlanModePipelineErrorCode =
  | 'CALLER_MISSING'
  | 'CALLER_NOT_LIVE'
  | 'DELEGATED_CALLER'
  | 'PLAN_MODE_UNAVAILABLE'

/**
 * Structured error for this row. It does not extend `HarnessError`, which may not exist on
 * older generations; callers only need the stable code.
 */
export class PlanModePipelineError extends Error {
  readonly code: PlanModePipelineErrorCode

  constructor(message: string, code: PlanModePipelineErrorCode) {
    super(message)
    this.name = 'PlanModePipelineError'
    this.code = code
  }
}


/**
 * Global symbol carrying the switch reader between two bundles (core row and this row);
 * a module-level variable would split when the package is installed twice.
 */
const SETTINGS_SLOT = Symbol.for('dsh-chatgpt-subscription.plan-mode-pipeline.settings')

/** Hand the switch reader over; idempotent, last delivery wins after a core remount. */
export function attachPlanModePipelineSettings(read: () => boolean): void {
  ;(globalThis as unknown as Record<symbol, unknown>)[SETTINGS_SLOT] = read
}

function attachedReader(): (() => boolean) | undefined {
  const candidate = (globalThis as unknown as Record<symbol, unknown>)[SETTINGS_SLOT]
  return typeof candidate === 'function' ? candidate as () => boolean : undefined
}

/**
 * Current switch value, default on. Unlike the progress row this must not wait: the row is
 * mounted by a preset, and waiting would silently register no tools when the core is disabled.
 */
export function readPlanModePipelineEnabled(): boolean {
  const read = attachedReader()
  if (read === undefined) return true
  try {
    return read() !== false
  } catch {
    // A read failure is not the user turning the switch off: keep the default tools.
    return true
  }
}

interface ConfigRef<T> {
  get(): T | undefined
}

export type PlanModePipelineConfigField<T> = ConfigRef<T> | T | undefined

export interface PlanModePipelineConfigFields {
  planModePipeline?: PlanModePipelineConfigField<boolean>
}

/** Resolve the switch through the volatile reader; missing or invalid values default on. */
export function resolvePlanModePipelineEnabled(config?: PlanModePipelineConfigFields): boolean {
  const field = config?.planModePipeline
  if (field === undefined || field === null) return true
  if (typeof field === 'object' && typeof (field as ConfigRef<boolean>).get === 'function') {
    return (field as ConfigRef<boolean>).get() !== false
  }
  return field !== false
}


interface PlanModeControllerLike {
  set(agent: unknown, active: boolean, options?: { narrate?: boolean }): unknown
  /**
   * Suppress the next trailing notice only where the service supports it. This row does not
   * call it: that notice carries the plan-mode section the model needs.
   */
  suppressNextNarration?(session: unknown): void
}

interface AgentsLookup {
  get?(id: string): unknown
  roots?(): readonly unknown[]
}

type ToolAdmissionWhen = (context: { readonly agent?: unknown }) => boolean

/**
 * Tool registration surface across generations: alpha.3+ hides tools through an included
 * source, earlier versions use `{ when }`, and the oldest ignore the second argument.
 */
interface ToolsRegistryLike {
  register(definition: ToolDefinition, options?: { when?: ToolAdmissionWhen }): () => void
  include?(source: {
    get(name: string, scope?: unknown): ToolDefinition | undefined
    getAll(scope?: unknown): readonly ToolDefinition[]
  }): () => void
}

interface LoggerLike {
  info(message: string): void
}

function serviceOf<T>(ctx: Context, service: string): T | undefined {
  const read = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof read !== 'function') return undefined
  try {
    return read.call(ctx, service) as T | undefined
  } catch {
    return undefined
  }
}

function logInfo(ctx: Context, message: string): void {
  const logger = (ctx as unknown as { logger?: LoggerLike }).logger
  try {
    logger?.info(message)
  } catch {
  }
}


const NOT_LIVE_TEXT = 'plan mode control requires the exact live calling agent for this session; '
  + 'this session no longer owns the caller, so no plan was entered or left here'

const DELEGATED_TEXT = 'plan mode control is unavailable while the calling agent is owned by another live agent; '
  + 'include the unresolved question or decision in the child agent\'s final result for the dispatcher, '
  + 'and let the dispatcher enter or leave plan mode'

/**
 * Validate that the caller is the session's current live root agent, degrading through the
 * services each generation exposes. A child must bring the decision back to its dispatcher.
 */
function assertLiveRoot(ctx: Context, agent: unknown): void {
  if (agent === undefined || agent === null) {
    throw new PlanModePipelineError(
      'plan mode control needs a calling agent, but this call carries none; '
      + 'a plan is entered and left by the dispatcher that owns the session',
      'CALLER_MISSING',
    )
  }
  const agents = serviceOf<AgentsLookup>(ctx, 'agents')
  if (agents === undefined) return
  const id = (agent as { id?: unknown }).id
  let current: unknown
  try {
    current = typeof id === 'string' ? agents.get?.(id) : undefined
  } catch {
    current = undefined
  }
  if (current !== agent) {
    throw new PlanModePipelineError(NOT_LIVE_TEXT, 'CALLER_NOT_LIVE')
  }
  const origin = (agent as { session?: { header?: { origin?: unknown } } }).session?.header?.origin
  if (origin === 'subagent') {
    throw new PlanModePipelineError(DELEGATED_TEXT, 'DELEGATED_CALLER')
  }
  const subagents = serviceOf<{ rootOf?: (caller: unknown) => unknown }>(ctx, 'subagents')
  if (typeof subagents?.rootOf === 'function') {
    let root: unknown
    try {
      root = subagents.rootOf(agent)
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null
        && (error as { code?: unknown }).code === 'UNAUTHORIZED') {
        throw new PlanModePipelineError(DELEGATED_TEXT, 'DELEGATED_CALLER')
      }
      root = undefined
    }
    if (root !== undefined && root !== agent) {
      throw new PlanModePipelineError(DELEGATED_TEXT, 'DELEGATED_CALLER')
    }
  }
  let roots: readonly unknown[] | undefined
  if (typeof agents.roots === 'function') {
    try {
      roots = agents.roots.call(agents)
    } catch {
      roots = undefined
    }
  }
  if (!Array.isArray(roots)) return
  if (!roots.includes(agent)) {
    throw new PlanModePipelineError(DELEGATED_TEXT, 'DELEGATED_CALLER')
  }
}


/**
 * Keep the enter description under 380 characters: tool descriptions are resent every step
 * and are paid for on every request during Plan Mode.
 */
export const ENTER_DESCRIPTION = 'Enter plan mode for the rest of this session. '
  + 'Dispatch mode only: call it only once the task is triaged L2-Governed and the R-G interview has converged '
  + '(frontier empty, all open decisions answered). '
  + 'This step completes only the entry; exploring and writing the plan happen in your next step. '
  + 'Never call it for L0/L1/L2-Clear or while a frontier question is open.'

/**
 * Keep the leave description under 220 characters: it is not the approval exit, and is only
 * for a user who explicitly declines to plan.
 */
export const LEAVE_DESCRIPTION = 'Leave plan mode without submitting a plan. '
  + 'Dispatch mode only: use it only when the user explicitly says no plan is wanted. '
  + 'It is NOT the approval exit—exit_plan_mode is; leaving approves nothing.'

export interface PlanModeTransitionResult {
  active: boolean
  transition: string
}

const DISABLED_TRANSITION = 'disabled'

function transitionText(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : 'unknown'
}

function planModeOf(ctx: Context): PlanModeControllerLike | undefined {
  return serviceOf<PlanModeControllerLike>(ctx, 'planMode')
}

function requirePlanMode(ctx: Context): PlanModeControllerLike {
  const controller = planModeOf(ctx)
  if (controller === undefined) {
    throw new PlanModePipelineError(
      'the plan-mode service left this session after the pipeline mounted; '
      + 'ask the user to restart the session and present the plan through exit_plan_mode instead',
      'PLAN_MODE_UNAVAILABLE',
    )
  }
  return controller
}


type InjectCallback = (scope: Context) => void

/**
 * Wait for a service set, then run `onArrive` once. Older Cordis has no `ctx.inject`; the
 * caller then falls back to one probe during `apply`.
 */
function whenServicesArrive(ctx: Context, services: string[], onArrive: () => void): boolean {
  const inject = (ctx as unknown as { inject?: unknown }).inject
  if (typeof inject !== 'function') return false
  ;(inject as (deps: string[], callback: InjectCallback) => unknown)
    .call(ctx, services, () => { onArrive() })
  return true
}

/**
 * Mount the pipeline row. Registration is driven by service arrival, so a host without
 * plan-mode registers nothing and still mounts the preset instead of failing.
 */
export function apply(ctx: Context): void {
  /** Register only once: Cordis reruns the injection callback when dependencies change. */
  let mounted = false

  const mount = (): void => {
    if (mounted) return
    // Record arrival first: registering the same tool twice makes the host fail to start.
    mounted = true
    registerTools(ctx)
  }

  if (whenServicesArrive(ctx, ['planMode'], mount)) {
    // A host where the service never arrives registers nothing and logs one line.
    void Promise.resolve().then(() => {
      if (mounted || planModeOf(ctx) !== undefined) return
      logInfo(ctx, '[dsh-chatgpt-subscription] plan-mode pipeline waiting for the planMode service: '
        + 'enter_plan_mode/leave_plan_mode are registered once it arrives')
    })
    return
  }

  // Older Cordis without `ctx.inject` falls back to one probe during apply; a service that
  // arrives later is missed, matching the previous behaviour.
  if (planModeOf(ctx) === undefined) {
    // No plan-mode on this generation, or the deployment omitted it from this group: degrade
    // quietly, because the rest of the preset still has to mount.
    logInfo(ctx, '[dsh-chatgpt-subscription] plan-mode pipeline inactive: this host exposes no planMode service, '
      + 'so enter_plan_mode/leave_plan_mode were not registered')
    return
  }
  mount()
}

/** Register both tools once the plan-mode service is known to be available. */
function registerTools(ctx: Context): void {
  const tools = serviceOf<ToolsRegistryLike>(ctx, 'tools')
  if (tools === undefined) {
    logInfo(ctx, '[dsh-chatgpt-subscription] plan-mode pipeline inactive: this host exposes no tools service, '
      + 'so enter_plan_mode/leave_plan_mode were not registered')
    return
  }

  const enterTool = withToolEnvironment(defineTool({
    name: ENTER_PLAN_MODE_TOOL,
    description: ENTER_DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          active: { type: 'boolean', required: true, description: 'Whether plan mode is now in effect for this session.' },
          transition: {
            type: 'string',
            required: true,
            description: 'What the plan-mode service reported (committed, queued, cancelled, noop), or disabled when the pipeline switch is off.',
          },
        },
      },
      render(_args, value): ContentBlock[] {
        return [{ type: 'text', text: enterResultText(value as PlanModeTransitionResult) }]
      },
    },
    async execute(_args, exec): Promise<PlanModeTransitionResult> {
      if (!readPlanModePipelineEnabled()) return { active: false, transition: DISABLED_TRANSITION }
      const agent = exec.agent
      assertLiveRoot(ctx, agent)
      // Two arguments only: a third `{ narrate: false }` would suppress the fork's trailing
      // notice carrying the plan-mode section, and older services ignore it anyway.
      const transition = transitionText(requirePlanMode(ctx).set(agent, true))
      // These four outcomes mean the target state is already reached, not a failure.
      const active = transition === 'committed' || transition === 'queued'
        || transition === 'cancelled' || transition === 'noop'
      return { active, transition }
    },
  }), 'independent')

  const leaveTool = withToolEnvironment(defineTool({
    name: LEAVE_PLAN_MODE_TOOL,
    description: LEAVE_DESCRIPTION,
    parameters: {
      reason: {
        type: 'string',
        description: 'Optional short note on why planning is abandoned (for example "the user dropped the task"). It is recorded with this call; do not put a plan here.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          active: { type: 'boolean', required: true, description: 'Whether plan mode is still in effect (normally false).' },
          transition: {
            type: 'string',
            required: true,
            description: 'What the plan-mode service reported (committed, queued, cancelled, noop), or disabled when the pipeline switch is off.',
          },
        },
      },
      render(_args, value): ContentBlock[] {
        return [{ type: 'text', text: leaveResultText(value as PlanModeTransitionResult) }]
      },
    },
    async execute(_args, exec): Promise<PlanModeTransitionResult> {
      if (!readPlanModePipelineEnabled()) return { active: false, transition: DISABLED_TRANSITION }
      const agent = exec.agent
      assertLiveRoot(ctx, agent)
      // Keep the leave call shape identical to enter; older services see the same arity.
      const transition = transitionText(requirePlanMode(ctx).set(agent, false))
      return { active: false, transition }
    },
  }), 'independent')

  if (typeof tools.include === 'function') {
    // alpha.3+ removed `{ when }`; an included ToolSource hides both tools as the switch changes.
    const byName = new Map<string, ToolDefinition>([
      [enterTool.name, enterTool],
      [leaveTool.name, leaveTool],
    ])
    const allTools: readonly ToolDefinition[] = [enterTool, leaveTool]
    ctx.effect(
      () => tools.include!({
        get: (toolName) => readPlanModePipelineEnabled() ? byName.get(toolName) : undefined,
        getAll: () => readPlanModePipelineEnabled() ? allTools : [],
      }),
      'dsh-chatgpt-subscription: plan-mode-pipeline tools',
    )
    return
  }

  /** Step admission: keep the tool out of the declaration when the switch is off. */
  const admission: ToolAdmissionWhen = () => readPlanModePipelineEnabled()
  for (const definition of [enterTool, leaveTool]) {
    ctx.effect(
      () => tools.register(definition, { when: admission }),
      'dsh-chatgpt-subscription: ' + definition.name + ' tool',
    )
  }
}


/**
 * Enter result text: the only persistent place for detailed guidance during Plan Mode.
 * Tool results are appended at the tail, so this does not invalidate the cached prefix.
 */
export function enterResultText(result: PlanModeTransitionResult): string {
  if (result.transition === DISABLED_TRANSITION) {
    return 'The plan-mode pipeline is disabled in this session (the planModePipeline switch is off), so plan mode was not entered. '
      + 'Ask the user to enable it, or plan without plan mode.'
  }
  const head = result.transition === 'committed' || result.transition === 'queued'
    ? 'Plan mode entry recorded (' + result.transition + ').'
    : 'Plan mode was already in effect (' + result.transition + '); nothing changed in this step.'
  return head
    + ' This step only completes the entry: do not explore, plan, dispatch, or implement anything else now.'
    + ' From your NEXT step, inside Plan Mode:'
    + ' (1) explore read-only — reads, searches and static checks only, preferring existing functions and patterns;'
    + ' never edit or write files, mutate config, or run formatters, codegen or any command that rewrites tracked files;'
    + ' role subagents per R2 (Mandate role executor, never reviewer; list_subagent_models routes).'
    + ' (2) write a decision-complete plan: goal and success criteria; changes grouped by subsystem;'
    + ' public API, schema and data-flow changes; boundaries and failure modes; test strategy;'
    + ' acceptance criteria; explicit assumptions — enough that an executor needs no further design decisions.'
    + ' (3) submit it through ONE code_run program whose only sub-call is ' + APPROVAL_EXIT_TOOL + ';'
    + ' that code_run is the sole and final top-level tool call of that turn;'
    + ' never paste the plan into a chat reply and never ask "should I proceed?" in prose or via tools.ask_user_question inside code_run.'
    + ' If the plan is rejected, fold the feedback in and submit it again via ' + APPROVAL_EXIT_TOOL + ' inside code_run'
    + ': a rejection keeps you in Plan Mode, it is not an exit.'
    + ' ' + APPROVAL_EXIT_TOOL + ' inside code_run is the only approval exit: implement nothing and dispatch nothing before approval,'
    + ' and ' + LEAVE_PLAN_MODE_TOOL + ' abandons planning without approving anything.'
}

/** Leave result text. */
export function leaveResultText(result: PlanModeTransitionResult): string {
  if (result.transition === DISABLED_TRANSITION) {
    return 'The plan-mode pipeline is disabled in this session (the planModePipeline switch is off), so plan mode was not left. '
      + 'Ask the user to enable it if you need to leave plan mode explicitly.'
  }
  return 'Left plan mode without submitting a plan (' + result.transition + '). '
    + 'Nothing was reviewed or approved: this is the abandon path, not the approval exit. '
    + APPROVAL_EXIT_TOOL + ' is the only way to present a plan and leave plan mode; '
    + 'if you still intend to plan, re-enter with ' + ENTER_PLAN_MODE_TOOL + ' and submit the plan through ' + APPROVAL_EXIT_TOOL + '.'
}
