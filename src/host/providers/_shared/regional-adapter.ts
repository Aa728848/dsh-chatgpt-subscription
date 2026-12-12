/**
 * Shared LlmAdapter base, account-rotation fetch loop, and SSE line consumption
 * helpers for regional subscription lines (`glm-coding-plan` and `step-code`).
 */
import {
  LlmAdapter,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { readStreamLines } from '../../common/sse-reader.ts'
import { reasoningEffortLabel } from '../../../shared/persistent-mode.ts'

export interface RegionalRetryPolicyConfig {
  mode: 'normal'
  maxRetries: number
  retryableCodes: string[]
  backoff: { initialDelayMs: number; maxDelayMs: number; jitterRatio: number }
}

/** Fresh mutable copy of the shared normal retry policy so callers/tests never share state. */
export function createRegionalRetryPolicyConfig(): RegionalRetryPolicyConfig {
  return {
    mode: 'normal',
    maxRetries: 3,
    retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
    backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
  }
}

/** Default account-pool cooldown (5 minutes) when the upstream omits a reset time or `Retry-After`. */
export const DEFAULT_REGIONAL_POOL_COOLDOWN_MS = 5 * 60 * 1000

export interface RegionalSettingsStoreLike<TSettings> {
  read(): Promise<TSettings>
}

export interface RegionalPreferenceStoreLike<TSettings> {
  status(): TSettings
}

export interface RotatableAccountPoolLike {
  markCooldown(accountId: string, durationMs: number, reason: string): Promise<unknown>
  markAuthFailed(accountId: string, reason: string): Promise<unknown>
  hasAnotherAvailableAccount(excludeIds: ReadonlySet<string>): Promise<boolean>
}

export interface PickedAccountLike {
  accountId: string | null
}

export type RotationOutcome =
  | { kind: 'cooldown'; durationMs: number; reason: string }
  | { kind: 'auth'; reason: string }
  | { kind: 'none' }

/** Project a catalog model row to the DSH `LlmModelInfo` shape. */
export function toRegionalModelInfo(
  provider: string,
  model: { id: string; name: string; supportsImages: boolean; supportsAudio?: boolean; supportsVideo?: boolean },
): LlmModelInfo {
  const inputModalities = [
    'text',
    ...(model.supportsImages ? ['image'] : []),
    ...(model.supportsAudio ? ['audio'] : []),
    ...(model.supportsVideo ? ['video'] : []),
  ] as NonNullable<LlmModelInfo['inputModalities']>
  return {
    provider,
    id: model.id,
    name: model.name,
    inputModalities,
  }
}

/**
 * Assemble `LlmResolvedModelInfo` with positive-finite context-window override,
 * `in-history` tool updates, optional `outputReservation`, and non-empty reasoning ladder.
 */
export function buildResolvedRegionalModelInfo(params: {
  provider: string
  model: string
  name: string
  supportsImages: boolean
  supportsAudio?: boolean
  supportsVideo?: boolean
  contextWindowOverride: unknown
  defaultContextWindow: number
  declaredMaxOutputTokens?: number
  efforts: readonly string[]
  configuredEffort: string | null | undefined
  /** Defaults to `'in-history'`; pass `null` when the line does not advertise `toolUpdate`. */
  toolUpdate?: 'in-history' | null
}): LlmResolvedModelInfo {
  const override = params.contextWindowOverride
  const rawWindow = typeof override === 'number' && Number.isFinite(override) && override > 0
    ? override
    : params.defaultContextWindow
  const effectiveWindow = rawWindow > 0 ? rawWindow : params.defaultContextWindow
  const defaultEffortId = params.configuredEffort !== null
    && params.configuredEffort !== undefined
    && params.efforts.includes(params.configuredEffort)
    ? ReasoningEffortId(params.configuredEffort)
    : undefined
  const toolUpdate = params.toolUpdate === undefined ? 'in-history' : params.toolUpdate
  const inputModalities = [
    'text',
    ...(params.supportsImages ? ['image'] : []),
    ...(params.supportsAudio ? ['audio'] : []),
    ...(params.supportsVideo ? ['video'] : []),
  ] as NonNullable<LlmResolvedModelInfo['inputModalities']>
  return {
    provider: params.provider,
    id: params.model,
    name: params.name,
    inputModalities,
    ...(toolUpdate === null ? {} : { toolUpdate }),
    context: { contextWindow: effectiveWindow },
    ...(params.declaredMaxOutputTokens === undefined
      ? {}
      : outputReservation(effectiveWindow, params.declaredMaxOutputTokens)),
    ...(params.efforts.length === 0
      ? {}
      : {
          reasoning: {
            efforts: params.efforts.map((effort) => ({ id: ReasoningEffortId(effort), name: reasoningEffortLabel(effort) })),
            ...(defaultEffortId === undefined ? {} : { defaultEffort: defaultEffortId }),
          },
        }),
  }
}

/** Record cooldown or auth failure on the active account and report whether another account can take over. */
export async function rotatePooledAccount(
  pool: RotatableAccountPoolLike | null,
  accountId: string | null,
  tried: ReadonlySet<string>,
  rotation: RotationOutcome,
): Promise<boolean> {
  if (accountId === null || pool === null || rotation.kind === 'none') return false
  if (rotation.kind === 'cooldown') {
    await pool.markCooldown(accountId, rotation.durationMs, rotation.reason).catch(() => undefined)
  } else {
    await pool.markAuthFailed(accountId, rotation.reason).catch(() => undefined)
  }
  return pool.hasAnotherAvailableAccount(tried)
}

/**
 * Execute an HTTP request with single-pass account-pool rotation on cooldown or AUTH failures.
 * Without an account pool the loop executes once and rethrows the classified `LlmError`.
 */
export async function fetchWithAccountRotation<TPicked extends PickedAccountLike, TAttempt>(params: {
  pool: RotatableAccountPoolLike | null
  signal: AbortSignal
  activity?: StreamActivity
  pickAccount: (tried: ReadonlySet<string>) => Promise<TPicked>
  send: (picked: TPicked) => Promise<{ response: Response; attempt: TAttempt }>
  abortedMessage: () => string
  transportMessage: (detail: string) => string
  onHttpFailure: (
    response: Response,
    detail: string,
    attempt: TAttempt,
  ) => { failure: LlmError; rotation: RotationOutcome }
}): Promise<{ response: Response; attempt: TAttempt; picked: TPicked }> {
  const tried = new Set<string>()
  let picked = await params.pickAccount(tried)

  while (true) {
    if (picked.accountId !== null) tried.add(picked.accountId)
    let response: Response
    let attempt: TAttempt
    try {
      const sent = await params.send(picked)
      response = sent.response
      attempt = sent.attempt
      // Headers count as transport activity so slow prefill does not consume the stream idle budget.
      params.activity?.pulse()
    } catch (error) {
      if (params.signal.aborted) throw new LlmError(params.abortedMessage(), 'ABORTED', { cause: error })
      const detail = error instanceof Error ? error.message : String(error)
      throw new LlmError(params.transportMessage(detail), 'TRANSPORT', { cause: error })
    }

    if (response.ok) return { response, attempt, picked }

    const detail = await response.text().catch(() => '')
    const { failure, rotation } = params.onHttpFailure(response, detail, attempt)

    if (await rotatePooledAccount(params.pool, picked.accountId, tried, rotation)) {
      picked = await params.pickAccount(tried)
      continue
    }

    throw failure
  }
}

/** Ensure an upstream HTTP response carries a readable body stream before entering SSE parsing. */
export function requireResponseBody(
  response: Response | undefined,
  noResponseMessage: () => string,
  emptyBodyMessage: () => string,
): ReadableStream<Uint8Array> {
  if (response === undefined) throw new LlmError(noResponseMessage(), 'PROVIDER_ERROR')
  if (response.body === null) throw new LlmError(emptyBodyMessage(), 'PROVIDER_ERROR')
  return response.body
}

/** Stream decoded SSE lines through a stateful parser, checking completeness and closing once at EOF. */
export async function* consumeSseStream<TState extends { finished: boolean }>(params: {
  body: ReadableStream<Uint8Array>
  state: TState
  activity?: StreamActivity
  onLine?: (line: string) => void
  onChunk?: (chunk: StreamChunk) => void
  processLine: (line: string, state: TState) => StreamChunk[]
  beforeAssertComplete?: (state: TState) => void
  assertComplete: (state: TState) => void
  closeStream: (state: TState) => StreamChunk[]
}): AsyncGenerator<StreamChunk> {
  for await (const line of readStreamLines(params.body, { activity: params.activity, cancelOnEarlyReturn: true })) {
    params.onLine?.(line)
    for (const chunk of params.processLine(line, params.state)) {
      params.onChunk?.(chunk)
      yield chunk
    }
    if (params.state.finished) return
  }
  if (params.state.finished) return
  params.beforeAssertComplete?.(params.state)
  params.assertComplete(params.state)
  for (const chunk of params.closeStream(params.state)) {
    params.onChunk?.(chunk)
    yield chunk
  }
}

/** Common `LlmAdapter` lifecycle for regional subscription lines with effort memory and idle watchdog. */
export abstract class RegionalSubscriptionAdapterBase<TSettings> extends LlmAdapter {
  protected readonly modelSettings: RegionalSettingsStoreLike<TSettings>
  protected readonly preferences: RegionalPreferenceStoreLike<TSettings> | undefined
  /** Remembers the main turn's effort so unnamed auxiliary calls preserve the cache prefix. */
  protected readonly effortMemory = new SessionEffortMemory()

  protected abstract readonly providerName: string
  protected abstract readonly retryPolicy: ResolvedRetryPolicy
  protected abstract readonly streamIdleTimeoutMs: number
  protected abstract readonly streamIdleTimeoutCode: string

  constructor(
    modelSettings: RegionalSettingsStoreLike<TSettings>,
    preferences?: RegionalPreferenceStoreLike<TSettings>,
  ) {
    super()
    this.modelSettings = modelSettings
    this.preferences = preferences
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, this.providerName) }
  }

  providerRetryPolicy(): ResolvedRetryPolicy {
    return this.retryPolicy
  }

  imageRequestPricing(): undefined {
    return undefined
  }

  /** Kept under the name `settings` so adapter boundary spy seams remain intact. */
  protected settings(): Promise<TSettings> {
    return this.preferences === undefined
      ? this.modelSettings.read()
      : Promise.resolve(this.preferences.status())
  }

  protected readSettings(): Promise<TSettings> {
    return this.settings()
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const followed = this.effortMemory.follow(options)
    yield* wrapStreamWithWatchdog(
      (watchdogSignal, activity) => this.requestStream(followed, watchdogSignal, activity),
      options.signal,
      this.streamIdleTimeoutMs,
      this.streamIdleTimeoutCode,
      this.providerName,
    )
  }

  protected abstract requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk>
}
