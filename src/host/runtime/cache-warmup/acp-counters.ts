// ACP terminal usage counters are scoped to an entire prompt (which can span many
// DSH tool steps), not to a single step. Track adjacent counter deltas for diagnostics
// only, without claiming cache hits or feeding cumulative counters into pressure/billing.

import { CACHE_WARMUP_DEFAULTS, type PreviewBudget } from './contracts.ts'

export type AcpCounterStatus = 'unreported' | 'baseline' | 'observed' | 'reset'

export interface AcpCounterSample {
  readonly outputTokens: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
}

export interface AcpCounterTurnContext {
  readonly sessionId: string
  readonly acpSessionId: string
  readonly model: string
  readonly generation: number
  readonly compacted: boolean
}

interface AcpCounterState {
  readonly session: string
  readonly model: string
  readonly generation: number
  readonly at: number
  readonly read?: number
  readonly write?: number
  readonly output: number
  status: AcpCounterStatus
  readDelta?: number
  writeDelta?: number
}

const acpCounters = new Map<string, AcpCounterState>()

function isValidCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function clearAcpCounters(sessionId: string): void {
  if (typeof sessionId !== 'string' || sessionId === '') return
  acpCounters.delete(sessionId)
}

export function resetAcpCountersForTests(): void {
  acpCounters.clear()
}

export function observeAcpCounters(
  turn: AcpCounterTurnContext,
  sample: AcpCounterSample | undefined,
  at: number,
): void {
  const id = turn.sessionId
  const previous = acpCounters.get(id)
  acpCounters.delete(id)
  if (!sample) return

  const read = sample.cachedReadTokens
  const write = sample.cachedWriteTokens
  const comparable = previous !== undefined
    && previous.session === turn.acpSessionId
    && previous.model === turn.model
    && previous.generation === turn.generation
    && !turn.compacted
    && at >= previous.at
    && at - previous.at <= CACHE_WARMUP_DEFAULTS.cacheTtlMs

  const state: AcpCounterState = {
    session: turn.acpSessionId,
    model: turn.model,
    generation: turn.generation,
    at,
    ...(read === undefined ? {} : { read }),
    ...(write === undefined ? {} : { write }),
    output: sample.outputTokens,
    status: 'baseline',
  }

  if (!isValidCounter(read)) {
    state.status = 'unreported'
  } else if (comparable && isValidCounter(previous.read)) {
    if (
      read < previous.read
      || sample.outputTokens < previous.output
      || (isValidCounter(write) && isValidCounter(previous.write) && write < previous.write)
    ) {
      state.status = 'reset'
    } else {
      state.status = 'observed'
      state.readDelta = read - previous.read
      if (isValidCounter(write) && isValidCounter(previous.write)) {
        state.writeDelta = write - previous.write
      }
    }
  }

  acpCounters.set(id, state)
  if (acpCounters.size > CACHE_WARMUP_DEFAULTS.maxUsageSessions) {
    const oldest = acpCounters.keys().next().value
    if (oldest !== undefined) acpCounters.delete(oldest)
  }
}

export function acpPreviewBudget(
  sessionId?: string,
  model?: string,
  now: number = Date.now(),
): PreviewBudget {
  const sample = typeof sessionId === 'string' && sessionId !== '' ? acpCounters.get(sessionId) : undefined
  const fresh = sample !== undefined
    && sample.model === model
    && now >= sample.at
    && now - sample.at <= CACHE_WARMUP_DEFAULTS.cacheTtlMs

  return {
    maxChars: CACHE_WARMUP_DEFAULTS.steadyStateMaxChars,
    warmup: false,
    consecutiveHits: 0,
    hitRatio: 0,
    acpCounterStatus: fresh ? sample.status : 'unreported',
    ...(fresh && sample.readDelta !== undefined ? { acpReadDelta: sample.readDelta } : {}),
    ...(fresh && sample.writeDelta !== undefined ? { acpWriteDelta: sample.writeDelta } : {}),
  }
}
