import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { CACHE_TTL_MS, sessionLastActiveAt } from './cache-hint.ts'
import { sessionCacheState } from './session-cache-state.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { promptCachePolicyKey, promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'

/** Keepalive margin: every line decides this long before its cache expires. */
export const CACHE_WAIT_MARGIN_MS = 5 * 60 * 1000
const SHORT_TTL_WARNED = new Set<string>()

/**
 * Idle decision point of a line: its cache TTL minus the keepalive margin.
 * A TTL with no room for the margin gets no keepalive at all (undefined), so no
 * TTL can collapse into a zero-delay timer that re-arms itself in a loop.
 */
export function cacheWaitDecisionMs(ttlMs: number): number | undefined {
  return ttlMs > CACHE_WAIT_MARGIN_MS ? ttlMs - CACHE_WAIT_MARGIN_MS : undefined
}

/** Kimi's decision point at its measured TTL; also the pure evaluator's default. */
export const CACHE_WAIT_DECISION_MS = cacheWaitDecisionMs(CACHE_TTL_MS) ?? 20 * 60 * 1000
/** Minimum prompt tokens required before a wait warmup is sent (0 = any active context). */
export const DEFAULT_MIN_WARMUP_TOKENS = 0
/** Environment override for wait-time cache keepalive warmup. */
export const CACHE_WAIT_WARMUP_ENV = 'DSH_KIMI_CODE_CACHE_WAIT_WARMUP'
/** Settings description for the progress-updates / Kimi cache-wait switch. */
export const CACHE_WAIT_WARMUP_SETTING_DESCRIPTION =
  '等待子代理或后台任务期间按缓存有效期轻量续热，减少长等待后的前缀重算。'
const MAX_TRACKED_SESSIONS = 256
/** Per-session bound on tracked background jobs; registrations beyond it are ignored. */
const MAX_TRACKED_JOBS = 256
/** Bound on remembered child-to-parent links, kept after a child settles so a reused child re-attaches. */
const MAX_KNOWN_CHILDREN = 1024
/**
 * Providers whose activity store can name a parent's line when its request header is gone
 * (e.g. after a host restart). Order breaks ties; kimi-code stays first for compatibility.
 */
const WAIT_PROVIDER_CANDIDATES = ['kimi-code', 'claude-subscription', 'claude-api'] as const

export interface CacheWaitSession {
  readonly id: string
  requestHeader?(): { readonly config?: { readonly provider?: unknown } | undefined } | undefined
  /** Durable Session header; a child carries its parent's id here (newer hosts only). */
  readonly header?: { readonly parentSession?: unknown; readonly origin?: unknown } | undefined
}

export interface CacheWaitEvent {
  readonly type?: unknown
  readonly data?: unknown
}

export interface CacheWaitAgent {
  readonly id?: unknown
  steer?(message: unknown): void
}

export interface CacheWaitActivity {
  readonly lastActiveAt?: number
  readonly totalTokens?: number
  /** The cache lifetime the session's last request wrote; a mismatch gates the session out. */
  readonly ttlMs?: number
}

export interface CacheWaitTimer {
  set(callback: () => void, delayMs: number): unknown
  clear(handle: unknown): void
}

export interface CacheWaitAgents {
  get(id: unknown): CacheWaitAgent | undefined
}

export interface CacheWaitLogger {
  info?(message: string): void
  warn(message: string): void
}

export interface CacheWaitOptions {
  /** Whether wait-time cache warmup is enabled (boolean or live getter). Enabled by default. */
  readonly warmup?: boolean | (() => boolean)
  /**
   * Called once per delegation batch, right after the last tracked child or
   * background job of a session settles: from that moment no keepalive is
   * scheduled for the session, because the work it was protecting is done.
   */
  readonly onWorkSettled?: (sessionId: string) => void
  /** Handed the live controller, so an integrator can query pending work later. */
  readonly onController?: (controller: KimiCacheWaitController) => void
  /** Provider-specific cache touch. True consumes the event; false falls back to steer. */
  readonly keepalive?: (sessionId: string, provider: string) => Promise<boolean>
  readonly now?: () => number
  readonly timer?: CacheWaitTimer
  readonly agents?: CacheWaitAgents
  readonly activity?: (sessionId: string, provider?: string) => CacheWaitActivity | undefined
  readonly kimiSession?: (session: CacheWaitSession) => boolean
  /** Deployment policy overrides; unknown providers remain inert. */
  readonly overrides?: Readonly<Record<string, PromptCacheOverride>>
  readonly logger?: CacheWaitLogger
  /** Explicit decision point; the TTL-minus-margin rule still gates a short TTL out. */
  readonly decisionMs?: number
  readonly ttlMs?: number
  readonly minWarmupTokens?: number
}

export interface CacheWaitEvaluation {
  readonly waiting: boolean
  readonly hasChildren: boolean
  readonly now: number
  readonly lastActiveAt?: number
  readonly totalTokens?: number
  readonly warmupEnabled: boolean
  readonly warmupFailed?: boolean
  readonly decisionMs?: number
  readonly ttlMs?: number
  readonly minWarmupTokens?: number
}

export type CacheWaitAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'cold' }
  | { readonly kind: 'warmup' }
  | { readonly kind: 'schedule'; readonly delayMs: number }

/** Pure cache-wait policy; no child deadline or forced progress is involved. */
export function evaluateCacheWait(input: CacheWaitEvaluation): CacheWaitAction {
  if (!input.waiting || !input.hasChildren || input.lastActiveAt === undefined) return { kind: 'none' }
  if (!Number.isFinite(input.lastActiveAt) || !Number.isFinite(input.now)) return { kind: 'none' }
  const decisionMs = input.decisionMs ?? CACHE_WAIT_DECISION_MS
  const ttlMs = input.ttlMs ?? CACHE_TTL_MS
  const minWarmupTokens = input.minWarmupTokens ?? DEFAULT_MIN_WARMUP_TOKENS
  const idleMs = Math.max(0, input.now - input.lastActiveAt)
  if (idleMs >= ttlMs) return { kind: 'cold' }
  if (idleMs < decisionMs) return { kind: 'schedule', delayMs: decisionMs - idleMs }
  const tokensOk = minWarmupTokens <= 0
    || (input.totalTokens !== undefined && Number.isFinite(input.totalTokens) && input.totalTokens >= minWarmupTokens)
  if (input.warmupEnabled && !input.warmupFailed && tokensOk) return { kind: 'warmup' }
  return { kind: 'cold' }
}

/** The keepalive warmup message, built through the generation-safe harness factory. */
export function createCacheWaitWarmupMessage(): unknown {
  return createUserMessage({
    content: [{
      type: 'text',
      text: 'Automatic cache maintenance while delegated work continues. This is not a new task and must not change priorities or cause tool calls. Reply with one brief acknowledgment, then continue waiting for existing results. Do not request or manufacture progress from any subagent.',
    }],
    source: {
      kind: PLUGIN_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary('Cache maintenance only; delegated work continues unchanged.'),
    },
  })
}

/**
 * Resolve whether wait-time cache warmup is enabled from config and environment.
 *
 * Enabled by default (`true`). An explicit environment variable (`0`/`false`/`no`/`off`
 * or `1`/`true`/`yes`/`on`) overrides when set; otherwise the live `cacheWaitWarmup`
 * setting (default `true`) governs.
 */
export function resolveCacheWaitWarmupEnabled(
  config?: { cacheWaitWarmup?: { get(): boolean | undefined } | boolean },
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[CACHE_WAIT_WARMUP_ENV]?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  const field = config?.cacheWaitWarmup
  if (field === undefined || field === null) return true
  if (typeof field === 'object' && typeof (field as { get(): boolean | undefined }).get === 'function') {
    try {
      return (field as { get(): boolean | undefined }).get() !== false
    } catch {
      return true
    }
  }
  return field !== false
}

/** Whether wait-time warmup is enabled from environment overrides (default true). */
export function cacheWaitWarmupEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return resolveCacheWaitWarmupEnabled(undefined, env)
}

interface WaitState {
  readonly children: Set<string>
  readonly jobs: Set<string>
  waiting: boolean
  handled: boolean
  warmupUsed: boolean
  warmupCount: number
  warmupFailed: boolean
  lastWarmupAt?: number
  timer?: unknown
  lastDecision?: 'cold' | 'warmup'
  /** The latest Session object seen for this parent; reconcile reads its live header. */
  session?: CacheWaitSession
  /** Whether this controller has seen the Session start or end a turn since it started. */
  turnSeen?: boolean
}

export interface CacheWaitSnapshot {
  readonly waiting: boolean
  readonly childCount: number
  readonly jobCount: number
  readonly handled: boolean
  readonly warmupUsed: boolean
  readonly warmupCount: number
  readonly scheduled: boolean
  readonly lastDecision?: 'cold' | 'warmup'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function defaultTimer(): CacheWaitTimer {
  return {
    set(callback, delayMs) {
      const handle = setTimeout(callback, delayMs)
      handle.unref?.()
      return handle
    },
    clear(handle) { clearTimeout(handle as ReturnType<typeof setTimeout>) },
  }
}

function defaultActivity(sessionId: string, provider: string = 'kimi-code'): CacheWaitActivity | undefined {
  if (provider !== 'kimi-code') return promptCacheActivityStore(provider).read(sessionId)
  const durable = sessionCacheState.read(sessionId)
  const lastActiveAt = sessionLastActiveAt(sessionId) ?? durable?.lastActiveAt
  if (lastActiveAt === undefined) return undefined
  return { lastActiveAt, totalTokens: durable?.totalTokens }
}

function agentRegistry(ctx: {
  get?(name: string): unknown
  readonly agents?: CacheWaitAgents
}): CacheWaitAgents | undefined {
  try {
    const value = ctx.get?.('agents') ?? ctx.agents
    if (value !== null && typeof value === 'object' && typeof (value as CacheWaitAgents).get === 'function') {
      return value as CacheWaitAgents
    }
  } catch {
    // An older host without the registry simply cannot receive the optional warmup.
  }
  return undefined
}

/** Host-side cache-wait state machine. It never sends anything to a child. */
export class KimiCacheWaitController {
  private readonly states = new Map<string, WaitState>()
  private readonly parentByChild = new Map<string, string>()
  /** Child-to-parent links that survive the child settling; see {@link reattachChild}. */
  private readonly knownParentByChild = new Map<string, string>()
  private readonly providerBySession = new Map<string, string>()
  private readonly now: () => number
  private readonly timer: CacheWaitTimer
  private readonly agents?: CacheWaitAgents
  private readonly activity: (sessionId: string, provider?: string) => CacheWaitActivity | undefined
  private readonly kimiSession?: (session: CacheWaitSession) => boolean
  private readonly warmup: () => boolean
  private readonly logger?: CacheWaitLogger
  private readonly decisionMs?: number
  private readonly minWarmupTokens: number
  private disposed = false

  constructor(private readonly options: CacheWaitOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.timer = options.timer ?? defaultTimer()
    this.agents = options.agents
    this.activity = options.activity ?? defaultActivity
    this.kimiSession = options.kimiSession
    const warmupOption = options.warmup
    this.warmup = typeof warmupOption === 'function'
      ? warmupOption
      : () => (warmupOption ?? true)
    this.logger = options.logger
    this.decisionMs = options.decisionMs
    this.minWarmupTokens = options.minWarmupTokens ?? DEFAULT_MIN_WARMUP_TOKENS
  }

  /** Observe one durable Session event. */
  observe(session: CacheWaitSession, event: CacheWaitEvent): void {
    if (this.disposed) return
    try {
      const type = text(event.type)
      if (type === undefined) return
      const data = record(event.data)
      if (type === 'request/header') {
        const provider = text(record(record(data?.header)?.config)?.provider)
        if (provider !== undefined) this.providerBySession.set(session.id, provider)
        return
      }
      if (type === 'subagent/catalog') {
        const childId = text(data?.childId)
        if (childId === undefined || childId === session.id) return
        const state = this.stateFor(session.id)
        state.session = session
        const newChild = !state.children.has(childId)
        state.children.add(childId)
        this.parentByChild.set(childId, session.id)
        this.rememberParent(childId, session.id)
        if (newChild) {
          state.warmupUsed = false
          state.warmupCount = 0
          state.warmupFailed = false
          state.lastWarmupAt = undefined
          state.handled = false
        }
        this.reconcile(session, state)
        return
      }
      if (type === 'subagent/end') {
        this.removeChild(text(data?.id))
        return
      }
      if (type === 'user/message') {
        // Older hosts nest the message; the current durable shape carries source on data.
        const source = record(record(data?.message)?.source) ?? record(data?.source)
        if (text(source?.kind) === 'subagent-settled') this.removeChild(text(source?.senderSessionId))
        return
      }
      if (type === 'job/registered') {
        const jobId = text(data?.jobId)
        if (jobId === undefined) return
        const state = this.stateFor(session.id)
        state.session = session
        if (state.jobs.has(jobId) || state.jobs.size >= MAX_TRACKED_JOBS) return
        state.jobs.add(jobId)
        // New delegated work: re-arm this batch exactly like a newly catalogued child.
        state.warmupUsed = false
        state.warmupCount = 0
        state.warmupFailed = false
        state.lastWarmupAt = undefined
        state.handled = false
        this.reconcile(session, state)
        return
      }
      if (type === 'job/settled') {
        this.removeJob(session.id, text(data?.jobId))
        return
      }
      if (type === 'turn/start') this.reattachChild(session)
      const state = this.stateFor(session.id)
      state.session = session
      if (type === 'turn/start' || type === 'turn/end') state.turnSeen = true
      if (type === 'turn/start') {
        state.waiting = false
        this.clearTimer(state)
        return
      }
      if (type === 'turn/end') {
        // Every completed turn (including a warmup turn or a natural child report)
        // re-arms the wait timer (TTL minus the keepalive margin) while any child
        // subagent, or any background job on a line that opted in, remains active.
        state.waiting = true
        state.handled = false
        this.reconcile(session, state)
      }
    } catch (error) {
      this.logger?.warn(`kimi-cache-wait: ignored an invalid event: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Forget a settled child run (completed, error, aborted, refusal, max-tokens). */
  settleChild(info: { readonly id?: unknown } | undefined): void {
    this.removeChild(text(info?.id))
  }

  /** Forget a disposed Agent and any parent/child links it owned. */
  disposeAgent(agent: CacheWaitAgent): void {
    const id = text(agent.id)
    if (id === undefined) return
    this.dropState(id)
    this.removeChild(id)
    this.providerBySession.delete(id)
  }

  /** Whether any tracked child or background job still runs for this session. */
  pendingWork(sessionId: string): boolean {
    const state = this.states.get(sessionId)
    return state !== undefined && (state.children.size > 0 || state.jobs.size > 0)
  }

  /** Test/diagnostic view; no mutable state escapes. */
  snapshot(sessionId: string): CacheWaitSnapshot {
    const state = this.states.get(sessionId)
    return {
      waiting: state?.waiting ?? false,
      childCount: state?.children.size ?? 0,
      jobCount: state?.jobs.size ?? 0,
      handled: state?.handled ?? false,
      warmupUsed: state?.warmupUsed ?? false,
      warmupCount: state?.warmupCount ?? 0,
      scheduled: state?.timer !== undefined,
      ...(state?.lastDecision === undefined ? {} : { lastDecision: state.lastDecision }),
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.states.values()) this.clearTimer(state)
    this.states.clear()
    this.parentByChild.clear()
    this.knownParentByChild.clear()
    this.providerBySession.clear()
  }

  private stateFor(sessionId: string): WaitState {
    const existing = this.states.get(sessionId)
    if (existing !== undefined) {
      this.states.delete(sessionId)
      this.states.set(sessionId, existing)
      return existing
    }
    const state: WaitState = {
      children: new Set(),
      jobs: new Set(),
      waiting: false,
      handled: false,
      warmupUsed: false,
      warmupCount: 0,
      warmupFailed: false,
    }
    this.states.set(sessionId, state)
    if (this.states.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.states.keys().next()
      if (oldest.done !== true) this.dropState(oldest.value)
    }
    return state
  }

  private rememberParent(childId: string, parentId: string): void {
    this.knownParentByChild.delete(childId)
    this.knownParentByChild.set(childId, parentId)
    if (this.knownParentByChild.size > MAX_KNOWN_CHILDREN) {
      const oldest = this.knownParentByChild.keys().next()
      if (oldest.done !== true) this.knownParentByChild.delete(oldest.value)
    }
  }

  /**
   * A child Session started a turn: make sure its parent counts it as running again.
   *
   * Two real cases produce a running child the catalog no longer reports:
   * - the parent reuses a settled child through `send_message`, which appends no new
   *   `subagent/catalog` event, so the settle notice left the child untracked;
   * - the host restarted while children ran: they resume on their own, but this
   *   controller starts empty and the idle parent never ends another turn to re-arm.
   *
   * The parent comes from the remembered catalog link, else the child's durable header.
   * A parent this controller has never seen start or end a turn (it started after the
   * parent's last turn) is adopted as waiting: it is idle while its children run, and its
   * next real turn/start clears that again.
   */
  private reattachChild(session: CacheWaitSession): void {
    const childId = session.id
    let parentId = this.knownParentByChild.get(childId)
    if (parentId === undefined) {
      try {
        const header = record(session.header)
        const origin = text(header?.origin)
        if (origin === undefined || origin === 'subagent') parentId = text(header?.parentSession)
      } catch {
        // A header getter that throws is simply no evidence.
      }
    }
    if (parentId === undefined || parentId === childId) return
    const state = this.stateFor(parentId)
    if (state.turnSeen !== true) state.waiting = true
    this.rememberParent(childId, parentId)
    if (state.children.has(childId)) return
    state.children.add(childId)
    this.parentByChild.set(childId, parentId)
    state.warmupUsed = false
    state.warmupCount = 0
    state.warmupFailed = false
    state.lastWarmupAt = undefined
    state.handled = false
    this.reconcile(state.session ?? { id: parentId }, state)
  }

  private dropState(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (state === undefined) return
    this.clearTimer(state)
    for (const child of state.children) this.parentByChild.delete(child)
    this.states.delete(sessionId)
  }

  private removeChild(childId: string | undefined): void {
    if (childId === undefined) return
    const parent = this.parentByChild.get(childId)
    if (parent === undefined) return
    this.parentByChild.delete(childId)
    const state = this.states.get(parent)
    if (state === undefined) return
    // Announced only on the real >0 -> 0 transition: a repeated settle notice for
    // an id that is already gone must not look like a fresh batch finishing.
    const hadWork = state.children.size + state.jobs.size > 0
    state.children.delete(childId)
    if (hadWork && state.children.size === 0 && state.jobs.size === 0) {
      this.clearTimer(state)
      this.notifyWorkSettled(parent)
    }
  }

  /** Forget a settled background job; an unknown id or session is simply ignored. */
  private removeJob(sessionId: string, jobId: string | undefined): void {
    if (jobId === undefined) return
    const state = this.states.get(sessionId)
    if (state === undefined) return
    const hadWork = state.children.size + state.jobs.size > 0
    state.jobs.delete(jobId)
    if (hadWork && state.jobs.size === 0 && state.children.size === 0) {
      this.clearTimer(state)
      this.notifyWorkSettled(sessionId)
    }
  }

  /** Tell the integrator this session's delegation batch just drained. */
  private notifyWorkSettled(sessionId: string): void {
    const notify = this.options.onWorkSettled
    if (notify === undefined) return
    try {
      notify(sessionId)
    } catch (error) {
      this.logger?.warn(`kimi-cache-wait: work-settled hook failed for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private clearTimer(state: WaitState): void {
    if (state.timer === undefined) return
    this.timer.clear(state.timer)
    state.timer = undefined
  }

  private providerForSession(session: CacheWaitSession): string | undefined {
    if (this.kimiSession !== undefined) return this.kimiSession(session) ? 'kimi-code' : undefined
    try {
      const current = text(session.requestHeader?.()?.config?.provider)
      if (current !== undefined) return current
    } catch {
      // Fall through to the latest durable header/activity evidence.
    }
    const latest = this.providerBySession.get(session.id)
    if (latest !== undefined) return latest
    // No live header (e.g. a parent adopted after a host restart): the persisted activity
    // store that saw this session most recently names its line. Kimi wins a tie, as before.
    let best: { provider: string; at: number } | undefined
    for (const provider of WAIT_PROVIDER_CANDIDATES) {
      let at: number | undefined
      try {
        at = this.activity(session.id, provider)?.lastActiveAt
      } catch {
        at = undefined
      }
      if (at === undefined || !Number.isFinite(at)) continue
      if (best === undefined || at > best.at) best = { provider, at }
    }
    return best?.provider
  }

  private isWarmupEnabled(): boolean {
    try {
      return this.warmup() !== false
    } catch {
      return true
    }
  }

  private reconcile(session: CacheWaitSession, state: WaitState): void {
    this.clearTimer(state)
    if (this.disposed || !state.waiting || state.handled) return
    if (state.children.size === 0 && state.jobs.size === 0) return
    const provider = this.providerForSession(session)
    if (provider === undefined) return
    // Deployment overrides are keyed by the line id its adapter reads (e.g. claude), while
    // the session carries the route id (claude-subscription): honour both spellings.
    const cachePolicy = promptCachePolicyOf(provider, this.options.overrides?.[provider] ?? this.options.overrides?.[promptCachePolicyKey(provider)])
    if (!cachePolicy.waitWarmup || cachePolicy.ttlMs === undefined) return
    // Background jobs count as delegated work only on a line that opted in.
    const jobCount = cachePolicy.waitJobs === true ? state.jobs.size : 0
    if (state.children.size === 0 && jobCount === 0) return
    const activity = this.activity(session.id, provider)
    // Tier gating: a session whose last request wrote another cache lifetime is not on
    // this policy's tier. The timer was already cleared above, so nothing stays armed.
    if (activity?.ttlMs !== undefined && activity.ttlMs !== cachePolicy.ttlMs) return
    if (activity === undefined && state.lastWarmupAt === undefined) return
    const effectiveLastActiveAt = Math.max(
      activity?.lastActiveAt ?? -Infinity,
      state.lastWarmupAt ?? -Infinity,
    )
    if (!Number.isFinite(effectiveLastActiveAt)) return
    const now = this.now()
    const computedDecisionMs = cacheWaitDecisionMs(cachePolicy.ttlMs)
    if (computedDecisionMs === undefined) {
      // No room for the margin: schedule nothing at all, and say so once per provider.
      if (!SHORT_TTL_WARNED.has(provider)) {
        SHORT_TTL_WARNED.add(provider)
        this.logger?.warn(`kimi-cache-wait: ${provider} enables waitWarmup with ttlMs ${cachePolicy.ttlMs}, which leaves no room for the ${CACHE_WAIT_MARGIN_MS} ms keepalive margin; no keepalive is scheduled`)
      }
      return
    }
    const decisionMs = this.decisionMs ?? computedDecisionMs
    const action = evaluateCacheWait({
      waiting: state.waiting,
      hasChildren: state.children.size > 0 || jobCount > 0,
      now,
      lastActiveAt: effectiveLastActiveAt,
      totalTokens: activity?.totalTokens,
      warmupEnabled: this.isWarmupEnabled(),
      warmupFailed: state.warmupFailed,
      decisionMs,
      ttlMs: cachePolicy.ttlMs,
      minWarmupTokens: this.minWarmupTokens,
    })
    if (action.kind === 'none') return
    if (action.kind === 'schedule') {
      state.timer = this.timer.set(() => {
        state.timer = undefined
        this.reconcile(session, state)
      }, action.delayMs)
      return
    }
    state.handled = true
    state.lastDecision = action.kind
    if (action.kind === 'cold') return

    state.warmupUsed = true
    const keepalive = this.options.keepalive
    if (keepalive !== undefined && promptCachePolicyKey(provider) === 'claude') {
      void keepalive(session.id, provider).then(handled => {
        if (this.disposed || !state.waiting || (state.children.size === 0 && state.jobs.size === 0)) return
        if (handled) {
          state.lastWarmupAt = this.now()
          state.warmupCount += 1
          state.handled = false
          this.logger?.info?.(`kimi-cache-wait: cache touch succeeded for session ${session.id}`)
          // A direct provider touch creates no Session turn/end event to re-arm us.
          this.reconcile(session, state)
          return
        }
        this.queueWarmup(session, state)
      }).catch(error => {
        if (this.disposed || !state.waiting || (state.children.size === 0 && state.jobs.size === 0)) return
        this.logger?.warn(`kimi-cache-wait: cache touch failed for session ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
        this.queueWarmup(session, state)
      })
      return
    }
    this.queueWarmup(session, state)
  }

  private queueWarmup(session: CacheWaitSession, state: WaitState): void {
    state.lastWarmupAt = this.now()
    try {
      const agent = this.agents?.get(session.id)
      if (agent?.steer === undefined) throw new Error('the parent Agent is not available for warmup')
      agent.steer(createCacheWaitWarmupMessage())
      state.warmupCount += 1
      this.logger?.info?.(`kimi-cache-wait: queued keepalive warmup #${state.warmupCount} for session ${session.id}`)
    } catch (error) {
      // A failed steer is terminal for this delegation batch; the next real
      // turn performs the ordinary cold recovery instead of spinning here.
      state.warmupFailed = true
      this.logger?.warn(`kimi-cache-wait: warmup skipped for session ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export interface KimiCacheWaitContext {
  on?(event: string, listener: (first: any, second?: any) => void): unknown
  get?(name: string): unknown
  readonly agents?: CacheWaitAgents
  readonly logger?: CacheWaitLogger
}

/** Install the host listener. Older hosts without the event bus remain inert. */
export function installKimiCacheWait(
  ctx: KimiCacheWaitContext,
  options: CacheWaitOptions = {},
): (() => void) | undefined {
  if (typeof ctx.on !== 'function') return undefined
  const agents = options.agents ?? agentRegistry(ctx)
  const controller = new KimiCacheWaitController({ ...options, agents })
  try {
    options.onController?.(controller)
  } catch {
    // A faulty integrator hook must not keep the keepalive from mounting.
  }
  const disposers = [
    ctx.on('session/event', (session: CacheWaitSession, event: CacheWaitEvent) => controller.observe(session, event)),
    ctx.on('subagent/end', (info: { readonly id?: unknown }) => controller.settleChild(info)),
    ctx.on('agent/disposed', ({ agent }: { agent: CacheWaitAgent }) => controller.disposeAgent(agent)),
  ]
  return () => {
    controller.dispose()
    for (const handle of disposers) {
      if (typeof handle === 'function') (handle as () => void)()
      else (handle as { dispose?: () => void } | null | undefined)?.dispose?.()
    }
  }
}
