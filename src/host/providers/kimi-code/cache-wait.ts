import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import type { KimiIdleWarmup } from './idle-warmup.ts'
import { CACHE_TTL_MS, sessionLastActiveAt } from './cache-hint.ts'
import { cacheActivityAt, sessionCacheState } from './session-cache-state.ts'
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
/** Persisted diagnostic rows stay bounded even when a host reports many ids. */
const MAX_DIAGNOSTIC_IDS = 32
const MAX_DIAGNOSTIC_ID_LENGTH = 128
/**
 * Providers whose activity store can name a parent's line when its request header is gone
 * (e.g. after a host restart). Order breaks ties; kimi-code stays first for compatibility.
 */
const WAIT_PROVIDER_CANDIDATES = ['kimi-code', 'claude-subscription', 'claude-api', 'qoder', 'minimax-code'] as const

export interface CacheWaitSession {
  readonly id: string
  requestHeader?(): { readonly config?: { readonly provider?: unknown; readonly model?: unknown } | undefined } | undefined
  /** Durable Session header; a child carries its parent's id here (newer hosts only). */
  readonly header?: { readonly parentSession?: unknown; readonly origin?: unknown } | undefined
}

export interface CacheWaitEvent {
  readonly type?: unknown
  readonly data?: unknown
}

export interface CacheWaitAgent {
  readonly id?: unknown
  /** Live Agent state; only `running` proves that a local child still executes a turn. */
  readonly status?: unknown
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

/** Host-verified child rows. `unknown` rows cannot prove either state and never authorize a warmup. */
export interface CacheWaitAuthoritativeChildren {
  readonly active: readonly string[]
  readonly inactive: readonly string[]
  readonly unknown: readonly string[]
  /** False when a catalog branch was unreadable, so absent tracked ids must be preserved. */
  readonly complete: boolean
}

/** One authoritative read; an omitted source means that source could not be verified. */
export interface CacheWaitAuthoritativeWork {
  readonly children?: CacheWaitAuthoritativeChildren
  readonly jobs?: readonly string[]
}

export type CacheWaitWorkReader = (sessionId: string) => Promise<CacheWaitAuthoritativeWork>

export interface CacheWaitLogger {
  info?(message: string): void
  warn(message: string): void
}

export interface CacheWaitFallbackPolicy {
  readonly ttlMs: number
  readonly warmupMs?: number
  readonly waitJobs?: boolean
}

export interface CacheWaitOptions {
  readonly idle?: KimiIdleWarmup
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
  /**
   * Host-authoritative pending-work read. A timer and a synthetic warmup are only
   * allowed after this read still proves that delegated work is running.
   */
  readonly authoritativeWork?: CacheWaitWorkReader
  /** In-process work not represented by host children yet (for example, the gap between swarm waves). */
  readonly externalWork?: (sessionId: string) => boolean
  /** Provider-specific cache touch. True consumes the event; false falls back to steer. */
  readonly keepalive?: (sessionId: string, provider: string) => Promise<boolean>
  /**
   * Optional dynamic wait-policy fallback for lines without a built-in `waitWarmup: true`
   * entry (e.g. OpenAI GPT-5.6+/6 30m, Gemini 1h, built-in DSH lines, multi-provider gateways).
   * Ignored when an explicit deployment override disables `waitWarmup` or sets `mode: 'none'`.
   */
  readonly resolveFallbackWaitPolicy?: (
    session: CacheWaitSession,
    provider: string,
    model?: string,
  ) => CacheWaitFallbackPolicy | undefined
  readonly now?: () => number
  readonly timer?: CacheWaitTimer
  readonly agents?: CacheWaitAgents
  readonly activity?: (sessionId: string, provider?: string, model?: string) => CacheWaitActivity | undefined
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
  /** Tracked ids the latest authoritative read could not classify. */
  readonly unverifiedChildren: Set<string>
  readonly unverifiedJobs: Set<string>
  waiting: boolean
  handled: boolean
  warmupUsed: boolean
  warmupCount: number
  warmupFailed: boolean
  lastWarmupAt?: number
  timer?: unknown
  /** Stable diagnostic id; the timer implementation's handle may not be serializable. */
  timerId?: number
  nextDecisionAt?: number
  lastActiveAt?: number
  provider?: string
  /** Invalidates an authoritative read that was in flight while state changed. */
  revision: number
  authorityPending: boolean
  lastSettledReason?: 'event' | 'reconciled'
  lastDecision?: 'cold' | 'warmup'
  /** The latest Session object seen for this parent; reconcile reads its live header. */
  session?: CacheWaitSession
  /** Whether this controller has seen the Session start or end a turn since it started. */
  turnSeen?: boolean
}

export interface CacheWaitSnapshot {
  readonly sessionId: string
  readonly waiting: boolean
  readonly childCount: number
  readonly jobCount: number
  readonly children: readonly string[]
  readonly jobs: readonly string[]
  readonly unverifiedChildCount: number
  readonly unverifiedJobCount: number
  readonly handled: boolean
  readonly warmupUsed: boolean
  readonly warmupCount: number
  readonly scheduled: boolean
  readonly authorityPending: boolean
  readonly revision: number
  readonly provider?: string
  readonly lastActiveAt?: number
  readonly nextDecisionAt?: number
  readonly timerId?: number
  readonly lastSettledReason?: 'event' | 'reconciled'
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

function diagnosticIds(ids: ReadonlySet<string>): string[] {
  return [...ids].slice(0, MAX_DIAGNOSTIC_IDS).map(id => id.slice(0, MAX_DIAGNOSTIC_ID_LENGTH))
}

export function defaultTimer(): CacheWaitTimer {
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
  const memory = sessionLastActiveAt(sessionId)
  const lastActiveAt = durable ? cacheActivityAt(durable, memory) : memory
  if (lastActiveAt === undefined) return undefined
  return { lastActiveAt, totalTokens: durable?.totalTokens }
}

export function agentRegistry(ctx: {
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
  private readonly modelBySession = new Map<string, string>()
  private readonly now: () => number
  private readonly timer: CacheWaitTimer
  private readonly agents?: CacheWaitAgents
  private readonly activity: (sessionId: string, provider?: string, model?: string) => CacheWaitActivity | undefined
  private readonly kimiSession?: (session: CacheWaitSession) => boolean
  private readonly warmup: () => boolean
  private readonly logger?: CacheWaitLogger
  private readonly decisionMs?: number
  private readonly minWarmupTokens: number
  private readonly authoritativeWork?: CacheWaitWorkReader
  private readonly externalWork?: (sessionId: string) => boolean
  private nextTimerId = 0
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
    this.authoritativeWork = options.authoritativeWork
    this.externalWork = options.externalWork
  }

  /** Observe one durable Session event. */
  observe(session: CacheWaitSession, event: CacheWaitEvent): void {
    if (this.disposed) return
    try {
      const type = text(event.type)
      if (type === undefined) return
      if (type.startsWith('compaction/')) this.options.idle?.cancel(session.id, 'compaction')
      else if (type === 'turn/start' || type === 'request/header' || type === 'user/message'
        || type === 'system/message' || type === 'developer/message' || type === 'session/disposed') {
        this.options.idle?.cancel(session.id, 'changed')
      } else if (type === 'subagent/catalog' || type === 'job/registered') {
        this.options.idle?.cancel(session.id, 'work')
      }
      const data = record(event.data)
      if (type === 'request/header') {
        const cfg = record(record(data?.header)?.config)
        const provider = text(cfg?.provider)
        const model = text(cfg?.model)
        if (provider !== undefined) this.rememberSessionField(this.providerBySession, session.id, provider)
        if (model !== undefined) this.rememberSessionField(this.modelBySession, session.id, model)
        return
      }
      if (type === 'subagent/catalog') {
        const childId = text(data?.childId)
        if (childId === undefined || childId === session.id) return
        const state = this.stateFor(session.id)
        state.session = session
        this.bump(state)
        this.trackChild(state, session.id, childId)
        this.requestReconcile(session, state)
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
        this.bump(state)
        this.trackJob(state, jobId)
        this.requestReconcile(session, state)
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
        this.bump(state)
        state.waiting = false
        this.clearTimer(state)
        return
      }
      if (type === 'turn/end') {
        this.options.idle?.end(session, this.pendingWork(session.id))
        // Every completed turn (including a warmup turn or a natural child report)
        // re-arms the wait timer (TTL minus the keepalive margin) while any child
        // subagent, or any background job on a line that opted in, remains active.
        state.waiting = true
        state.handled = false
        this.bump(state)
        this.requestReconcile(session, state)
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
    this.options.idle?.cancel(id, 'changed')
    this.dropState(id)
    this.removeChild(id)
    this.providerBySession.delete(id)
    this.modelBySession.delete(id)
  }

  private hasExternalWork(sessionId: string): boolean {
    try { return this.externalWork?.(sessionId) === true } catch { return false }
  }

  private hasAnyWork(sessionId: string, state: WaitState): boolean {
    return state.children.size > 0 || state.jobs.size > 0 || this.hasExternalWork(sessionId)
  }

  /** Whether any tracked child, background job, or external queue still runs for this session. */
  pendingWork(sessionId: string): boolean {
    if (this.hasExternalWork(sessionId)) return true
    const state = this.states.get(sessionId)
    return state !== undefined && (state.children.size > 0 || state.jobs.size > 0)
  }

  /** Re-evaluate a session after an in-process owner reports that its work changed. */
  refreshExternalWork(sessionId: string): void {
    if (this.disposed) return
    const state = this.states.get(sessionId)
    if (state === undefined) return
    this.bump(state)
    if (this.hasAnyWork(sessionId, state)) {
      if (state.waiting && !state.handled) this.requestReconcile(state.session ?? { id: sessionId }, state)
      return
    }
    this.drainIfIdle(state, sessionId, true, 'event')
  }

  /** Test/diagnostic view; no mutable state escapes. */
  snapshot(sessionId: string): CacheWaitSnapshot {
    const state = this.states.get(sessionId)
    return {
      sessionId,
      waiting: state?.waiting ?? false,
      childCount: state?.children.size ?? 0,
      jobCount: state?.jobs.size ?? 0,
      children: [...state?.children ?? []],
      jobs: [...state?.jobs ?? []],
      unverifiedChildCount: state?.unverifiedChildren.size ?? 0,
      unverifiedJobCount: state?.unverifiedJobs.size ?? 0,
      handled: state?.handled ?? false,
      warmupUsed: state?.warmupUsed ?? false,
      warmupCount: state?.warmupCount ?? 0,
      scheduled: state?.timer !== undefined,
      authorityPending: state?.authorityPending ?? false,
      revision: state?.revision ?? 0,
      ...(state?.provider === undefined ? {} : { provider: state.provider }),
      ...(state?.lastActiveAt === undefined ? {} : { lastActiveAt: state.lastActiveAt }),
      ...(state?.nextDecisionAt === undefined ? {} : { nextDecisionAt: state.nextDecisionAt }),
      ...(state?.timerId === undefined ? {} : { timerId: state.timerId }),
      ...(state?.lastSettledReason === undefined ? {} : { lastSettledReason: state.lastSettledReason }),
      ...(state?.lastDecision === undefined ? {} : { lastDecision: state.lastDecision }),
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.options.idle?.dispose()
    this.disposed = true
    for (const state of this.states.values()) this.clearTimer(state)
    this.states.clear()
    this.parentByChild.clear()
    this.knownParentByChild.clear()
    this.providerBySession.clear()
    this.modelBySession.clear()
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
      unverifiedChildren: new Set(),
      unverifiedJobs: new Set(),
      waiting: false,
      handled: false,
      warmupUsed: false,
      warmupCount: 0,
      warmupFailed: false,
      revision: 0,
      authorityPending: false,
    }
    this.states.set(sessionId, state)
    if (this.states.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.states.keys().next()
      if (oldest.done !== true) this.dropState(oldest.value)
    }
    return state
  }

  private rememberSessionField(map: Map<string, string>, sessionId: string, value: string): void {
    map.delete(sessionId)
    map.set(sessionId, value)
    if (map.size > MAX_TRACKED_SESSIONS) {
      const oldest = map.keys().next()
      if (oldest.done !== true) map.delete(oldest.value)
    }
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
   * A child Session started a turn: make sure its parent counts it as running again. Two real cases
   * `send_message`, which appends no new `subagent/catalog` event, so the settle notice left the child
   * untracked.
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
    this.bump(state)
    this.rememberParent(childId, parentId)
    this.trackChild(state, parentId, childId)
    this.requestReconcile(state.session ?? { id: parentId }, state)
  }

  private dropState(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (state === undefined) return
    this.clearTimer(state)
    for (const child of state.children) this.parentByChild.delete(child)
    this.states.delete(sessionId)
  }

  private bump(state: WaitState): void {
    state.revision += 1
    state.authorityPending = false
  }

  private resetBatch(state: WaitState): void {
    state.warmupUsed = false
    state.warmupCount = 0
    state.warmupFailed = false
    state.lastWarmupAt = undefined
    state.handled = false
  }

  private trackChild(state: WaitState, parentId: string, childId: string): void {
    const isNew = !state.children.has(childId)
    state.children.add(childId)
    state.unverifiedChildren.delete(childId)
    this.parentByChild.set(childId, parentId)
    this.rememberParent(childId, parentId)
    if (isNew) this.resetBatch(state)
  }

  private trackJob(state: WaitState, jobId: string): void {
    const isNew = !state.jobs.has(jobId)
    state.jobs.add(jobId)
    state.unverifiedJobs.delete(jobId)
    if (isNew) this.resetBatch(state)
  }

  private untrackChild(state: WaitState, parentId: string, childId: string): void {
    state.children.delete(childId)
    state.unverifiedChildren.delete(childId)
    if (this.parentByChild.get(childId) === parentId) this.parentByChild.delete(childId)
  }

  private untrackJob(state: WaitState, jobId: string): void {
    state.jobs.delete(jobId)
    state.unverifiedJobs.delete(jobId)
  }

  private removeChild(childId: string | undefined): void {
    if (childId === undefined) return
    this.parentByChild.delete(childId)
    // A settle is authoritative even when its reverse index was lost: search every
    // state, and always clear a timer left on an already-empty state.
    for (const [sessionId, state] of this.states) {
      const hadWork = state.children.size + state.jobs.size > 0
      const authorityPending = state.authorityPending
      const removed = state.children.delete(childId)
      state.unverifiedChildren.delete(childId)
      if (removed) this.bump(state)
      this.drainIfIdle(state, sessionId, hadWork && removed, 'event')
      if (removed && authorityPending && state.waiting && this.hasAnyWork(sessionId, state)) {
        this.requestReconcile(state.session ?? { id: sessionId }, state)
      }
    }
  }

  /** Forget a settled background job, wherever its owner state currently lives. */
  private removeJob(_sessionId: string, jobId: string | undefined): void {
    if (jobId === undefined) return
    for (const [sessionId, state] of this.states) {
      const hadWork = state.children.size + state.jobs.size > 0
      const authorityPending = state.authorityPending
      const removed = state.jobs.delete(jobId)
      state.unverifiedJobs.delete(jobId)
      if (removed) this.bump(state)
      this.drainIfIdle(state, sessionId, hadWork && removed, 'event')
      if (removed && authorityPending && state.waiting && this.hasAnyWork(sessionId, state)) {
        this.requestReconcile(state.session ?? { id: sessionId }, state)
      }
    }
  }

  private drainIfIdle(
    state: WaitState,
    sessionId: string,
    transitioned: boolean,
    reason: 'event' | 'reconciled',
  ): void {
    if (this.hasAnyWork(sessionId, state)) return
    this.clearTimer(state)
    if (!transitioned) return
    state.lastSettledReason = reason
    this.diagnostic('cancelled', sessionId, state)
    this.notifyWorkSettled(sessionId)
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
    if (state.timer !== undefined) this.timer.clear(state.timer)
    state.timer = undefined
    state.timerId = undefined
    state.nextDecisionAt = undefined
  }

  private modelForSession(session: CacheWaitSession): string | undefined {
    try {
      const current = text(session.requestHeader?.()?.config?.model)
      if (current !== undefined) return current
    } catch {
      // Fall through to durable header event memory.
    }
    return this.modelBySession.get(session.id)
  }

  private effectiveWaitPolicy(
    session: CacheWaitSession,
    provider: string,
  ): { readonly ttlMs: number; readonly warmupMs?: number; readonly waitJobs: boolean } | undefined {
    const override = this.options.overrides?.[provider] ?? this.options.overrides?.[promptCachePolicyKey(provider)]
    if (override?.waitWarmup === false || override?.mode === 'none') return undefined
    const cachePolicy = promptCachePolicyOf(provider, override)
    if (cachePolicy.waitWarmup && cachePolicy.ttlMs !== undefined) {
      return {
        ttlMs: cachePolicy.ttlMs,
        ...(cachePolicy.warmupMs === undefined ? {} : { warmupMs: cachePolicy.warmupMs }),
        waitJobs: cachePolicy.waitJobs === true,
      }
    }
    const fallback = this.options.resolveFallbackWaitPolicy?.(session, provider, this.modelForSession(session))
    if (fallback === undefined || !Number.isFinite(fallback.ttlMs) || fallback.ttlMs <= CACHE_WAIT_MARGIN_MS) {
      return undefined
    }
    return {
      ttlMs: Math.floor(fallback.ttlMs),
      ...(fallback.warmupMs === undefined ? {} : { warmupMs: Math.floor(fallback.warmupMs) }),
      waitJobs: fallback.waitJobs !== false,
    }
  }

  private hasPolicyVerifiedWork(session: CacheWaitSession, state: WaitState): boolean {
    const provider = this.providerForSession(session)
    if (provider === undefined) return false
    const waitPolicy = this.effectiveWaitPolicy(session, provider)
    if (waitPolicy === undefined) return false
    if (this.hasExternalWork(session.id)) return true
    const childCount = state.children.size - state.unverifiedChildren.size
    const jobCount = waitPolicy.waitJobs ? state.jobs.size - state.unverifiedJobs.size : 0
    return childCount > 0 || jobCount > 0
  }

  private isCurrent(sessionId: string, state: WaitState, revision: number): boolean {
    return !this.disposed
      && this.states.get(sessionId) === state
      && state.revision === revision
      && state.waiting
  }

  private requestReconcile(session: CacheWaitSession, state: WaitState): void {
    this.requestAuthoritative(session, state, false)
  }

  /** Re-check the host before falling back from a provider cache touch to a steer. */
  private requestWarmup(session: CacheWaitSession, state: WaitState): void {
    this.requestAuthoritative(session, state, true)
  }

  private requestAuthoritative(session: CacheWaitSession, state: WaitState, queueWarmup: boolean): void {
    this.clearTimer(state)
    if (this.disposed || !state.waiting) return
    if (!queueWarmup && state.handled) return
    if (!this.hasAnyWork(session.id, state)) return
    const read = this.authoritativeWork
    if (read === undefined) {
      if (queueWarmup) this.queueWarmup(session, state)
      else this.reconcile(session, state)
      return
    }
    const revision = state.revision
    state.authorityPending = true
    let pending: Promise<CacheWaitAuthoritativeWork>
    try {
      pending = read(session.id)
    } catch (error) {
      this.authorityUnavailable(session.id, state, revision, error)
      return
    }
    void Promise.resolve(pending).then(work => {
      if (!this.isCurrent(session.id, state, revision)) return
      state.authorityPending = false
      this.applyAuthoritativeWork(session.id, state, work)
      if (!this.hasAnyWork(session.id, state)) return
      if (!this.hasPolicyVerifiedWork(session, state)) {
        this.diagnostic('unverified', session.id, state)
        return
      }
      if (queueWarmup) this.queueWarmup(session, state)
      else this.reconcile(session, state)
    }).catch(error => this.authorityUnavailable(session.id, state, revision, error))
  }

  private authorityUnavailable(sessionId: string, state: WaitState, revision: number, error: unknown): void {
    if (!this.isCurrent(sessionId, state, revision)) return
    state.authorityPending = false
    for (const childId of state.children) state.unverifiedChildren.add(childId)
    for (const jobId of state.jobs) state.unverifiedJobs.add(jobId)
    this.diagnostic('authority-unavailable', sessionId, state)
    // The error text may contain host paths or service payloads; keep only its type.
    this.logger?.warn(`kimi-cache-wait: authoritative pending-work read failed (${error instanceof Error ? error.name : typeof error}); no keepalive scheduled`)
  }

  private applyAuthoritativeWork(
    sessionId: string,
    state: WaitState,
    work: CacheWaitAuthoritativeWork,
  ): void {
    const hadWork = state.children.size + state.jobs.size > 0
    const children = work.children
    if (children === undefined) {
      for (const childId of state.children) state.unverifiedChildren.add(childId)
    } else {
      const seen = new Set<string>()
      for (const childId of children.active) {
        seen.add(childId)
        this.trackChild(state, sessionId, childId)
      }
      for (const childId of children.inactive) {
        seen.add(childId)
        this.untrackChild(state, sessionId, childId)
      }
      for (const childId of children.unknown) {
        seen.add(childId)
        this.trackChild(state, sessionId, childId)
        state.unverifiedChildren.add(childId)
      }
      for (const childId of [...state.children]) {
        if (seen.has(childId)) continue
        if (children.complete) this.untrackChild(state, sessionId, childId)
        else state.unverifiedChildren.add(childId)
      }
    }

    const jobs = work.jobs
    if (jobs === undefined) {
      for (const jobId of state.jobs) state.unverifiedJobs.add(jobId)
    } else {
      const active = new Set(jobs.slice(0, MAX_TRACKED_JOBS))
      for (const jobId of [...state.jobs]) if (!active.has(jobId)) this.untrackJob(state, jobId)
      for (const jobId of active) this.trackJob(state, jobId)
      state.unverifiedJobs.clear()
    }
    this.drainIfIdle(state, sessionId, hadWork, 'reconciled')
  }

  private diagnostic(action: string, sessionId: string, state: WaitState): void {
    const info = this.logger?.info
    if (info === undefined) return
    try {
      info(`kimi-cache-wait: ${JSON.stringify({
        action,
        sessionId,
        provider: state.provider ?? null,
        childCount: state.children.size,
        jobCount: state.jobs.size,
        children: diagnosticIds(state.children),
        jobs: diagnosticIds(state.jobs),
        unverifiedChildren: diagnosticIds(state.unverifiedChildren),
        unverifiedJobs: diagnosticIds(state.unverifiedJobs),
        lastActiveAt: state.lastActiveAt ?? null,
        nextDecisionAt: state.nextDecisionAt ?? null,
        timerId: state.timerId ?? null,
        revision: state.revision,
      })}`)
    } catch {
      // Diagnostics must never affect scheduling or delivery.
    }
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
    if (!this.hasAnyWork(session.id, state)) return
    const provider = this.providerForSession(session)
    if (provider === undefined) return
    state.provider = provider
    const waitPolicy = this.effectiveWaitPolicy(session, provider)
    if (waitPolicy === undefined) return
    // Background jobs count as delegated work only on a line that opted in.
    const childCount = state.children.size - state.unverifiedChildren.size
    const jobCount = waitPolicy.waitJobs ? state.jobs.size - state.unverifiedJobs.size : 0
    const external = this.hasExternalWork(session.id)
    if (childCount === 0 && jobCount === 0 && !external) return
    const activity = this.activity(session.id, provider, this.modelForSession(session))
    // Tier gating: a session whose last request wrote another cache lifetime is not on
    // this policy's tier. The timer was already cleared above, so nothing stays armed.
    if (activity?.ttlMs !== undefined && activity.ttlMs !== waitPolicy.ttlMs) return
    if (activity === undefined && state.lastWarmupAt === undefined) return
    const effectiveLastActiveAt = Math.max(
      activity?.lastActiveAt ?? -Infinity,
      state.lastWarmupAt ?? -Infinity,
    )
    if (!Number.isFinite(effectiveLastActiveAt)) return
    state.lastActiveAt = effectiveLastActiveAt
    const now = this.now()
    const computedDecisionMs = waitPolicy.warmupMs ?? cacheWaitDecisionMs(waitPolicy.ttlMs)
    if (computedDecisionMs === undefined || computedDecisionMs > waitPolicy.ttlMs - CACHE_WAIT_MARGIN_MS) {
      // No room for the margin: schedule nothing at all, and say so once per provider.
      if (!SHORT_TTL_WARNED.has(provider)) {
        SHORT_TTL_WARNED.add(provider)
        this.logger?.warn(`kimi-cache-wait: ${provider} enables waitWarmup with ttlMs ${waitPolicy.ttlMs}, which leaves no room for the ${CACHE_WAIT_MARGIN_MS} ms keepalive margin; no keepalive is scheduled`)
      }
      return
    }
    const decisionMs = this.decisionMs ?? computedDecisionMs
    const action = evaluateCacheWait({
      waiting: state.waiting,
      hasChildren: childCount > 0 || jobCount > 0 || external,
      now,
      lastActiveAt: effectiveLastActiveAt,
      totalTokens: activity?.totalTokens,
      warmupEnabled: this.isWarmupEnabled(),
      warmupFailed: state.warmupFailed,
      decisionMs,
      ttlMs: waitPolicy.ttlMs,
      minWarmupTokens: this.minWarmupTokens,
    })
    if (action.kind === 'none') return
    if (action.kind === 'schedule') {
      const timerId = ++this.nextTimerId
      state.timerId = timerId
      state.nextDecisionAt = now + action.delayMs
      state.timer = this.timer.set(() => {
        if (state.timerId !== timerId) return
        state.timer = undefined
        state.timerId = undefined
        state.nextDecisionAt = undefined
        // The deadline is another authoritative boundary: work may have ended
        // without an observed settle event since this timer was armed.
        this.requestReconcile(session, state)
      }, action.delayMs)
      this.diagnostic('schedule', session.id, state)
      return
    }
    state.handled = true
    state.lastDecision = action.kind
    if (action.kind === 'cold') return

    state.warmupUsed = true
    const keepalive = this.options.keepalive
    if (keepalive !== undefined && promptCachePolicyKey(provider) === 'claude') {
      const revision = state.revision
      void keepalive(session.id, provider).then(handled => {
        if (!this.isCurrent(session.id, state, revision)) return
        if (handled) {
          state.lastWarmupAt = this.now()
          state.warmupCount += 1
          state.handled = false
          this.logger?.info?.(`kimi-cache-wait: cache touch succeeded for session ${session.id}`)
          // A direct provider touch creates no Session turn/end event to re-arm us.
          this.requestReconcile(session, state)
          return
        }
        this.requestWarmup(session, state)
      }).catch(error => {
        if (!this.isCurrent(session.id, state, revision)) return
        this.logger?.warn(`kimi-cache-wait: cache touch failed for session ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
        this.requestWarmup(session, state)
      })
      return
    }
    this.queueWarmup(session, state)
  }

  private queueWarmup(session: CacheWaitSession, state: WaitState): void {
    state.lastWarmupAt = this.now()
    this.diagnostic('warmup', session.id, state)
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
      this.diagnostic('warmup-failed', session.id, state)
      this.logger?.warn(`kimi-cache-wait: warmup skipped for session ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export interface KimiCacheWaitContext {
  on?(event: string, listener: (first: any, second?: any) => void): unknown
  get?(name: string): unknown
  readonly agents?: CacheWaitAgents
  readonly jobs?: unknown
  readonly subagents?: unknown
  readonly logger?: CacheWaitLogger
}

function hostService(ctx: KimiCacheWaitContext, name: string): unknown {
  try {
    return ctx.get?.(name) ?? (ctx as unknown as Record<string, unknown>)[name]
  } catch {
    return undefined
  }
}

/**
 * Build the optional host-authoritative pending-work reader from the services
 * every supported DSH generation exposes. Missing or failing sources stay
 * `undefined`, which the controller treats as unverified rather than empty.
 */
export function createCacheWaitWorkReader(ctx: KimiCacheWaitContext, pendingWork?: (sessionId: string) => boolean): CacheWaitWorkReader | undefined {
  const jobs = record(hostService(ctx, 'jobs'))
  const subagents = record(hostService(ctx, 'subagents'))
  const listJobs = jobs?.list
  const listDescendants = subagents?.listDescendants
  if (typeof listJobs !== 'function' && typeof listDescendants !== 'function' && pendingWork === undefined) return undefined
  const agents = agentRegistry(ctx)

  return async (sessionId: string): Promise<CacheWaitAuthoritativeWork> => {
    const work: { children?: CacheWaitAuthoritativeChildren; jobs?: readonly string[] } = {}

    if (typeof listDescendants === 'function') {
      try {
        const rows = await (listDescendants as (rootSessionId: string) => Promise<unknown>).call(subagents, sessionId)
        if (!Array.isArray(rows)) throw new Error('subagent listing was not an array')
        const active: string[] = []
        const inactive: string[] = []
        const unknown: string[] = []
        let complete = true
        for (const value of rows) {
          const row = record(value)
          const id = text(row?.id)
          if (id === undefined) {
            complete = false
            continue
          }
          const kind = text(row?.kind)
          const mode = text(row?.mode)
          if (kind === 'diagnostic') {
            complete = false
            unknown.push(id)
            continue
          }
          if (kind !== 'child' || mode === 'external') {
            if (kind !== 'child') complete = false
            unknown.push(id)
            continue
          }
          if (agents === undefined) {
            unknown.push(id)
            continue
          }
          let status: string | undefined
          try {
            const agent = agents.get(id)
            status = agent === undefined ? 'idle' : text(agent.status)
          } catch {
            status = undefined
          }
          if (status === 'running') active.push(id)
          else if (status === 'idle') inactive.push(id)
          else unknown.push(id)
        }
        work.children = { active, inactive, unknown, complete }
      } catch {
        // An unreadable catalog is unknown evidence, never proof that work ended.
      }
    }

    if (typeof listJobs === 'function') {
      try {
        const views = (listJobs as (caller?: string) => unknown).call(jobs, sessionId)
        if (!Array.isArray(views)) throw new Error('job listing was not an array')
        const active = new Set<string>()
        let valid = true
        for (const value of views) {
          const view = record(value)
          const id = text(view?.id)
          if (id === undefined) {
            valid = false
            break
          }
          if (text(view?.owner) !== sessionId) continue
          const status = text(view?.status)
          if (status === 'running' || status === 'stopping') active.add(id)
        }
        if (valid) work.jobs = [...active]
      } catch {
        // Keep the event-tracked job set, but do not treat it as verified.
      }
    }

    try {
      if (pendingWork?.(sessionId) === true) {
        work.children = {
          active: [...(work.children?.active ?? []), `external-queue:${sessionId}`],
          inactive: work.children?.inactive ?? [],
          unknown: work.children?.unknown ?? [],
          complete: work.children?.complete ?? false,
        }
      }
    } catch {
      // A failing in-process source is unknown work; do not claim the host is idle.
      work.children = {
        active: work.children?.active ?? [],
        inactive: work.children?.inactive ?? [],
        unknown: [...(work.children?.unknown ?? []), `external-queue:${sessionId}`],
        complete: false,
      }
    }
    return work
  }
}

/** Install the host listener. Older hosts without the event bus remain inert. */
export function installKimiCacheWait(
  ctx: KimiCacheWaitContext,
  options: CacheWaitOptions = {},
): (() => void) | undefined {
  if (typeof ctx.on !== 'function') return undefined
  const agents = options.agents ?? agentRegistry(ctx)
  const logger = options.logger ?? ctx.logger
  // Production never falls back to event-only proof: without a host reader,
  // tracked ids stay unverified and therefore cannot authorize a real request.
  const authoritativeWork = options.authoritativeWork
    ?? createCacheWaitWorkReader(ctx)
    ?? (async (): Promise<CacheWaitAuthoritativeWork> => ({}))
  const controller = new KimiCacheWaitController({
    ...options,
    agents,
    ...(logger === undefined ? {} : { logger }),
    ...(authoritativeWork === undefined ? {} : { authoritativeWork }),
  })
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
