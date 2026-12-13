/**
 * One-shot "compact when this turn ends"; the switch is the only compaction intent.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import {
  COMPACT_AFTER_TURN_PATH,
  type CompactAfterTurnErrorCode,
  type CompactAfterTurnOutcomeDto,
  type CompactAfterTurnPhase,
  type CompactAfterTurnStateDto,
} from '../../../shared/compact-after-turn.ts'
import { COMPACT_HANDOFF_NOTES_MAX_CHARS } from '../../../shared/runtime-meter.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import {
  armedTaskDecision,
  type ArmedTaskFacts,
  type IdleExpiryCompactionPlan,
} from '../compaction-gate.ts'

const MAX_TRACKED_SESSIONS = 256
const MAX_BODY_BYTES = 12 * 1024
/** Bound consecutive idle-watchdog re-arms per turn to guarantee termination on skewed clocks. */
const MAX_EXPIRY_REARMS = 3

function normalizeHandoffNotes(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  return trimmed.length > COMPACT_HANDOFF_NOTES_MAX_CHARS
    ? trimmed.slice(0, COMPACT_HANDOFF_NOTES_MAX_CHARS)
    : trimmed
}

/**
 * Build the notice for one ordinary main request after an idle compaction so the shortened
 * conversation becomes the provider's next warm prefix. The notice is appended
 * at the tail, leaving the compacted history byte-identical for the next user turn.
 */
export function createPostCompactionWarmupMessage(): unknown {
  return createUserMessage({
    content: [{
      type: 'text',
      text: "Automatic cache maintenance after context compaction. This is not a new task and must not change priorities or cause tool calls. Reply with one brief acknowledgment, then wait for the user's next request. Do not request or manufacture progress from any subagent.",
    }],
    source: {
      kind: PLUGIN_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary("Cache maintenance only; wait for the user's next request."),
    },
  })
}

export interface CompactAfterTurnSession {
  readonly id?: unknown
  readonly header?: { readonly origin?: unknown } | undefined
  readonly requestHeader?: (() => { config?: { provider?: unknown } | undefined } | undefined) | undefined
}

export interface CompactAfterTurnAgent {
  readonly id?: unknown
  /** Queue one normal Agent turn without treating it as a real user message. */
  readonly steer?: (message: unknown) => unknown
  readonly inbox?: { readonly nextStep?: readonly unknown[]; readonly nextTurn?: readonly unknown[] } | undefined
  readonly session?: CompactAfterTurnSession | undefined
  /** Agent model accessor across harness generations: current() first, then options. */
  readonly model?: { current?(): { readonly provider?: unknown } | undefined } | undefined
  readonly options?: { readonly provider?: unknown } | undefined
  /**
   * The agent's own scope, where a preset loads its compaction engine; the plugin's
   * root scope cannot see it.
   */
  readonly ctx?: { get?(name: string): unknown } | undefined
}

/** Active provider id: `agent.model.current()`, then request header, then options. */
export function resolveCompactAgentProvider(agent: CompactAfterTurnAgent | undefined): string | undefined {
  if (agent === undefined) return undefined
  try {
    const selected = agent.model?.current?.()?.provider
    if (typeof selected === 'string' && selected !== '') return selected
  } catch {  }
  try {
    const headerProvider = agent.session?.requestHeader?.()?.config?.provider
    if (typeof headerProvider === 'string' && headerProvider !== '') return headerProvider
  } catch {  }
  const optionProvider = agent.options?.provider
  return typeof optionProvider === 'string' && optionProvider !== '' ? optionProvider : undefined
}

/** Active model id: `agent.model.current()`, then the durable request header. */
export function resolveCompactAgentModel(agent: CompactAfterTurnAgent | undefined): string | undefined {
  if (agent === undefined) return undefined
  try {
    const current = agent.model?.current?.() as { model?: unknown; id?: unknown } | undefined
    if (typeof current?.model === 'string' && current.model !== '') return current.model
    if (typeof current?.id === 'string' && current.id !== '') return current.id
    const headerModel = (agent.session?.requestHeader?.()?.config as { model?: unknown } | undefined)?.model
    if (typeof headerModel === 'string' && headerModel !== '') return headerModel
  } catch {
    // An unreadable host seam leaves the caller on its meter snapshot fallback.
  }
  return undefined
}

export interface CompactAfterTurnEvent {
  readonly type?: unknown
  readonly data?: unknown
}

export interface CompactAfterTurnTimer {
  set(callback: () => void, delayMs: number): unknown
  clear(handle: unknown): void
}

export interface CompactAfterTurnDeps {
  /** The compaction entry for one agent, or undefined when there is no engine. */
  readonly compactor: (agent: CompactAfterTurnAgent | undefined) => CompactNow | undefined
  readonly autoCompact?: (agent: CompactAfterTurnAgent) => boolean | Promise<boolean>
  /**
   * Optional one-shot idle pre-expiry watchdog planner. When `autoCompact` does not fire
   * immediately on turn end, this planner can schedule a single unref'd timer right before
   * the session's prefix cache expires; any user/inbox activity or new turn cancels it.
   */
  readonly idleExpiryPolicy?: (
    agent: CompactAfterTurnAgent,
  ) => IdleExpiryCompactionPlan | Promise<IdleExpiryCompactionPlan | undefined> | undefined
  /**
   * Policy for a manually armed main session: wait for delegated work to drain,
   * compact now, or switch off. The one-shot switch remains the compaction intent.
   */
  readonly taskPolicy?: (agent: CompactAfterTurnAgent) => ArmedTaskFacts | Promise<ArmedTaskFacts | undefined> | undefined
  /**
   * Best-effort follow-up after a durable compaction. It must not turn a committed
   * checkpoint into a failed one; the controller contains every rejection.
   */
  readonly afterCompact?: (
    agent: CompactAfterTurnAgent,
    context: { readonly automatic: boolean; readonly taskComplete: boolean },
  ) => void | Promise<void>
  readonly pendingInput?: (agent: CompactAfterTurnAgent) => boolean
  readonly abortOnSystemInput?: () => boolean
  readonly now?: () => number
  readonly timer?: CompactAfterTurnTimer
  readonly logger?: { warn(message: string): void; info?(message: string): void } | undefined
  readonly defer?: (task: () => void) => void
}

export type CompactNow = (agent: CompactAfterTurnAgent, signal: AbortSignal) => Promise<unknown>

interface SessionState {
  phase: CompactAfterTurnPhase
  last: CompactAfterTurnOutcomeDto | null
  lastTurnEnd: string | null
  autoTurnEnd: string | null
  autoChecking: boolean
  pendingTaskComplete: boolean
  autoDeferred: boolean
  automatic: boolean
  epoch: number
  abort: AbortController | null
  /**
   * The agent left idle or a turn opened while an attempt was in flight. Manual
   * compaction keeps the public status `idle`, so either signal means contention.
   */
  contended: boolean
  /** A `compaction/start` without its `compaction/end` was seen for this session. */
  compactionOpen: boolean
  /** Optional milestone preservation notes folded into the next compaction instruction. */
  handoffNotes?: string
  /** Active one-shot idle pre-expiry watchdog timer handle, if scheduled. */
  expiryTimer: unknown | null
  expiryTimerId: number
  expiryRearmCount: number
  idleExpiryAttempt: boolean
}

export class CompactAfterTurnError extends Error {
  constructor(readonly code: CompactAfterTurnErrorCode, message: string) {
    super(message)
    this.name = 'CompactAfterTurnError'
  }
}

export class CompactAfterTurnController {
  private readonly sessions = new Map<string, SessionState>()
  private readonly agents = new Map<string, CompactAfterTurnAgent>()
  /**
   * Latest status per session, kept outside the prunable state: a drained delegation
   * batch still needs to know whether the agent is idle now.
   */
  private readonly statusById = new Map<string, unknown>()
  private readonly now: () => number
  private readonly timer: CompactAfterTurnTimer
  private readonly defer: (task: () => void) => void
  private disposed = false

  constructor(private readonly deps: CompactAfterTurnDeps) {
    this.now = deps.now ?? Date.now
    this.timer = deps.timer ?? {
      set: (callback, delayMs) => {
        const handle = setTimeout(callback, delayMs)
        handle.unref?.()
        return handle
      },
      clear: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>) },
    }
    this.defer = deps.defer ?? ((task) => { setTimeout(task, 0) })
  }

  /**
   * Whether the session can compact: an agent that was seen answers by its scope; a
   * session not seen yet is assumed able, and a missing engine records a failure.
   */
  available(sessionId: string): boolean {
    const agent = this.agents.get(sessionId)
    return agent === undefined || this.deps.compactor(agent) !== undefined
  }

  state(sessionId: string): CompactAfterTurnStateDto {
    const state = this.sessions.get(sessionId)
    return {
      sessionId,
      phase: state?.phase ?? 'off',
      available: this.available(sessionId),
      last: state?.last ?? null,
      ...(state?.handoffNotes === undefined ? {} : { handoffNotes: state.handoffNotes }),
    }
  }

  handoffNotes(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.handoffNotes
  }

  setHandoffNotes(sessionId: string, notes: string | undefined): CompactAfterTurnStateDto {
    const normalized = normalizeHandoffNotes(notes)
    const current = this.sessions.get(sessionId)
    if (normalized === undefined) {
      if (current !== undefined) {
        delete current.handoffNotes
        this.pruneIdleState(sessionId, current)
      }
      return this.state(sessionId)
    }
    const state = this.ensure(sessionId)
    state.handoffNotes = normalized
    return this.state(sessionId)
  }

  setArmed(sessionId: string, armed: boolean, handoffNotes?: string): CompactAfterTurnStateDto {
    const current = this.sessions.get(sessionId)
    if (current?.phase === 'compacting') {
      throw new CompactAfterTurnError('busy', 'A compaction is running for this session.')
    }
    const hasNotesArg = handoffNotes !== undefined
    const normalizedNotes = hasNotesArg ? normalizeHandoffNotes(handoffNotes) : undefined
    if (armed) {
      if (!this.available(sessionId)) throw new CompactAfterTurnError('unavailable', 'This session has no compaction engine.')
      const state = this.ensure(sessionId)
      this.clearExpiryTimer(state)
      state.phase = 'armed'
      state.lastTurnEnd = null
      state.autoTurnEnd = null
      state.pendingTaskComplete = false
      state.autoDeferred = false
      state.epoch += 1
      if (hasNotesArg) {
        if (normalizedNotes === undefined) delete state.handoffNotes
        else state.handoffNotes = normalizedNotes
      }
    } else if (current !== undefined) {
      this.clearExpiryTimer(current)
      current.phase = 'off'
      current.lastTurnEnd = null
      current.autoTurnEnd = null
      current.epoch += 1
      if (hasNotesArg) {
        if (normalizedNotes === undefined) delete current.handoffNotes
        else current.handoffNotes = normalizedNotes
      }
    }
    return this.state(sessionId)
  }

  observe(session: { readonly id?: unknown } | undefined, event: CompactAfterTurnEvent | undefined): void {
    const id = sessionIdOf(session)
    if (id === undefined) return
    let state = this.sessions.get(id)
    if (state === undefined) {
      if ((this.deps.autoCompact === undefined && this.deps.idleExpiryPolicy === undefined) || event?.type !== 'turn/end') return
      state = this.ensure(id)
    }
    switch (event?.type) {
      case 'agent/inbox/spliced': {
        const inserted = isRecord(event.data) && Array.isArray(event.data['inserted']) ? event.data['inserted'] : []
        if (inserted.length === 0 || !inserted.some(item => this.shouldAbortForInput(item))) return
        this.clearExpiryTimer(state)
        if (state.phase !== 'compacting') return
        state.autoDeferred = true
        state.last = { kind: 'deferred', detail: 'Pending inbox input.', at: this.now() }
        this.deps.logger?.info?.(`compact-after-turn: session ${id} deferred by inbox input`)
        state.abort?.abort(new Error('pending inbox input'))
        return
      }
      case 'compaction/start':
        this.clearExpiryTimer(state)
        state.compactionOpen = true
        return
      case 'compaction/end':
        this.clearExpiryTimer(state)
        state.compactionOpen = false
        delete state.handoffNotes
        return
      case 'turn/start':
        this.clearExpiryTimer(state)
        state.epoch += 1
        state.autoTurnEnd = null
        // A new turn means the session went back to work; a trigger waiting for idle
        // describes a finished batch, not this turn.
        state.pendingTaskComplete = false
        if (state.phase === 'compacting') state.contended = true
        return
      case 'turn/end':
        break
      default:
        return
    }
    const reason = (event.data as { reason?: { kind?: unknown } } | undefined)?.reason?.kind
    const kind = typeof reason === 'string' ? reason : 'completed'
    if (state.phase === 'armed') {
      state.lastTurnEnd = kind
    } else if (state.phase === 'off' && (this.deps.autoCompact !== undefined || this.deps.idleExpiryPolicy !== undefined)) {
      state.autoTurnEnd = kind
    }
  }

  /** Compact an armed session or eligible automatic child once it goes idle. */
  onStatus(agent: CompactAfterTurnAgent | undefined, status: unknown): void {
    if (this.disposed || agent === undefined) return
    const id = sessionIdOf(agent.session)
    if (id === undefined) return
    this.agents.set(id, agent)
    this.statusById.delete(id)
    this.statusById.set(id, status)
    if (this.statusById.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.statusById.keys().next()
      if (oldest.done !== true && oldest.value !== id) this.statusById.delete(oldest.value)
    }
    const state = this.sessions.get(id)
    if (status !== 'idle') {
      if (state !== undefined) {
        this.clearExpiryTimer(state)
        state.epoch += 1
        if (state.phase === 'compacting') state.contended = true
      }
      return
    }
    if (state === undefined) return
    if (state.phase === 'armed') {
      if (state.autoChecking) return
      // Arming while idle waits for the next turn; a drained batch alone is not a turn
      // end and cannot trigger the one-shot.
      if (state.lastTurnEnd === null) return
      if (state.lastTurnEnd === 'aborted') {
        state.lastTurnEnd = null
        return
      }
      if (this.deps.taskPolicy === undefined) {
        state.pendingTaskComplete = false
        this.startArmedCompaction(id, state, agent, false)
        return
      }
      this.scheduleArmedCheck(id, state, agent)
      return
    }
    if (state.phase !== 'off' || (this.deps.autoCompact === undefined && this.deps.idleExpiryPolicy === undefined)) return
    if (state.autoDeferred) {
      if (this.hasPendingInput(agent) || state.autoChecking) return
      state.autoChecking = true
      const deferredEpoch = state.epoch
      this.defer(() => { void this.runAuto(id, state, agent, deferredEpoch) })
      return
    }
    // A batch drained while the agent was busy has no later turn end to re-arm it, so
    // the pending trigger runs here; otherwise the same idle attempt answers it.
    if (state.pendingTaskComplete && state.autoTurnEnd === null && !state.autoChecking) {
      state.pendingTaskComplete = false
      state.autoChecking = true
      const drainedEpoch = state.epoch
      this.defer(() => { void this.runAuto(id, state, agent, drainedEpoch) })
      return
    }
    if (state.autoTurnEnd === null || state.autoChecking) return
    const turnEnd = state.autoTurnEnd
    state.autoTurnEnd = null
    state.pendingTaskComplete = false
    // Automatic child compaction runs only after a completed turn; aborted or errored turns stay untouched.
    if (turnEnd !== 'completed') {
      this.pruneIdleState(id, state)
      return
    }
    // Keep `phase: 'off'` until `autoCompact(agent)` confirms eligibility, so unrelated
    // sessions never flash `compacting` or block manual arming.
    state.autoChecking = true
    const expectedEpoch = state.epoch
    this.defer(() => { void this.runAuto(id, state, agent, expectedEpoch) })
  }

  /**
   * Every delegated child and background job has settled. Automatic child compaction
   * runs at the next idle; an armed main session is re-evaluated only after a turn end.
   */
  requestTaskComplete(sessionId: string): void {
    if (this.disposed || sessionId === '' || (this.deps.autoCompact === undefined && this.deps.idleExpiryPolicy === undefined && this.deps.taskPolicy === undefined)) return
    const agent = this.agents.get(sessionId)
    if (agent === undefined) return
    const state = this.ensure(sessionId)
    if (state.phase === 'armed') {
      state.pendingTaskComplete = true
      if (state.autoChecking || this.statusById.get(sessionId) !== 'idle' || state.lastTurnEnd === null) return
      if (state.lastTurnEnd === 'aborted') {
        state.lastTurnEnd = null
        state.pendingTaskComplete = false
        return
      }
      if (this.deps.taskPolicy === undefined) {
        state.pendingTaskComplete = false
        this.startArmedCompaction(sessionId, state, agent, false)
        return
      }
      this.scheduleArmedCheck(sessionId, state, agent)
      return
    }
    if (state.phase !== 'off' || state.autoChecking || this.statusById.get(sessionId) !== 'idle') {
      state.pendingTaskComplete = true
      return
    }
    if (this.deps.autoCompact === undefined && this.deps.idleExpiryPolicy === undefined) return
    state.autoChecking = true
    const expectedEpoch = state.epoch
    this.defer(() => { void this.runAuto(sessionId, state, agent, expectedEpoch) })
  }

  onDisposed(agent: CompactAfterTurnAgent | undefined): void {
    const id = sessionIdOf(agent?.session)
    if (id === undefined) return
    const state = this.sessions.get(id)
    if (state !== undefined) {
      this.clearExpiryTimer(state)
      state.epoch += 1
      state.abort?.abort(new Error('agent disposed'))
    }
    if (this.agents.get(id) === agent) {
      this.agents.delete(id)
      this.statusById.delete(id)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const state of this.sessions.values()) {
      this.clearExpiryTimer(state)
      state.epoch += 1
      state.abort?.abort(new Error('plugin unloaded'))
    }
    this.sessions.clear()
    this.agents.clear()
    this.statusById.clear()
  }

  private startArmedCompaction(
    id: string,
    state: SessionState,
    agent: CompactAfterTurnAgent,
    taskComplete: boolean,
  ): void {
    this.clearExpiryTimer(state)
    if (this.hasPendingInput(agent)) {
      state.lastTurnEnd = 'completed'
      state.last = { kind: 'deferred', detail: 'Pending inbox input.', at: this.now() }
      return
    }
    const compactNow = this.deps.compactor(agent)
    if (compactNow === undefined) {
      state.phase = 'off'
      state.lastTurnEnd = null
      state.last = { kind: 'failed', detail: 'This session has no compaction engine.', at: this.now() }
      return
    }
    state.phase = 'compacting'
    state.automatic = false
    state.autoDeferred = false
    state.lastTurnEnd = null
    state.autoTurnEnd = null
    // This compaction already covers the drained batch: one attempt per trigger.
    state.pendingTaskComplete = false
    state.contended = false
    const abort = new AbortController()
    state.abort = abort
    this.defer(() => { void this.run(id, state, agent, compactNow, abort, false, taskComplete) })
  }

  private scheduleArmedCheck(id: string, state: SessionState, agent: CompactAfterTurnAgent): void {
    if (this.disposed || state.autoChecking) return
    state.pendingTaskComplete = false
    state.autoChecking = true
    const expectedEpoch = state.epoch
    this.defer(() => { void this.runArmedPolicy(id, state, agent, expectedEpoch) })
  }

  /**
   * Ask the line policy whether the armed switch should wait, compact or skip. A
   * request arriving during this read is picked up again in `finally`.
   */
  private async runArmedPolicy(
    id: string,
    state: SessionState,
    agent: CompactAfterTurnAgent,
    expectedEpoch: number,
  ): Promise<void> {
    try {
      if (this.disposed || this.sessions.get(id) !== state || state.phase !== 'armed' || state.epoch !== expectedEpoch || this.agents.get(id) !== agent) {
        return
      }
      let facts: ArmedTaskFacts | undefined
      try {
        facts = await this.deps.taskPolicy?.(agent)
      } catch {
        // The one-shot is the user's explicit intent: a failed optional policy read must
        // not leave it armed forever. Fall back to normal turn-end compaction.
        facts = undefined
      }
      if (this.disposed || this.sessions.get(id) !== state || state.phase !== 'armed' || state.epoch !== expectedEpoch || this.agents.get(id) !== agent) {
        return
      }
      const decision = armedTaskDecision(facts)
      if (decision === 'hold') return
      if (decision === 'skip') {
        state.phase = 'off'
        state.lastTurnEnd = null
        state.autoTurnEnd = null
        state.pendingTaskComplete = false
        return
      }
      this.startArmedCompaction(id, state, agent, decision === 'compact')
    } finally {
      state.autoChecking = false
      const again = state.phase === 'armed' && state.pendingTaskComplete
        && state.lastTurnEnd !== null && state.lastTurnEnd !== 'aborted'
        && this.statusById.get(id) === 'idle' && !this.disposed && this.sessions.get(id) === state
      this.pruneIdleState(id, state)
      if (again) this.scheduleArmedCheck(id, state, agent)
    }
  }

  private async runAuto(
    id: string,
    state: SessionState,
    agent: CompactAfterTurnAgent,
    expectedEpoch: number,
  ): Promise<void> {
    try {
      this.clearExpiryTimer(state)
      if (this.disposed || this.sessions.get(id) !== state || state.phase !== 'off' || state.epoch !== expectedEpoch || this.agents.get(id) !== agent) {
        return
      }
      let enabled = false
      if (this.deps.autoCompact !== undefined) {
        try {
          enabled = await this.deps.autoCompact(agent) === true
        } catch {
          enabled = false
        }
      }
      if (this.disposed || this.sessions.get(id) !== state || state.phase !== 'off' || state.epoch !== expectedEpoch || this.agents.get(id) !== agent) {
        return
      }
      if (!enabled) {
        state.autoDeferred = false
        state.expiryRearmCount = 0
        if (this.deps.idleExpiryPolicy !== undefined && this.statusById.get(id) === 'idle') {
          let plan: IdleExpiryCompactionPlan | undefined
          try {
            plan = await this.deps.idleExpiryPolicy(agent)
          } catch {
            plan = undefined
          }
          if (this.disposed || this.sessions.get(id) !== state || state.phase !== 'off' || state.epoch !== expectedEpoch || this.agents.get(id) !== agent || this.statusById.get(id) !== 'idle') {
            return
          }
          if (plan?.kind === 'schedule' && Number.isFinite(plan.delayMs) && plan.delayMs > 0) {
            this.armExpiryTimer(id, state, agent, expectedEpoch, plan.delayMs)
            return
          }
          if (plan?.kind === 'compact-now') {
            await this.executeAutomaticCompaction(id, state, agent, 'idle-expiry')
            return
          }
        }
      }
      if (!enabled) return
      await this.executeAutomaticCompaction(id, state, agent, 'auto')
    } finally {
      state.autoChecking = false
      this.pruneIdleState(id, state)
    }
  }

  private async executeAutomaticCompaction(
    id: string,
    state: SessionState,
    agent: CompactAfterTurnAgent,
    source: 'auto' | 'idle-expiry' = 'auto',
  ): Promise<void> {
    this.clearExpiryTimer(state)
    if (this.hasPendingInput(agent)) {
      if (source === 'auto') {
        state.autoDeferred = true
        state.last = { kind: 'deferred', detail: 'Pending inbox input.', at: this.now() }
      }
      return
    }
    const compactNow = this.deps.compactor(agent)
    if (compactNow === undefined) {
      state.last = { kind: 'failed', detail: 'This session has no compaction engine.', at: this.now() }
      return
    }
    state.phase = 'compacting'
    state.automatic = true
    state.idleExpiryAttempt = source === 'idle-expiry'
    state.contended = false
    const abort = new AbortController()
    state.abort = abort
    state.autoChecking = false
    await this.run(id, state, agent, compactNow, abort, true, false)
  }

  private armExpiryTimer(
    id: string,
    state: SessionState,
    agent: CompactAfterTurnAgent,
    expectedEpoch: number,
    delayMs: number,
  ): void {
    this.clearExpiryTimer(state)
    const timerId = state.expiryTimerId + 1
    state.expiryTimerId = timerId
    state.expiryTimer = this.timer.set(() => {
      if (
        this.disposed
        || this.sessions.get(id) !== state
        || state.expiryTimerId !== timerId
      ) {
        return
      }
      state.expiryTimer = null
      if (
        state.phase !== 'off'
        || state.epoch !== expectedEpoch
        || this.agents.get(id) !== agent
        || this.statusById.get(id) !== 'idle'
        || state.autoChecking
        || state.compactionOpen
      ) {
        this.pruneIdleState(id, state)
        return
      }
      state.autoChecking = true
      void this.runExpiryFire(id, state, agent, expectedEpoch)
    }, Math.max(1, Math.floor(delayMs)))
  }

  private async runExpiryFire(
    id: string,
    state: SessionState,
    agent: CompactAfterTurnAgent,
    expectedEpoch: number,
  ): Promise<void> {
    try {
      if (
        this.disposed
        || this.sessions.get(id) !== state
        || state.phase !== 'off'
        || state.epoch !== expectedEpoch
        || this.agents.get(id) !== agent
        || this.statusById.get(id) !== 'idle'
        || state.compactionOpen
      ) {
        return
      }
      let plan: IdleExpiryCompactionPlan | undefined
      try {
        plan = await this.deps.idleExpiryPolicy?.(agent)
      } catch {
        plan = undefined
      }
      if (
        this.disposed
        || this.sessions.get(id) !== state
        || state.phase !== 'off'
        || state.epoch !== expectedEpoch
        || this.agents.get(id) !== agent
        || this.statusById.get(id) !== 'idle'
        || state.compactionOpen
      ) {
        return
      }
      if (plan?.kind === 'schedule' && Number.isFinite(plan.delayMs) && plan.delayMs > 0) {
        if (state.expiryRearmCount < MAX_EXPIRY_REARMS) {
          state.expiryRearmCount += 1
          this.armExpiryTimer(id, state, agent, expectedEpoch, plan.delayMs)
        }
        return
      }
      if (plan?.kind !== 'compact-now') return
      await this.executeAutomaticCompaction(id, state, agent, 'idle-expiry')
    } finally {
      state.autoChecking = false
      this.pruneIdleState(id, state)
    }
  }

  private clearExpiryTimer(state: SessionState): void {
    if (state.expiryTimer !== null) {
      this.timer.clear(state.expiryTimer)
      state.expiryTimer = null
    }
    state.expiryTimerId += 1
  }

  private async run(
    id: string,
    state: SessionState,
    agent: CompactAfterTurnAgent,
    compactNow: CompactNow,
    abort: AbortController,
    automatic: boolean,
    taskComplete: boolean,
  ): Promise<void> {
    let rearm = false
    let compacted = false
    // Our own attempt has not appended its marker yet, so an open one is foreign.
    // The session reopened before the engine got to it; retry at the next idle.
    const lockedBefore = state.compactionOpen
    try {
      if (abort.signal.aborted) throw abort.signal.reason
      const result = await compactNow(agent, abort.signal)
      state.autoDeferred = false
      state.last = { kind: result === null || result === undefined ? 'nothing' : 'compacted', at: this.now() }
      compacted = result !== null && result !== undefined
      this.deps.logger?.info?.(`compact-after-turn: session ${id} ${state.last.kind}`)
    } catch (error) {
      if (state.autoDeferred || (!abort.signal.aborted && (errorCode(error) === 'busy' || state.contended || lockedBefore))) {
        rearm = true
        // Idle-expiry attempts yield cleanly when the user or another turn preempts them;
        // the next real turn/end will evaluate a fresh idle window instead of forcing immediate compaction.
        if (automatic && !state.idleExpiryAttempt) state.autoDeferred = true
        if (!abort.signal.aborted && state.last?.kind !== 'deferred') state.last = null
      } else {
        state.last = { kind: 'failed', detail: errorMessage(error), at: this.now() }
        this.deps.logger?.warn(`compact-after-turn: session ${id} failed: ${errorMessage(error)}`)
      }
    } finally {
      if (state.abort === abort) state.abort = null
      if (this.sessions.get(id) === state) {
        state.phase = rearm && !automatic ? 'armed' : 'off'
        if (rearm && !automatic) state.lastTurnEnd = 'completed'
        state.automatic = false
        state.idleExpiryAttempt = false
        // A busy refusal means a turn is open; its own turn/end re-establishes the trigger.
        if (!rearm || automatic) state.lastTurnEnd = null
        state.autoTurnEnd = null
      }
    }
    // Queue the follow-up only after this attempt released its own abort handle and
    // public phase. Otherwise the notice's inbox event would look like contention
    // and could reclassify an already durable checkpoint as deferred.
    const afterCompact = this.deps.afterCompact
    if (afterCompact !== undefined && compacted && this.sessions.get(id) === state
      && state.last?.kind === 'compacted' && !state.autoDeferred && !abort.signal.aborted
      && !this.hasPendingInput(agent)) {
      try {
        await afterCompact(agent, { automatic, taskComplete })
      } catch (error) {
        // The checkpoint is already durable. A failed cache follow-up may only
        // leave the next request cold; it must never rewrite the outcome.
        this.deps.logger?.warn(`compact-after-turn: session ${id} cache follow-up failed: ${errorMessage(error)}`)
      }
    }
  }

  private hasPendingInput(agent: CompactAfterTurnAgent): boolean {
    const inbox = agent.inbox
    if (inbox !== undefined) return (inbox.nextStep?.length ?? 0) > 0 || (inbox.nextTurn?.length ?? 0) > 0
    try { return this.deps.pendingInput?.(agent) === true } catch { return false }
  }

  private shouldAbortForInput(item: unknown): boolean {
    if (!isRecord(item)) return false
    const message = isRecord(item['message']) ? item['message'] : item
    const source = isRecord(message['source']) ? message['source'] : undefined
    const kind = typeof source?.['kind'] === 'string' ? source['kind'] : undefined
    if (kind === undefined || kind === 'user' || kind === 'webhook' || kind === 'user-question-reply') return true
    try { return this.deps.abortOnSystemInput?.() !== false } catch { return true }
  }

  private pruneIdleState(id: string, state: SessionState): void {
    if (this.sessions.get(id) === state && state.phase === 'off' && state.last === null
      && state.lastTurnEnd === null && state.autoTurnEnd === null && !state.autoChecking
      && !state.pendingTaskComplete && !state.autoDeferred && !state.compactionOpen
      && state.expiryTimer === null
      && state.handoffNotes === undefined) {
      this.sessions.delete(id)
    }
  }

  private ensure(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId)
    if (state !== undefined) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, state)
      return state
    }
    state = {
      phase: 'off', last: null, lastTurnEnd: null, autoTurnEnd: null,
      autoChecking: false, pendingTaskComplete: false, autoDeferred: false, automatic: false,
      epoch: 0, abort: null, contended: false, compactionOpen: false,
      expiryTimer: null, expiryTimerId: 0, expiryRearmCount: 0, idleExpiryAttempt: false,
    }
    this.sessions.set(sessionId, state)
    if (this.sessions.size > MAX_TRACKED_SESSIONS) {
      for (const [key, value] of this.sessions) {
        if (this.sessions.size <= MAX_TRACKED_SESSIONS) break
        if (value.phase === 'off' && !value.autoChecking) {
          this.clearExpiryTimer(value)
          this.sessions.delete(key)
        }
      }
    }
    return state
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function sessionIdOf(session: { readonly id?: unknown } | undefined): string | undefined {
  const id = session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 300 ? text.slice(0, 300) + '…' : text
}

export interface CompactAfterTurnHost {
  on?(event: string, listener: (...args: any[]) => void): unknown
  get?(name: string): unknown
  readonly webServer?: { register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }): () => void } | undefined
  readonly logger?: { warn(message: string): void; info?(message: string): void } | undefined
}

export interface CompactAfterTurnOptions {
  readonly autoCompact?: (agent: CompactAfterTurnAgent) => boolean | Promise<boolean>
  readonly idleExpiryPolicy?: (
    agent: CompactAfterTurnAgent,
  ) => IdleExpiryCompactionPlan | Promise<IdleExpiryCompactionPlan | undefined> | undefined
  readonly taskPolicy?: (agent: CompactAfterTurnAgent) => ArmedTaskFacts | Promise<ArmedTaskFacts | undefined> | undefined
  readonly afterCompact?: CompactAfterTurnDeps['afterCompact']
  readonly pendingInput?: (agent: CompactAfterTurnAgent) => boolean
  readonly abortOnSystemInput?: () => boolean
  readonly timer?: CompactAfterTurnTimer
  /**
   * The compaction engine from the caller's `inject(['compaction'])` scope; the entry
   * point hands it over because a plugin cannot read the service through a plain `get`.
   */
  readonly engine?: () => unknown
  readonly onController?: (controller: CompactAfterTurnController) => void
}

interface CompactCommandRuntime {
  find(agent: CompactAfterTurnAgent, name: string): unknown
  execute(agent: CompactAfterTurnAgent, line: string, attachments: readonly [], signal: AbortSignal): Promise<{
    result?: { kind?: unknown; text?: unknown; sourceEventSeq?: unknown }
  } | undefined>
}

/**
 * Resolve manual compaction lazily. Preset services live in an isolated Cordis realm
 * that is not `agent.ctx`; prefer the shared `/compact` command, then fall back to
 * the engine because older hosts may not expose the command runtime.
 */
function compactorOf(host: CompactAfterTurnHost, options: CompactAfterTurnOptions, agent: CompactAfterTurnAgent | undefined): CompactNow | undefined {
  if (agent !== undefined) {
    try {
      const commands = host.get?.('commands') as CompactCommandRuntime | undefined
      if (typeof commands?.find === 'function' && typeof commands.execute === 'function'
        && commands.find(agent, 'compact') !== undefined) {
        return async (target, signal) => {
          const execution = await commands.execute(target, '/compact', [], signal)
          const result = execution?.result
          if (result === undefined) throw new CompactAfterTurnError('unavailable', 'This session has no compact command.')
          if (result.kind === 'success') return result.sourceEventSeq === undefined ? null : result
          const message = typeof result.text === 'string' ? result.text : 'Manual compaction failed.'
          // The public command result carries human text, not `ManualCompactionError.code`.
          // Busy is classified from observed events; wording is only an extra hint when
          // those events did not reveal a refusal.
          const busy = message.includes('active compaction') || message.includes('not idle')
          throw Object.assign(new Error(message), { code: busy ? 'busy' : 'summary' })
        }
      }
    } catch {
      // An older host may expose neither the command runtime nor the engine lookup.
    }
  }

  let engine: unknown
  try {
    engine = agent?.ctx?.get?.('compaction') ?? options.engine?.() ?? host.get?.('compaction')
  } catch {
    return undefined
  }
  const compactNow = (engine as { compactNow?: unknown } | undefined)?.compactNow
  if (typeof compactNow !== 'function') return undefined
  return (agent, signal) => (compactNow as (agent: unknown, signal: AbortSignal) => Promise<unknown>).call(engine, agent, signal)
}

export function installCompactAfterTurn(host: CompactAfterTurnHost, options: CompactAfterTurnOptions = {}): (() => void) | undefined {
  if (typeof host.on !== 'function') return undefined
  const controller = new CompactAfterTurnController({
    compactor: (agent) => compactorOf(host, options, agent),
    autoCompact: options.autoCompact,
    idleExpiryPolicy: options.idleExpiryPolicy,
    taskPolicy: options.taskPolicy,
    afterCompact: options.afterCompact,
    pendingInput: options.pendingInput,
    abortOnSystemInput: options.abortOnSystemInput,
    timer: options.timer,
    logger: host.logger,
  })
  try {
    options.onController?.(controller)
  } catch {
    // A faulty integrator hook must not keep the route and listeners from mounting.
  }
  const handles = [
    host.on('session/event', (session: { id?: unknown }, event: CompactAfterTurnEvent) => controller.observe(session, event)),
    host.on('agent/status', (payload: { agent?: CompactAfterTurnAgent; status?: unknown } | undefined) => controller.onStatus(payload?.agent, payload?.status)),
    host.on('agent/disposed', (payload: { agent?: CompactAfterTurnAgent } | undefined) => controller.onDisposed(payload?.agent)),
  ]
  const disposeRoute = host.webServer?.register({ kind: 'exact', path: COMPACT_AFTER_TURN_PATH, handler: createCompactAfterTurnHandler(controller) })
  return () => {
    controller.dispose()
    disposeRoute?.()
    for (const handle of handles) {
      if (typeof handle === 'function') (handle as () => void)()
      else (handle as { dispose?: () => void } | null | undefined)?.dispose?.()
    }
  }
}

/** `GET ?session=<id>` reads; `POST { sessionId, armed }` writes (same-origin only). */
export function createCompactAfterTurnHandler(controller: CompactAfterTurnController) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      if (request.method === 'GET') {
        const sessionId = new URL(request.url ?? '/', 'http://dsh.local').searchParams.get('session') ?? ''
        if (sessionId === '') return refuse(response, 400, 'bad-request', 'A session query parameter is required.')
        return send(response, 200, { ok: true, value: controller.state(sessionId) })
      }
      if (request.method === 'POST') {
        if (!isSameOriginMutation(request)) return refuse(response, 403, 'forbidden', 'Cross-origin request refused.')
        const body = await readJson(request)
        const sessionId = (body as { sessionId?: unknown } | null)?.sessionId
        const armed = (body as { armed?: unknown } | null)?.armed
        const rawNotes = (body as { handoffNotes?: unknown } | null)?.handoffNotes
        if (typeof sessionId !== 'string' || sessionId === '' || typeof armed !== 'boolean') {
          return refuse(response, 400, 'bad-request', 'Expected { sessionId: string, armed: boolean }.')
        }
        if (rawNotes !== undefined && typeof rawNotes !== 'string') {
          return refuse(response, 400, 'bad-request', 'Expected optional handoffNotes to be a string.')
        }
        return send(response, 200, { ok: true, value: controller.setArmed(sessionId, armed, rawNotes) })
      }
      response.setHeader('allow', 'GET, POST')
      return refuse(response, 405, 'bad-request', 'Method not allowed.')
    } catch (error) {
      if (error instanceof CompactAfterTurnError) {
        return refuse(response, error.code === 'busy' ? 409 : 503, error.code, error.message)
      }
      return refuse(response, 400, 'bad-request', errorMessage(error))
    }
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function refuse(response: ServerResponse, status: number, code: CompactAfterTurnErrorCode, message: string): void {
  send(response, status, { ok: false, error: { code, message } })
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('Request body too large.')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text === '' ? null : JSON.parse(text)
}
