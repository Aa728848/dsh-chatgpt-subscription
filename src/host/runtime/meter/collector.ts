/**
 * Bounded per-session telemetry collector and step-function emission gate for the
 * append-only trailing runtime meter. Reuses existing cache-warmup usage reports
 * and context estimators without scanning full transcripts on every step.
 */
import type { CompactionStatsDto, RuntimeMeterMode, RuntimeMeterSnapshot } from '../../../shared/runtime-meter.ts'
import { isRecord } from '../../common/json-utils.ts'
import { cacheWarmupHitRatio, cacheWarmupUsageReports } from '../cache-warmup/usage.ts'
import { resolveDshCompactionCeiling } from '../compaction-gate.ts'
import { readScopeRoute } from '../deepseek-v41-flash/match.ts'
import { defaultEstimateContextTokens } from '../deepseek-v41-flash/state-anchor.ts'

export const METER_MAX_TRACKED_SESSIONS = 256
export const METER_WATERMARK_STEP_PERCENT = 15
export const METER_LARGE_TOOL_OUTPUT_CHARS = 16_384
export const METER_PERIODIC_STEP_INTERVAL = 8
export const METER_PERIODIC_MIN_CONTEXT_TOKENS = 25_000
export const METER_CACHE_DROP_THRESHOLD = 0.25

const BENIGN_DRIFT_CAUSES: ReadonlySet<string> = new Set([
  'stable',
  'first-request',
])

export interface MeterSessionState {
  sessionId: string
  step: number
  turnStartedAt: number
  observedToolChars: number
  pendingLargeOutput: boolean
  lastEmittedStep: number
  lastEmittedBand: number
  lastCacheHitRatio?: number
  lastDriftAt?: number
  lastSnapshot?: RuntimeMeterSnapshot
  compaction?: { id: string; at: number; stats: CompactionStatsDto }
}

export interface MeterEmissionCheck {
  readonly emit: boolean
  readonly reason?: 'always' | 'watermark' | 'large-output' | 'cache-drift' | 'periodic'
}

export interface RuntimeMeterCollectorOptions {
  readonly now?: () => number
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
  readonly resolveContextWindow?: (agent: unknown, provider?: string, model?: string) => number | undefined
  readonly resolveReservedOutputTokens?: (agent: unknown, provider?: string, model?: string) => number | undefined
  readonly maxSessions?: number
}

function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function readAgentSessionId(agent: unknown): string | undefined {
  if (!isRecord(agent)) return undefined
  if (isRecord(agent['session'])) {
    const session = agent['session']
    if (isRecord(session['header']) && typeof session['header']['id'] === 'string' && session['header']['id'].trim() !== '') {
      return session['header']['id'].trim()
    }
    if (typeof session['id'] === 'string' && session['id'].trim() !== '') {
      return session['id'].trim()
    }
  }
  if (typeof agent['id'] === 'string' && agent['id'].trim() !== '') {
    return agent['id'].trim()
  }
  return undefined
}

export function defaultResolveContextWindow(agent: unknown): number | undefined {
  if (!isRecord(agent)) return undefined
  if (isRecord(agent['model']) && typeof agent['model']['current'] === 'function') {
    try {
      const current = (agent['model']['current'] as () => unknown)()
      if (isRecord(current)) {
        const direct = readPositiveNumber(current['contextWindow'])
          ?? readPositiveNumber(current['maxContextTokens'])
          ?? readPositiveNumber(current['contextLength'])
        if (direct !== undefined) return direct
      }
    } catch {
      // Ignore unavailable runtime accessor on older hosts.
    }
  }
  if (isRecord(agent['session']) && typeof agent['session']['requestHeader'] === 'function') {
    try {
      const header = (agent['session']['requestHeader'] as () => unknown)()
      if (isRecord(header) && isRecord(header['config'])) {
        const cfg = header['config']
        const fromHeader = readPositiveNumber(cfg['contextWindow'])
          ?? readPositiveNumber(cfg['maxContextTokens'])
        if (fromHeader !== undefined) return fromHeader
      }
    } catch {
      // Ignore unreadable header before turn settlement.
    }
  }
  return undefined
}

export function defaultResolveReservedOutputTokens(agent: unknown): number | undefined {
  if (!isRecord(agent)) return undefined
  // Mirrors DSH `reservedCompletionTokens(header, info.defaultMaxTokens)`: explicit request maxTokens wins.
  if (isRecord(agent['session']) && typeof agent['session']['requestHeader'] === 'function') {
    try {
      const header = (agent['session']['requestHeader'] as () => unknown)()
      if (isRecord(header) && isRecord(header['config'])) {
        const fromHeader = readPositiveNumber(header['config']['maxTokens'])
        if (fromHeader !== undefined) return fromHeader
      }
    } catch {
      // Ignore unreadable header before turn settlement.
    }
  }
  if (isRecord(agent['model']) && typeof agent['model']['current'] === 'function') {
    try {
      const current = (agent['model']['current'] as () => unknown)()
      if (isRecord(current)) {
        const direct = readPositiveNumber(current['defaultMaxTokens'])
          ?? readPositiveNumber(current['maxOutputTokens'])
          ?? readPositiveNumber(current['maxTokens'])
        if (direct !== undefined) return direct
      }
    } catch {
      // Ignore unavailable runtime accessor on older hosts.
    }
  }
  return undefined
}

/** Pure step-function decision so emission stays quiet during normal short turns. */
export function evaluateMeterEmission(
  state: Readonly<MeterSessionState>,
  snapshot: Readonly<RuntimeMeterSnapshot>,
  mode: RuntimeMeterMode,
): MeterEmissionCheck {
  if (mode === 'off') return { emit: false }
  if (mode === 'always') return { emit: true, reason: 'always' }

  if (state.pendingLargeOutput) {
    return { emit: true, reason: 'large-output' }
  }

  const drift = snapshot.driftCause?.trim()
  const hasRealDrift = drift !== undefined && drift !== '' && !BENIGN_DRIFT_CAUSES.has(drift)
  const droppedHard = snapshot.cacheHitRatio !== undefined
    && state.lastCacheHitRatio !== undefined
    && state.lastCacheHitRatio >= 0.7
    && (state.lastCacheHitRatio - snapshot.cacheHitRatio) >= METER_CACHE_DROP_THRESHOLD
  if ((hasRealDrift && state.lastDriftAt !== snapshot.at) || droppedHard) {
    return { emit: true, reason: 'cache-drift' }
  }

  if (snapshot.contextPercent !== undefined && snapshot.contextPercent >= METER_WATERMARK_STEP_PERCENT) {
    const band = Math.floor(snapshot.contextPercent / METER_WATERMARK_STEP_PERCENT)
    if (band > state.lastEmittedBand) {
      return { emit: true, reason: 'watermark' }
    }
  }

  if (
    snapshot.contextTokens !== undefined
    && snapshot.contextTokens >= METER_PERIODIC_MIN_CONTEXT_TOKENS
    && snapshot.step - state.lastEmittedStep >= METER_PERIODIC_STEP_INTERVAL
  ) {
    return { emit: true, reason: 'periodic' }
  }

  return { emit: false }
}

export class RuntimeMeterCollector {
  private readonly sessions: Map<string, MeterSessionState>
  private readonly now: () => number
  private readonly estimateContextTokens: (agent: unknown, observedChars: number) => number
  private readonly resolveContextWindow: (agent: unknown, provider?: string, model?: string) => number | undefined
  private readonly resolveReservedOutputTokens: (agent: unknown, provider?: string, model?: string) => number | undefined
  private readonly maxSessions: number

  constructor(options: RuntimeMeterCollectorOptions = {}) {
    this.sessions = new Map<string, MeterSessionState>()
    this.now = options.now ?? (() => Date.now())
    this.estimateContextTokens = options.estimateContextTokens ?? defaultEstimateContextTokens
    this.resolveContextWindow = options.resolveContextWindow ?? ((agent) => defaultResolveContextWindow(agent))
    this.resolveReservedOutputTokens = options.resolveReservedOutputTokens ?? ((agent) => defaultResolveReservedOutputTokens(agent))
    const cap = options.maxSessions
    this.maxSessions = typeof cap === 'number' && Number.isSafeInteger(cap) && cap > 0
      ? cap
      : METER_MAX_TRACKED_SESSIONS
  }

  onTurnStart(sessionId: string): void {
    const key = sessionId.trim()
    if (key === '') return
    const state = this.ensure(key)
    state.turnStartedAt = this.now()
    state.pendingLargeOutput = false
  }

  onToolResult(sessionId: string, textChars: number): void {
    const key = sessionId.trim()
    if (key === '') return
    const state = this.ensure(key)
    const safeChars = Number.isFinite(textChars) && textChars > 0 ? Math.floor(textChars) : 0
    state.observedToolChars += safeChars
    if (safeChars >= METER_LARGE_TOOL_OUTPUT_CHARS) {
      state.pendingLargeOutput = true
    }
  }

  onCompactionEnd(sessionId: string): void {
    const key = sessionId.trim()
    if (key === '') return
    const state = this.sessions.get(key)
    if (state === undefined) return
    state.observedToolChars = 0
    state.lastEmittedBand = 0
    state.pendingLargeOutput = false
    if (state.lastSnapshot !== undefined) {
      // Clear pre-compaction token counts so idle watchdogs and inspectors never mistake
      // a freshly compacted session for still being above the soft watermark.
      state.lastSnapshot = {
        sessionId: state.lastSnapshot.sessionId,
        ...(state.lastSnapshot.provider === undefined ? {} : { provider: state.lastSnapshot.provider }),
        ...(state.lastSnapshot.model === undefined ? {} : { model: state.lastSnapshot.model }),
        ...(state.lastSnapshot.contextWindow === undefined ? {} : { contextWindow: state.lastSnapshot.contextWindow }),
        ...(state.lastSnapshot.reservedOutputTokens === undefined ? {} : { reservedOutputTokens: state.lastSnapshot.reservedOutputTokens }),
        ...(state.lastSnapshot.compactionCeiling === undefined ? {} : { compactionCeiling: state.lastSnapshot.compactionCeiling }),
        step: state.step,
        elapsedMs: 0,
        at: this.now(),
      }
    }
  }

  sampleForPreStep(agent: unknown): { state: MeterSessionState; snapshot: RuntimeMeterSnapshot } | undefined {
    const sessionId = readAgentSessionId(agent)
    if (sessionId === undefined) return undefined
    const state = this.ensure(sessionId)
    state.step += 1

    const now = this.now()
    const route = readScopeRoute(agent)
    const reports = cacheWarmupUsageReports(sessionId, route.provider)
    const latestReport = reports.length > 0 ? reports[reports.length - 1] : undefined

    let cacheHitRatio: number | undefined
    let reportPromptTokens: number | undefined
    let driftCause: string | undefined
    if (latestReport !== undefined) {
      const denom = latestReport.inputTokens + latestReport.cacheReadTokens
      if (denom > 0) {
        cacheHitRatio = cacheWarmupHitRatio(latestReport)
        reportPromptTokens = denom
      }
      if (typeof latestReport.driftCause === 'string' && latestReport.driftCause.trim() !== '') {
        driftCause = latestReport.driftCause.trim()
      }
    }

    let estimatedTokens: number | undefined
    try {
      const est = this.estimateContextTokens(agent, state.observedToolChars)
      if (Number.isFinite(est) && est > 0) estimatedTokens = Math.round(est)
    } catch {
      estimatedTokens = undefined
    }
    const contextTokens = reportPromptTokens !== undefined && (estimatedTokens === undefined || reportPromptTokens > estimatedTokens)
      ? reportPromptTokens
      : estimatedTokens

    const contextWindow = this.resolveContextWindow(agent, route.provider, route.model)
    const reservedOutputTokens = this.resolveReservedOutputTokens(agent, route.provider, route.model)
    const compactionCeiling = resolveDshCompactionCeiling({
      contextWindow,
      reservedOutputTokens,
    })
    const percentBase = compactionCeiling !== undefined && compactionCeiling > 0
      ? compactionCeiling
      : contextWindow
    const contextPercent = contextTokens !== undefined && percentBase !== undefined && percentBase > 0
      ? Math.min(100, Math.max(0, Math.round((contextTokens / percentBase) * 100)))
      : undefined

    const snapshot: RuntimeMeterSnapshot = {
      sessionId,
      ...(route.provider === undefined ? {} : { provider: route.provider }),
      ...(route.model === undefined ? {} : { model: route.model }),
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(contextPercent === undefined ? {} : { contextPercent }),
      ...(reservedOutputTokens === undefined ? {} : { reservedOutputTokens }),
      ...(compactionCeiling === undefined ? {} : { compactionCeiling }),
      ...(cacheHitRatio === undefined ? {} : { cacheHitRatio }),
      ...(driftCause === undefined ? {} : { driftCause }),
      step: state.step,
      elapsedMs: Math.max(0, now - state.turnStartedAt),
      at: latestReport?.at ?? now,
    }
    state.lastSnapshot = snapshot
    return { state, snapshot }
  }

  markEmitted(state: MeterSessionState, snapshot: RuntimeMeterSnapshot): void {
    state.lastEmittedStep = snapshot.step
    state.pendingLargeOutput = false
    if (snapshot.contextPercent !== undefined && snapshot.contextPercent >= METER_WATERMARK_STEP_PERCENT) {
      const band = Math.floor(snapshot.contextPercent / METER_WATERMARK_STEP_PERCENT)
      if (band > state.lastEmittedBand) state.lastEmittedBand = band
    }
    if (snapshot.cacheHitRatio !== undefined) {
      state.lastCacheHitRatio = snapshot.cacheHitRatio
    }
    if (snapshot.driftCause !== undefined) {
      state.lastDriftAt = snapshot.at
    }
  }

  recordCompaction(sessionId: string, id: string, input: number, summary: number, retained: number): void {
    const key = sessionId.trim()
    if (!key || !id || !Number.isSafeInteger(input) || !Number.isSafeInteger(summary) || input <= summary || summary <= 0
      || !Number.isSafeInteger(retained) || retained < 0) return
    const state = this.ensure(key)
    const previous = state.compaction
    if (previous?.id === id) return
    const at = this.now()
    const interval = previous ? at - previous.at : 0
    state.compaction = {
      id, at,
      stats: {
        count: (previous?.stats.count ?? 0) + 1,
        rollingCount: (previous?.stats.rollingCount ?? 0) + (retained > 0 ? 1 : 0),
        lastInputTokens: input, lastSummaryTokens: summary, lastRetainedTokens: retained,
        ...(Number.isSafeInteger(interval) && interval > 0 ? { lastIntervalMs: interval } : {}),
      },
    }
  }

  compactionStats(sessionId: string): CompactionStatsDto | undefined {
    return this.sessions.get(sessionId.trim())?.compaction?.stats
  }

  latestSnapshot(sessionId: string): RuntimeMeterSnapshot | undefined {
    return this.sessions.get(sessionId.trim())?.lastSnapshot
  }

  clear(): void {
    this.sessions.clear()
  }

  size(): number {
    return this.sessions.size
  }

  private ensure(sessionId: string): MeterSessionState {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, existing)
      return existing
    }
    const created: MeterSessionState = {
      sessionId,
      step: 0,
      turnStartedAt: this.now(),
      observedToolChars: 0,
      pendingLargeOutput: false,
      lastEmittedStep: 0,
      lastEmittedBand: 0,
    }
    this.sessions.set(sessionId, created)
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next()
      if (oldest.done === true) break
      this.sessions.delete(oldest.value)
    }
    return created
  }
}
