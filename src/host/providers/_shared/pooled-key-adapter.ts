/**
 * Shared LlmAdapter base and pre-connection transport helpers for pooled key lines
 * (`cline-pass` and `opendesign`). Per-line request loops stay explicit where retry,
 * field-downgrade, empty-reply replay, and telemetry rules differ.
 */
import {
  LlmAdapter,
  ReasoningEffortId,
  resolveRetryPolicy,
  type GenerateOptions as HarnessGenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { setTimeout as sleep } from 'node:timers/promises'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions } from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import {
  STREAM_IDLE_TIMEOUT_CODE,
  wrapStreamWithWatchdog,
  type StreamActivity,
} from '../../common/idle-watchdog.ts'
import { ConcurrencyGate } from '../../common/concurrency-gate.ts'
import { withUniversalImageInput } from '../../common/model-input-modalities.ts'
import {
  offloadOldestRequestImages,
  resolveRequestImages,
  MAX_REQUEST_IMAGE_BYTES,
  NO_RESOLVED_IMAGES,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'

/** How long one attempt may wait for response headers before it is abandoned. */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 180_000

/** Retries for failures that occur before any HTTP request leaves the host (TLS/connect). */
export const DEFAULT_TRANSPORT_RETRIES = 2
export const DEFAULT_TRANSPORT_RETRY_BASE_MS = 400

export interface PooledKeyModelSettingsLike {
  enabled: boolean
  streamIdleTimeoutMs: number
}

export interface ResolvedModelDescriptor {
  displayName: string
  input: readonly string[]
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  efforts: readonly string[]
  defaultEffort?: string
}

export interface PooledAccountStandDownTarget {
  markAuthFailed(accountId: string, reason: string, status?: 'invalid' | 'expired'): Promise<unknown>
  markCooldown(accountId: string, durationMs: number, reason: string): Promise<unknown>
}

export function createPooledKeyRetryPolicy(retryableCodes: string[], scope: string): ResolvedRetryPolicy {
  return resolveRetryPolicy({
    mode: 'normal',
    maxRetries: 3,
    retryableCodes,
    backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
  }, scope)
}

/** Combine a caller signal with a clearable header deadline so long reasoning streams are left to the idle watchdog. */
export function withAttemptTimeout(
  signal: AbortSignal,
  timeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
): { signal: AbortSignal; clear: () => void } {
  const deadline = new AbortController()
  const timer = setTimeout(() => {
    deadline.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
  }, timeoutMs)
  return {
    signal: AbortSignal.any([signal, deadline.signal]),
    clear: () => clearTimeout(timer),
  }
}

const MAX_ERROR_CHAIN_DEPTH = 8

/** Transport-only error cause chain with cycle and depth guards; never receives credentials. */
export function errorChain(error: unknown, seen = new Set<unknown>(), depth = 0): string {
  if (depth >= MAX_ERROR_CHAIN_DEPTH) return '…'
  if (error instanceof Error) {
    if (seen.has(error)) return '[circular]'
    seen.add(error)
    const cause = (error as { cause?: unknown }).cause
    return cause === undefined ? error.message : `${error.message}: ${errorChain(cause, seen, depth + 1)}`
  }
  return String(error)
}

/**
 * Whether a transport failure happened before any request was sent. Deliberately excludes
 * `other side closed` / `ECONNRESET`, which can occur after the gateway accepted the body.
 */
export function isPreConnectionFailure(error: unknown): boolean {
  const text = errorChain(error)
  return /Client network socket disconnected before secure TLS connection|Connect Timeout Error|UND_ERR_CONNECT_TIMEOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)
}

/** Observe raw stream chunks for idle-watchdog pulsing and TTFB without modifying bytes. */
export function tapChunks(body: ReadableStream<Uint8Array>, onChunk: () => void): ReadableStream<Uint8Array> {
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      onChunk()
      controller.enqueue(chunk)
    },
  }))
}

/** Read a failed HTTP response body and extract a gateway message with a 400-char raw fallback. */
export async function readHttpErrorDetail(
  response: Response,
  extractMessage: (parsed: unknown) => string,
): Promise<{ raw: string; detail: string }> {
  const raw = await response.text().catch(() => '')
  let detail = raw.slice(0, 400)
  try {
    const parsed: unknown = JSON.parse(raw)
    detail = extractMessage(parsed) || detail
  } catch {}
  return { raw, detail }
}

export function normalizeStreamError(error: unknown): { llmError: LlmError; note: string; code: string } {
  if (error instanceof LlmError) {
    return { llmError: error, note: error.message, code: error.code }
  }
  const note = errorChain(error)
  return { llmError: new LlmError(note, 'TRANSPORT', { cause: error }), note, code: 'TRANSPORT' }
}

/**
 * Open an upstream stream with a clearable header deadline and bounded retries exclusively
 * for pre-connection TLS/DNS/connect failures.
 */
export async function openStreamWithPreConnectionRetry(params: {
  providerName: string
  signal: AbortSignal
  upstream: AbortSignal
  headerTimeoutMs?: number
  activity?: StreamActivity
  open: (headerSignal: AbortSignal) => Promise<Response>
}): Promise<{ ok: true; response: Response } | { ok: false; error: unknown }> {
  const { providerName, signal, upstream, headerTimeoutMs, activity, open } = params
  let transportError: unknown
  for (let transportTry = 0; transportTry <= DEFAULT_TRANSPORT_RETRIES; transportTry += 1) {
    const headerDeadline = withAttemptTimeout(upstream, headerTimeoutMs)
    try {
      const response = await open(headerDeadline.signal)
      headerDeadline.clear()
      // Headers count as transport activity so slow prefill does not consume the stream idle budget.
      activity?.pulse()
      return { ok: true, response }
    } catch (error) {
      headerDeadline.clear()
      if (signal.aborted) {
        throw new LlmError(`${providerName} request aborted by caller`, 'ABORTED', { cause: error })
      }
      transportError = error
      if (transportTry < DEFAULT_TRANSPORT_RETRIES && isPreConnectionFailure(error)) {
        try {
          await sleep(DEFAULT_TRANSPORT_RETRY_BASE_MS * (transportTry + 1), undefined, { signal: upstream })
        } catch (waitError) {
          if (signal.aborted) {
            throw new LlmError(`${providerName} request aborted by caller`, 'ABORTED', { cause: waitError })
          }
          throw waitError
        }
        continue
      }
      break
    }
  }
  return { ok: false, error: transportError }
}

/** Park an account after an AUTH or QUOTA refusal without surfacing storage write errors. */
export async function standDownPooledAccount(
  pool: PooledAccountStandDownTarget,
  accountId: string,
  code: string,
  detail: string,
  options: { providerName: string; cooldownMs: number; quotaReason: string },
): Promise<void> {
  if (code === 'AUTH') {
    await pool.markAuthFailed(
      accountId,
      `${options.providerName} rejected this API key. Replace it from the account card. ${detail.slice(0, 160)}`,
      'invalid',
    ).catch(() => undefined)
    return
  }
  await pool.markCooldown(accountId, options.cooldownMs, options.quotaReason).catch(() => undefined)
}

export abstract class PooledKeyAdapterBase<TSettings extends PooledKeyModelSettingsLike> extends LlmAdapter {
  protected readonly gate = new ConcurrencyGate()
  /** Remembers the main turn's named effort so unnamed auxiliary requests keep the cache prefix warm. */
  protected readonly effortMemory = new SessionEffortMemory()

  protected abstract readonly providerId: string
  protected abstract readonly providerName: string
  protected abstract readonly retryPolicy: ResolvedRetryPolicy
  protected readonly requireNonEmptyEfforts: boolean = false

  protected toolUpdate(): 'in-history' | undefined {
    // 'in-history' can express tool removals without shrinking the top-level tool list and busting prefix cache.
    return 'in-history'
  }

  protected abstract readSettings(): Promise<TSettings>
  protected abstract visibleModelIds(settings: TSettings): Promise<string[]> | string[]
  protected abstract resolveDescriptor(modelId: string): Promise<ResolvedModelDescriptor>
  protected abstract requestStream(
    rawOptions: HarnessGenerateOptions,
    settings: TSettings,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk>

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, this.providerName) }
  }

  providerRetryPolicy(): ResolvedRetryPolicy {
    return this.retryPolicy
  }

  imageRequestPricing(): undefined {
    return undefined
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || this.providerId
    const settings = await this.readSettings()
    if (settings.enabled === false) return []
    const ids = await this.visibleModelIds(settings)
    return await Promise.all(ids.map(async (id) => {
      const info = await this.resolveDescriptor(id)
      return {
        provider: prov,
        id,
        name: info.displayName,
        inputModalities: withUniversalImageInput(info.input) as LlmModelInfo['inputModalities'],
      }
    }))
  }

  async resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(`${this.providerName} model resolution aborted`, 'ABORTED')
    const info = await this.resolveDescriptor(modelId)
    const toolUpdate = this.toolUpdate()
    const includeReasoning = info.reasoning && (!this.requireNonEmptyEfforts || info.efforts.length > 0)
    return {
      provider,
      id: modelId,
      name: info.displayName,
      inputModalities: withUniversalImageInput(info.input) as LlmResolvedModelInfo['inputModalities'],
      systemPromptUpdate: 'in-history',
      ...(toolUpdate === undefined ? {} : { toolUpdate }),
      context: { contextWindow: info.contextWindow },
      ...outputReservation(info.contextWindow, info.maxTokens),
      ...(includeReasoning
        ? {
            reasoning: {
              efforts: info.efforts.map((effort) => ({ id: ReasoningEffortId(effort), name: effort })),
              ...(info.defaultEffort === undefined ? {} : { defaultEffort: ReasoningEffortId(info.defaultEffort) }),
            },
          }
        : {}),
    }
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  async *stream(options: HarnessGenerateOptions): AsyncIterable<StreamChunk> {
    const settings = await this.readSettings()
    yield* wrapStreamWithWatchdog(
      (watchdogSignal, activity) => this.requestStream(options, settings, watchdogSignal, activity),
      options.signal,
      settings.streamIdleTimeoutMs,
      STREAM_IDLE_TIMEOUT_CODE,
      this.providerName,
    )
  }

  protected assertLineEnabled(settings: TSettings): void {
    if (settings.enabled === false) {
      throw new LlmError(
        `${this.providerName} is disabled in Settings > Subscription. Enable the line there, then retry.`,
        'INVALID_REQUEST',
      )
    }
  }

  protected callerAbortedError(cause: unknown): LlmError {
    return new LlmError(`${this.providerName} request aborted by caller`, 'ABORTED', { cause })
  }

  /**
   * Normalize, carry forward session effort, resolve durable attachments, and trim oldest
   * inline images against the shared image budget so budgeting measures actual sent bytes.
   */
  protected async prepareRequestOptions(
    rawOptions: HarnessGenerateOptions,
    attachments: AttachmentImageReader | undefined,
    signal: AbortSignal,
  ): Promise<{ options: GenerateOptions; images: ResolvedRequestImages }> {
    const normalized: GenerateOptions = this.effortMemory.follow(normalizeGenerateOptions(rawOptions))
    const images = await resolveRequestImages(normalized, attachments, signal, undefined, MAX_REQUEST_IMAGE_BYTES).catch((error) => {
      if (signal.aborted) throw this.callerAbortedError(error)
      return NO_RESOLVED_IMAGES
    })
    return {
      options: offloadOldestRequestImages(normalized, MAX_REQUEST_IMAGE_BYTES, images),
      images,
    }
  }

  protected async acquireAccountSlot(
    accountId: string,
    upstream: AbortSignal,
    signal: AbortSignal,
    limit?: number,
  ): Promise<() => void> {
    try {
      if (limit !== undefined) this.gate.setLimit(accountId, limit)
      return await this.gate.acquire(accountId, upstream)
    } catch (error) {
      if (signal.aborted) throw this.callerAbortedError(error)
      throw error
    }
  }
}
