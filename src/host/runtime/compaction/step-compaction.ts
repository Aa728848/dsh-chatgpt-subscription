import { AsyncLocalStorage } from 'node:async_hooks'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { resolveModelCapabilityTier } from '../../common/model-capability-tier.ts'
import type { CacheWarmupCheckpointInput, CacheWarmupCheckpointResult } from '../cache-warmup/result-tool.ts'
import { evaluateCompactionWatermarks, pressureBudgetForStep, type CompactDecisionMode } from '../compaction-gate.ts'
import { isRealUserMessage } from '../deepseek-v41-flash/goal-intake.ts'
import { isObjectRecord as record, serviceOf } from '../guards/cache-guard-shared.ts'
import type { PressureModel } from '../guards/rolling-compaction.ts'
import { pressurePolicyOf } from './pressure.ts'
import { selectStepRange, type StepMeasurement, type StepSurface } from './step-range.ts'
import { resolveEngineQuoteTokens } from './tool-pairing.ts'

const MAX_FAILURE_SESSIONS = 256
const DEFAULT_MAX_PRESSURE_FAILURES = 3

interface Options {
  mode(): CompactDecisionMode
  softRatio(): number
  blocked(sessionId: string): boolean
  allowNotice(agent: unknown, route: PressureModel): boolean
  skipRemoteManaged?: ((sessionId: string, provider: string, model: string) => boolean) | undefined
  minSafeOutputTokens?: ((route: PressureModel) => number | undefined) | undefined
}

interface Snapshot {
  readonly engine: Record<string, unknown>
  readonly info: PressureModel
  readonly generation: number
}

interface ActiveStep {
  readonly signal: AbortSignal
  price?: { route: Record<string, unknown>; measured: StepMeasurement }
  snapshot?: Snapshot
}

interface Offer {
  readonly turn: number
  readonly step: number
  readonly route: PressureModel
  readonly generation: number
  readonly refusal?: string
  requested?: { notes?: string }
}

interface SessionState {
  steps: number
  lastAttempt?: { step: number; tokens: number; hard: boolean }
  warned?: boolean
  offer?: Offer | undefined
}

interface StepMeter {
  measure(session: StepSurface, header: unknown): StepMeasurement
}

function sessionOf(agent: unknown): StepSurface | undefined {
  if (!record(agent) || !record(agent.session)) return
  const session = agent.session
  if (typeof session.id !== 'string' || !session.id || !record(session.surface) || !Array.isArray(session.surface.nodes)
    || !Number.isSafeInteger(session.surface.replaceGeneration) || typeof session.requestHeader !== 'function'
    || typeof session.eventAt !== 'function') return
  return session as unknown as StepSurface
}

function sameRoute(route: PressureModel, candidate: unknown): boolean {
  return record(candidate) && candidate.provider === route.provider && candidate.model === route.model
}

function cooled(state: SessionState, mode: CompactDecisionMode, tokens: number, ceiling: number, hard: boolean): boolean {
  const last = state.lastAttempt
  if (!last) return true
  // A hard crossing can bypass a voluntary cooldown, never retry the same failed high-pressure span every step.
  const growth = Math.min(65_536, Math.max(32_768, Math.floor(ceiling / 16)), Math.ceil(ceiling / 4))
  if (hard) return !last.hard || tokens - last.tokens >= Math.min(growth, Math.ceil(ceiling / 40))
  return state.steps - last.step >= (mode === 'aggressive' ? 12 : 16) && tokens - last.tokens >= growth
}

interface RouteFailureState {
  readonly routeKey: string
  readonly count: number
}

function resolveMaxPressureFailures(config: Record<string, unknown>, route: PressureModel): number {
  const local: unknown = Array.isArray(config.modelPolicies)
    ? config.modelPolicies.find(row => record(row) && row.provider === route.provider && row.model === route.model)
    : undefined
  const raw = (record(local) ? local.maxPressureFailures : undefined) ?? config.maxPressureFailures
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_PRESSURE_FAILURES
}

/** Only a matching, completed DSH pressure pass can open an early compaction opportunity. */
export class StepCompaction {
  private readonly options: Options
  private readonly sessions = new WeakMap<StepSurface, SessionState>()
  private readonly active = new WeakMap<StepSurface, ActiveStep>()
  private readonly routeFailures = new Map<string, RouteFailureState>()
  private readonly notes = new AsyncLocalStorage<{ id: string; text: string }>()
  private disposed = false

  constructor(options: Options) { this.options = options }

  dispose(): void {
    this.disposed = true
    this.routeFailures.clear()
    this.notes.disable()
  }

  /** Sync consecutive per-route compaction failures with host `compaction/end` events. */
  noteCompactionEnd(sessionId: string, routeKey: string | undefined, failed: boolean): void {
    if (this.disposed || !sessionId) return
    if (!failed) {
      this.routeFailures.delete(sessionId)
      return
    }
    if (typeof routeKey !== 'string' || routeKey.length === 0) return
    const previous = this.routeFailures.get(sessionId)
    const count = previous && previous.routeKey === routeKey ? previous.count + 1 : 1
    this.routeFailures.delete(sessionId)
    this.routeFailures.set(sessionId, { routeKey, count })
    if (this.routeFailures.size > MAX_FAILURE_SESSIONS) {
      const oldest = this.routeFailures.keys().next().value
      if (oldest !== undefined) this.routeFailures.delete(oldest)
    }
  }

  handoffNotes(id: string): string | undefined {
    const notes = this.notes.getStore()
    return notes?.id === id ? notes.text : undefined
  }

  observePrice(session: unknown, header: unknown, result: unknown): void {
    if (!record(session) || !record(header)) return
    const frame = this.active.get(session as unknown as StepSurface)
    if (!frame || frame.snapshot || !record(header.config) || !record(result) || !Array.isArray(result.nodes)) return
    frame.price = { route: header.config, measured: result as unknown as StepMeasurement }
  }

  observe(agent: unknown, signal: unknown, engine: unknown, info: PressureModel, generation: number): void {
    const session = sessionOf(agent)
    const step = session && this.active.get(session)
    if (step && step.signal === signal && record(engine)) step.snapshot = { engine, info, generation }
  }

  checkpoint(input: CacheWarmupCheckpointInput): CacheWarmupCheckpointResult {
    const session = sessionOf(input.agent)
    const offer = session && this.sessions.get(session)?.offer
    if (this.disposed || !session || session.id !== input.sessionId || !offer) return { armed: false, reason: 'NO_ACTIVE_STEP' }
    if (!input.arm) {
      delete offer.requested
      return { armed: false }
    }
    if (this.options.mode() === 'conservative' || this.options.softRatio() === 0) return { armed: false, reason: 'DISABLED' }
    if (offer.refusal) return { armed: false, reason: offer.refusal }
    if (offer.generation !== session.surface.replaceGeneration || !sameRoute(offer.route, session.requestHeader()?.config)) {
      return { armed: false, reason: 'ROUTE_CHANGED' }
    }
    if (this.options.blocked(session.id)) return { armed: false, reason: 'PENDING_WORK' }
    offer.requested = input.handoffNotes ? { notes: input.handoffNotes } : {}
    return { armed: true }
  }

  private async withNotes(id: string, text: string, run: () => unknown): Promise<unknown> {
    const notes = { id, text }
    try {
      return await this.notes.run(notes, run)
    } finally {
      // Do not leave a checklist in async descendants of a completed request.
      notes.text = ''
    }
  }

  async preStep(payload: unknown, next: () => unknown): Promise<unknown> {
    if (this.disposed || !record(payload)) return next()
    const { agent, signal, turn, step } = payload
    const session = sessionOf(agent)
    if (!session || !(signal instanceof AbortSignal) || typeof turn !== 'number' || typeof step !== 'number'
      || !Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || this.active.has(session)) return next()
    const state: SessionState = this.sessions.get(session) ?? { steps: 0 }
    const prior = state.offer
    state.offer = undefined
    if (this.options.mode() === 'conservative' || signal.aborted) return next()
    this.sessions.set(session, state)
    const frame: ActiveStep = { signal }
    this.active.set(session, frame)
    try {
      // A tool result can push the next step over the native limit. Its summary gets the same handoff.
      const priorStep = prior && prior.turn === turn && prior.step + 1 === step
        && prior.generation === session.surface.replaceGeneration && sameRoute(prior.route, payload.modelSelection)
      const notes = priorStep && prior.requested?.notes && this.options.softRatio() > 0
        && !(Array.isArray(payload.messages) && payload.messages.some(isRealUserMessage))
        && !this.options.blocked(session.id) ? prior.requested.notes : undefined
      const decision = notes ? await this.withNotes(session.id, notes, next) : await next()
      if (this.disposed || !frame.snapshot || signal.aborted || !record(decision)
        || (decision.kind !== 'enter' && decision.kind !== 'continue') || !Array.isArray(decision.messages)) return decision
      const { engine, info, generation } = frame.snapshot
      const mode = this.options.mode()
      if (mode === 'conservative' || !sameRoute(info, payload.modelSelection) || session.surface.replaceGeneration !== generation
        || !record(engine.config) || typeof engine.compactRegion !== 'function') return decision
      try {
        const header = session.requestHeader()
        if (!sameRoute(info, header?.config)) return decision
        if (this.options.skipRemoteManaged?.(session.id, info.provider, info.model) === true) return decision
        const currentRouteKey = `${info.provider}/${info.model}`
        const recordedFailure = this.routeFailures.get(session.id)
        if (recordedFailure && recordedFailure.routeKey !== currentRouteKey) {
          this.routeFailures.delete(session.id)
        }
        const routePaused = recordedFailure !== undefined
          && recordedFailure.routeKey === currentRouteKey
          && recordedFailure.count >= resolveMaxPressureFailures(engine.config, info)
        const policy = pressurePolicyOf(engine.config, info)
        const budget = pressureBudgetForStep(info.contextWindow, header.config.maxTokens ?? info.defaultMaxTokens, policy)
        const meter = serviceOf<StepMeter>(engine.ctx, 'tokenMeter')
        if (!budget || !meter) return decision
        const price = frame.price
        if (price && (!sameRoute(info, price.route) || header.config.maxTokens !== price.route.maxTokens
          || price.measured.nodes.length !== session.surface.nodes.length)) return decision
        const measured = price?.measured ?? meter.measure(session, header)
        const tokens = measured.totalTokens
        // Crossing the native threshold must not turn a hard warning into a silent fallback-only state.
        if (!Number.isSafeInteger(tokens) || tokens <= 0) return decision
        state.steps++
        const ratio = tokens / budget.ceiling
        const watermark = evaluateCompactionWatermarks({
          contextTokens: tokens, contextWindow: info.contextWindow, softRatio: this.options.softRatio(),
          capabilityTier: resolveModelCapabilityTier(info.model, info.provider),
        }, budget.ceiling)
        const soft = watermark.effectiveSoftRatio
        let hard = watermark.shouldCompactImmediately
        if (!hard && policy.deductsOutputReservation === false) {
          const safeOutput = this.options.minSafeOutputTokens?.(info)
          if (typeof safeOutput === 'number' && Number.isSafeInteger(safeOutput) && safeOutput > 0
            && info.contextWindow > safeOutput) {
            const hardCap = Math.min(budget.ceiling * watermark.effectiveHardRatio, info.contextWindow - safeOutput)
            if (tokens >= hardCap) hard = true
          }
        }
        const priority = Math.min(0.9, Math.round((soft + 0.2) * 100) / 100)
        const crossed = soft > 0 && ratio >= soft
        const allowed = !routePaused && cooled(state, mode, tokens, budget.ceiling, hard)
        const continuous = priorStep && sameRoute(info, prior.route) && !decision.messages.some(isRealUserMessage)
        if (!continuous || ratio < priority) state.warned = false
        const requested = continuous && crossed ? prior.requested : undefined
        state.offer = { turn, step, route: info, generation,
          ...(!crossed ? { refusal: 'BELOW_SOFT_WATERMARK' } : !allowed ? { refusal: 'COOLDOWN' } : {}),
        }
        // Waiting for background work or an end-of-turn request is not safe once the hard watermark is crossed.
        if (!allowed || (!hard && this.options.blocked(session.id))) return decision
        if (!hard && !requested) {
          if (!crossed || ratio < priority || state.warned || !this.options.allowNotice(agent, info)) return decision
          if (!decision.messages.length && (step === 1 || (Array.isArray(payload.messages) && payload.messages.length))) return decision
          state.warned = true
          const text = `[METER] Context at ${Math.floor(ratio * 100)}% of the compaction budget. At the next clean milestone,`
            + ' request cache_warmup_result(action="checkpoint", timing="next_safe_step") with handoffNotes covering results, open checks and next work.'
          const notice = createUserMessage({
            content: [{ type: 'text', text }], source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: text },
          })
          return { ...decision, messages: [...decision.messages, notice] }
        }
        const text = requested?.notes ?? ''
        const range = policy.retainTail === false
          ? selectStepRange(session, measured, 0, text.length, {
              keepUnread: true,
              quoteTokens: resolveEngineQuoteTokens(engine.config, info, info.contextWindow),
            })
          : selectStepRange(session, measured, budget.retain, text.length)
        if (!range || signal.aborted || generation !== session.surface.replaceGeneration) return decision
        state.offer = undefined
        state.lastAttempt = { step: state.steps, tokens, hard }
        const compact = engine.compactRegion
        await this.withNotes(session.id, text, () => compact.call(engine, range.start, range.end, agent, signal))
        if (generation !== session.surface.replaceGeneration) {
          this.routeFailures.delete(session.id)
          state.warned = false
          state.lastAttempt.tokens = meter.measure(session, header).totalTokens
          state.lastAttempt.hard = false
          // Any earlier meter notice described the pre-compaction surface.
          return { ...decision, messages: decision.messages.filter(item => item?.source?.kind !== 'runtime-meter') }
        }
      } catch {
        // Failed optional summaries leave the original history and the native overflow policy in place.
        signal.throwIfAborted()
      }
      return decision
    } finally {
      this.active.delete(session)
    }
  }
}
