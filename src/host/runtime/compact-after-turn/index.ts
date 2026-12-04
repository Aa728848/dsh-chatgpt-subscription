/**
 * One-shot "compact when this turn ends".
 * @module dsh-chatgpt-subscription/compact-after-turn
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  COMPACT_AFTER_TURN_PATH,
  type CompactAfterTurnErrorCode,
  type CompactAfterTurnOutcomeDto,
  type CompactAfterTurnPhase,
  type CompactAfterTurnStateDto,
} from '../../../shared/compact-after-turn.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { armedTaskDecision, type ArmedTaskFacts } from '../compaction-gate.ts'

/** Sessions remembered at once; the oldest settled ones are dropped first. */
const MAX_TRACKED_SESSIONS = 256
const MAX_BODY_BYTES = 4 * 1024

/** The slice of an Agent this controller reads. */
export interface CompactAfterTurnSession {
  readonly id?: unknown
  readonly header?: { readonly origin?: unknown } | undefined
  readonly requestHeader?: (() => { config?: { provider?: unknown } | undefined } | undefined) | undefined
}

export interface CompactAfterTurnAgent {
  readonly id?: unknown
  readonly inbox?: { readonly nextStep?: readonly unknown[]; readonly nextTurn?: readonly unknown[] } | undefined
  readonly session?: CompactAfterTurnSession | undefined
  /** DSH 0.2.3-alpha.3+ agent model accessor (reflects model/selection updates). */
  readonly model?: { current?(): { readonly provider?: unknown } | undefined } | undefined
  /** Legacy / live agent options fallback. */
  readonly options?: { readonly provider?: unknown } | undefined
  /**
   * The agent's own scope. A preset loads its compaction engine inside it, so
   * the engine is read from here rather than from the plugin's root scope.
   */
  readonly ctx?: { get?(name: string): unknown } | undefined
}

/**
 * Resolve the active LLM provider id for an agent across DSH generations:
 * 0.2.3-alpha.3+ `agent.model.current()` first, then `session.requestHeader()`, then `agent.options`.
 */
export function resolveCompactAgentProvider(agent: CompactAfterTurnAgent | undefined): string | undefined {
  if (agent === undefined) return undefined
  try {
    const selected = agent.model?.current?.()?.provider
    if (typeof selected === 'string' && selected !== '') return selected
  } catch { /* ignore faulty accessor */ }
  try {
    const headerProvider = agent.session?.requestHeader?.()?.config?.provider
    if (typeof headerProvider === 'string' && headerProvider !== '') return headerProvider
  } catch { /* ignore faulty accessor */ }
  const optionProvider = agent.options?.provider
  return typeof optionProvider === 'string' && optionProvider !== '' ? optionProvider : undefined
}

/** The slice of a session event this controller reads. */
export interface CompactAfterTurnEvent {
  readonly type?: unknown
  readonly data?: unknown
}

export interface CompactAfterTurnDeps {
  /**
   * The compaction entry for one agent (or for the Host, before any agent of
   * the session was seen); undefined when there is no engine to call.
   */
  readonly compactor: (agent: CompactAfterTurnAgent | undefined) => CompactNow | undefined
  /** Persistent per-line policy for an eligible delegated session. */
  readonly autoCompact?: (agent: CompactAfterTurnAgent) => boolean | Promise<boolean>
  /**
   * Per-line policy for a manually armed main session. The one-shot switch
   * remains the only compaction intent; this policy says whether it should wait
   * for the delegation batch to drain, compact now, or switch off without one.
   */
  readonly taskPolicy?: (agent: CompactAfterTurnAgent) => ArmedTaskFacts | Promise<ArmedTaskFacts | undefined> | undefined
  /** Fallback inbox projection when the live Agent does not expose its queue. */
  readonly pendingInput?: (agent: CompactAfterTurnAgent) => boolean
  /** Whether system notices also abort an in-flight automatic compaction. */
  readonly abortOnSystemInput?: () => boolean
  readonly now?: () => number
  readonly logger?: { warn(message: string): void; info?(message: string): void } | undefined
  /** Defers the compaction out of the status listener; tests run it inline. */
  readonly defer?: (task: () => void) => void
}

export type CompactNow = (agent: CompactAfterTurnAgent, signal: AbortSignal) => Promise<unknown>

interface SessionState {
  phase: CompactAfterTurnPhase
  last: CompactAfterTurnOutcomeDto | null
  /** Reason kind of the latest `turn/end` seen while manually armed. */
  lastTurnEnd: string | null
  /** Reason kind of the latest `turn/end` seen while `off` for automatic policy evaluation. */
  autoTurnEnd: string | null
  /** True while a deferred automatic or armed policy check is pending for this session. */
  autoChecking: boolean
  /** A delegation batch drained and the trigger is waiting for the agent to go idle. */
  pendingTaskComplete: boolean
  /** Automatic intent deferred by queued input or a busy attempt; retry at the next safe idle. */
  autoDeferred: boolean
  /** Whether the active attempt came from automatic policy rather than a manual arm. */
  automatic: boolean
  /** Bumped on turn start, non-idle status, armed state change, or dispose to cancel stale auto checks. */
  epoch: number
  abort: AbortController | null
  /**
   * The agent left idle, or a turn opened, while this session's attempt was in
   * flight. Manual compaction runs as agent maintenance with the public status
   * kept `idle`, so either signal means a turn contended for the agent.
   */
  contended: boolean
  /** A `compaction/start` without its `compaction/end` was seen for this session. */
  compactionOpen: boolean
}

/** Refusal raised by {@link CompactAfterTurnController.setArmed}. */
export class CompactAfterTurnError extends Error {
  constructor(readonly code: CompactAfterTurnErrorCode, message: string) {
    super(message)
    this.name = 'CompactAfterTurnError'
  }
}

export class CompactAfterTurnController {
  private readonly sessions = new Map<string, SessionState>()
  /** The latest agent seen per session; its scope is where the engine lives. */
  private readonly agents = new Map<string, CompactAfterTurnAgent>()
  /**
   * Latest `agent/status` per session, kept outside {@link SessionState} because
   * the state is pruned as soon as it carries nothing, while a drained delegation
   * batch still needs to know whether the agent is idle right now.
   */
  private readonly statusById = new Map<string, unknown>()
  private readonly now: () => number
  private readonly defer: (task: () => void) => void
  private disposed = false

  constructor(private readonly deps: CompactAfterTurnDeps) {
    this.now = deps.now ?? Date.now
    this.defer = deps.defer ?? ((task) => { setTimeout(task, 0) })
  }

  /**
   * Whether the session can compact. A session whose agent was seen answers by
   * that agent's scope; one not seen yet (no turn since the Host started) is
   * taken as able, and an attempt without an engine is recorded as a failure.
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
    }
  }

  setArmed(sessionId: string, armed: boolean): CompactAfterTurnStateDto {
    const current = this.sessions.get(sessionId)
    if (current?.phase === 'compacting') {
      throw new CompactAfterTurnError('busy', 'A compaction is running for this session.')
    }
    if (armed) {
      if (!this.available(sessionId)) throw new CompactAfterTurnError('unavailable', 'This session has no compaction engine.')
      const state = this.ensure(sessionId)
      state.phase = 'armed'
      state.lastTurnEnd = null
      state.autoTurnEnd = null
      state.pendingTaskComplete = false
      state.autoDeferred = false
      state.epoch += 1
    } else if (current !== undefined) {
      current.phase = 'off'
      current.lastTurnEnd = null
      current.autoTurnEnd = null
      current.epoch += 1
    }
    return this.state(sessionId)
  }

  /**
   * `session/event` listener: remembers how an armed session's turn ended, and
   * tracks the structural signals that classify a refused attempt as busy.
   */
  observe(session: { readonly id?: unknown } | undefined, event: CompactAfterTurnEvent | undefined): void {
    const id = sessionIdOf(session)
    if (id === undefined) return
    let state = this.sessions.get(id)
    if (state === undefined) {
      if (this.deps.autoCompact === undefined || event?.type !== 'turn/end') return
      state = this.ensure(id)
    }
    switch (event?.type) {
      case 'agent/inbox/spliced': {
        if (state.phase !== 'compacting') return
        const inserted = isRecord(event.data) && Array.isArray(event.data['inserted']) ? event.data['inserted'] : []
        if (inserted.length === 0 || !inserted.some(item => this.shouldAbortForInput(item))) return
        state.autoDeferred = true
        state.last = { kind: 'deferred', detail: 'Pending inbox input.', at: this.now() }
        this.deps.logger?.info?.(`compact-after-turn: session ${id} deferred by inbox input`)
        state.abort?.abort(new Error('pending inbox input'))
        return
      }
      case 'compaction/start':
        state.compactionOpen = true
        return
      case 'compaction/end':
        state.compactionOpen = false
        return
      case 'turn/start':
        state.epoch += 1
        state.autoTurnEnd = null
        // A new turn means the session went back to work: a trigger that was
        // waiting for the agent to go quiet describes a finished batch, not this one.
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
    } else if (state.phase === 'off' && this.deps.autoCompact !== undefined) {
      state.autoTurnEnd = kind
    }
  }

  /** `agent/status` listener: an armed session (or eligible automatic child) that just went idle compacts once. */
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
        state.epoch += 1
        if (state.phase === 'compacting') state.contended = true
      }
      return
    }
    if (state === undefined) return
    if (state.phase === 'armed') {
      if (state.autoChecking) return
      // No turn has ended since the switch was armed: arming while idle waits for
      // the next turn instead of compacting on the spot. A drained batch alone is
      // not a turn end, so it cannot trigger the one-shot switch.
      if (state.lastTurnEnd === null) return
      if (state.lastTurnEnd === 'aborted') {
        state.lastTurnEnd = null
        return
      }
      if (this.deps.taskPolicy === undefined) {
        state.pendingTaskComplete = false
        this.startArmedCompaction(id, state, agent)
        return
      }
      this.scheduleArmedCheck(id, state, agent)
      return
    }
    if (state.phase !== 'off' || this.deps.autoCompact === undefined) return
    if (state.autoDeferred) {
      if (this.hasPendingInput(agent) || state.autoChecking) return
      state.autoChecking = true
      const deferredEpoch = state.epoch
      this.defer(() => { void this.runAuto(id, state, agent, deferredEpoch) })
      return
    }
    // A delegation batch drained while the agent was still busy: there is no
    // turn end left to re-arm this session, so the pending trigger runs here.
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
    // A drained batch that was waiting for this idle is answered by the same attempt.
    state.pendingTaskComplete = false
    // Automatic child compaction runs only after a completed turn; aborted/error turns stay untouched.
    if (turnEnd !== 'completed') {
      this.pruneIdleState(id, state)
      return
    }
    // Keep `phase: 'off'` until `autoCompact(agent)` confirms eligibility so unrelated
    // parent/other-provider sessions never flash `compacting` or block manual arming.
    state.autoChecking = true
    const expectedEpoch = state.epoch
    this.defer(() => { void this.runAuto(id, state, agent, expectedEpoch) })
  }

  /**
   * External trigger: every delegated child and background job of this session
   * has settled, so the wait-time keepalive no longer applies. Automatic child
   * compaction runs at the next idle; a manually armed main session is
   * re-evaluated only after a turn has already ended.
   * @param sessionId - the session whose delegation batch just drained.
   */
  requestTaskComplete(sessionId: string): void {
    if (this.disposed || sessionId === '' || (this.deps.autoCompact === undefined && this.deps.taskPolicy === undefined)) return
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
        this.startArmedCompaction(sessionId, state, agent)
        return
      }
      this.scheduleArmedCheck(sessionId, state, agent)
      return
    }
    if (state.phase !== 'off' || state.autoChecking || this.statusById.get(sessionId) !== 'idle') {
      state.pendingTaskComplete = true
      return
    }
    if (this.deps.autoCompact === undefined) return
    state.autoChecking = true
    const expectedEpoch = state.epoch
    this.defer(() => { void this.runAuto(sessionId, state, agent, expectedEpoch) })
  }

  /** `agent/disposed` listener: a compaction must not outlive its agent. */
  onDisposed(agent: CompactAfterTurnAgent | undefined): void {
    const id = sessionIdOf(agent?.session)
    if (id === undefined) return
    const state = this.sessions.get(id)
    if (state !== undefined) {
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
      state.epoch += 1
      state.abort?.abort(new Error('plugin unloaded'))
    }
    this.sessions.clear()
    this.agents.clear()
    this.statusById.clear()
  }

  /** Take the manual one-shot path immediately; shared by normal and held triggers. */
  private startArmedCompaction(id: string, state: SessionState, agent: CompactAfterTurnAgent): void {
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
    // This compaction already covers a batch that drained: one attempt per trigger.
    state.pendingTaskComplete = false
    state.contended = false
    const abort = new AbortController()
    state.abort = abort
    this.defer(() => { void this.run(id, state, agent, compactNow, abort, false) })
  }

  /** Defer the armed policy read out of the status listener. */
  private scheduleArmedCheck(id: string, state: SessionState, agent: CompactAfterTurnAgent): void {
    if (this.disposed || state.autoChecking) return
    state.pendingTaskComplete = false
    state.autoChecking = true
    const expectedEpoch = state.epoch
    this.defer(() => { void this.runArmedPolicy(id, state, agent, expectedEpoch) })
  }

  /**
   * Ask the line policy whether the armed switch should wait, compact, or skip.
   * A request that arrives while this read is in flight sets pendingTaskComplete
   * and is picked up again in the finally block instead of being lost.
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
        // The one-shot is the user's explicit intent. A failed optional policy
        // read must not leave it armed forever: fall back to a normal turn-end
        // compaction after the staleness check below.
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
      this.startArmedCompaction(id, state, agent)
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
      if (this.disposed || this.sessions.get(id) !== state || state.phase !== 'off' || state.epoch !== expectedEpoch || this.agents.get(id) !== agent) {
        return
      }
      let enabled = false
      try {
        enabled = await this.deps.autoCompact?.(agent) === true
      } catch {
        return
      }
      if (!enabled || this.disposed || this.sessions.get(id) !== state || state.phase !== 'off' || state.epoch !== expectedEpoch || this.agents.get(id) !== agent) {
        if (!enabled) state.autoDeferred = false
        return
      }
      if (this.hasPendingInput(agent)) {
        state.autoDeferred = true
        state.last = { kind: 'deferred', detail: 'Pending inbox input.', at: this.now() }
        return
      }
      const compactNow = this.deps.compactor(agent)
      if (compactNow === undefined) {
        state.last = { kind: 'failed', detail: 'This session has no compaction engine.', at: this.now() }
        return
      }
      state.phase = 'compacting'
      state.automatic = true
      state.contended = false
      const abort = new AbortController()
      state.abort = abort
      state.autoChecking = false
      await this.run(id, state, agent, compactNow, abort, true)
    } finally {
      state.autoChecking = false
      this.pruneIdleState(id, state)
    }
  }

  private async run(
    id: string,
    state: SessionState,
    agent: CompactAfterTurnAgent,
    compactNow: CompactNow,
    abort: AbortController,
    automatic: boolean,
  ): Promise<void> {
    let rearm = false
    // Our own attempt has not appended its marker yet, so an open one is foreign.
    const lockedBefore = state.compactionOpen
    try {
      if (abort.signal.aborted) throw abort.signal.reason
      const result = await compactNow(agent, abort.signal)
      state.autoDeferred = false
      state.last = { kind: result === null || result === undefined ? 'nothing' : 'compacted', at: this.now() }
      this.deps.logger?.info?.(`compact-after-turn: session ${id} ${state.last.kind}`)
    } catch (error) {
      if (state.autoDeferred || (!abort.signal.aborted && (errorCode(error) === 'busy' || state.contended || lockedBefore))) {
        // The session reopened before the engine got to it; try at the next idle.
        rearm = true
        if (automatic) state.autoDeferred = true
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
        // A busy refusal means a new turn is (or was just) open; its own
        // turn/end re-establishes the trigger.
        if (!rearm || automatic) state.lastTurnEnd = null
        state.autoTurnEnd = null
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
      && !state.pendingTaskComplete && !state.autoDeferred && !state.compactionOpen) {
      this.sessions.delete(id)
    }
  }

  private ensure(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId)
    if (state !== undefined) {
      // Refresh recency so the bound below drops the stalest entries.
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, state)
      return state
    }
    state = {
      phase: 'off', last: null, lastTurnEnd: null, autoTurnEnd: null,
      autoChecking: false, pendingTaskComplete: false, autoDeferred: false, automatic: false,
      epoch: 0, abort: null, contended: false, compactionOpen: false,
    }
    this.sessions.set(sessionId, state)
    if (this.sessions.size > MAX_TRACKED_SESSIONS) {
      for (const [key, value] of this.sessions) {
        if (this.sessions.size <= MAX_TRACKED_SESSIONS) break
        if (value.phase === 'off' && !value.autoChecking) this.sessions.delete(key)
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

/** The Host surface {@link installCompactAfterTurn} needs; every member optional. */
export interface CompactAfterTurnHost {
  on?(event: string, listener: (...args: any[]) => void): unknown
  get?(name: string): unknown
  readonly webServer?: { register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }): () => void } | undefined
  readonly logger?: { warn(message: string): void; info?(message: string): void } | undefined
}

export interface CompactAfterTurnOptions {
  /** Persistent per-line policy for delegated sessions. */
  readonly autoCompact?: (agent: CompactAfterTurnAgent) => boolean | Promise<boolean>
  /** Per-line policy for a manually armed main session. */
  readonly taskPolicy?: (agent: CompactAfterTurnAgent) => ArmedTaskFacts | Promise<ArmedTaskFacts | undefined> | undefined
  readonly pendingInput?: (agent: CompactAfterTurnAgent) => boolean
  readonly abortOnSystemInput?: () => boolean
  /**
   * The compaction engine as the caller's `inject(['compaction'])` scope holds
   * it. A plugin that does not declare the service cannot read it through a
   * plain `get`, so the entry point tracks it and hands it over here.
   */
  readonly engine?: () => unknown
  /** Handed the live controller, so a sibling subsystem can raise the task-complete trigger. */
  readonly onController?: (controller: CompactAfterTurnController) => void
}

interface CompactCommandRuntime {
  find(agent: CompactAfterTurnAgent, name: string): unknown
  execute(agent: CompactAfterTurnAgent, line: string, attachments: readonly [], signal: AbortSignal): Promise<{
    result?: { kind?: unknown; text?: unknown; sourceEventSeq?: unknown }
  } | undefined>
}

/**
 * Resolve manual compaction lazily. Preset services live in an isolated Cordis
 * realm that is NOT agent.ctx's realm; the preset registry shares only scoped
 * contributions such as /compact with the agent. Prefer that canonical command
 * and retain direct-engine lookup for older or non-preset Host compositions.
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
          // The public command result carries human text rather than
          // ManualCompactionError.code. The controller classifies busy from
          // the events it observes; matching the current wording is only an
          // extra hint for a refusal those events did not reveal.
          const busy = message.includes('active compaction') || message.includes('not idle')
          throw Object.assign(new Error(message), { code: busy ? 'busy' : 'summary' })
        }
      }
    } catch {
      // An older Host may not expose the command runtime; try the engine below.
    }
  }

  let engine: unknown
  try {
    engine = agent?.ctx?.get?.('compaction') ?? options.engine?.() ?? host.get?.('compaction')
  } catch {
    // A context that refuses the lookup has no engine for this plugin.
    return undefined
  }
  const compactNow = (engine as { compactNow?: unknown } | undefined)?.compactNow
  if (typeof compactNow !== 'function') return undefined
  return (agent, signal) => (compactNow as (agent: unknown, signal: AbortSignal) => Promise<unknown>).call(engine, agent, signal)
}

/** Install the listeners and the route; returns the disposer (undefined on a Host without an event bus). */
export function installCompactAfterTurn(host: CompactAfterTurnHost, options: CompactAfterTurnOptions = {}): (() => void) | undefined {
  if (typeof host.on !== 'function') return undefined
  const controller = new CompactAfterTurnController({
    compactor: (agent) => compactorOf(host, options, agent),
    autoCompact: options.autoCompact,
    taskPolicy: options.taskPolicy,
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

/** `GET ?session=<id>` reads, `POST { sessionId, armed }` writes (same-origin only). */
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
        if (typeof sessionId !== 'string' || sessionId === '' || typeof armed !== 'boolean') {
          return refuse(response, 400, 'bad-request', 'Expected { sessionId: string, armed: boolean }.')
        }
        return send(response, 200, { ok: true, value: controller.setArmed(sessionId, armed) })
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
