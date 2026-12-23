/**
 * Shared LlmAdapter base and cache-hint helpers for single-key OpenAI-compatible
 * Chat Completions provider lines.
 */
import {
  LlmAdapter,
  ReasoningEffortId,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { promptCachePolicyOf } from '../../common/prompt-cache-policy.ts'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import {
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  wrapStreamWithWatchdog,
  type StreamActivity,
} from '../../common/idle-watchdog.ts'
import {
  LlmError,
  normalizeGenerateOptions,
  type GenerateOptions as NormalizedGenerateOptions,
} from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import type { StreamTimingOutcome, StreamTimingRecord } from '../../common/stream-timing.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { recordCacheWarmupUsage } from '../../runtime/cache-warmup/index.ts'
import { evaluateCacheHint } from '../../common/cache-hint.ts'
import {
  requestImageTargetOrOriginal,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import type { BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export const DEFAULT_ASSUMED_CACHE_TTL_MS = 5 * 60_000
export const CACHE_HINT_MIN_TOKENS = 100_000

export function cacheTtlToMs(ttl: '5m' | '1h'): number {
  return ttl === '1h' ? 60 * 60_000 : DEFAULT_ASSUMED_CACHE_TTL_MS
}

export interface SingleKeyAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
  timing?: (record: StreamTimingRecord) => void
}

export interface AdapterCatalogOption {
  id: string
  name: string
  enabled: boolean
  supportsImages: boolean
  supportsVideo?: boolean
}

export interface AdapterResolvedCatalogEntry {
  name: string
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
  supportsVideo?: boolean
  reasoningEfforts: readonly string[]
}

export interface SingleKeyAdapterSettings {
  enabled: boolean
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: string | null
}

export interface SingleKeyAdapterRuntime {
  retryPolicy: ResolvedRetryPolicy
  prefixRequests: PrefixRequestCoordinator
  activityStore: ReturnType<typeof promptCacheActivityStore>
  readCacheHint(sessionId: string | undefined, ttlMs?: number): { idleMs: number; totalTokens: number } | null
}

export function createSingleKeyAdapterRuntime(providerId: string): SingleKeyAdapterRuntime {
  const retryPolicy = resolveRetryPolicy({
    mode: 'normal',
    maxRetries: 3,
    retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
    backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 },
  }, `dsh-chatgpt-subscription.${providerId}.retry`)
  const prefixRequests = new PrefixRequestCoordinator({ waitMs: 2500 })
  const activityStore = promptCacheActivityStore(providerId)
  return {
    retryPolicy,
    prefixRequests,
    activityStore,
    readCacheHint(sessionId: string | undefined, ttlMs: number = DEFAULT_ASSUMED_CACHE_TTL_MS) {
      const activity = activityStore.read(sessionId)
      if (activity === undefined) return null
      const decision = evaluateCacheHint({
        now: Date.now(),
        lastActiveAt: activity.lastActiveAt,
        totalTokens: activity.totalTokens,
        ttlMs,
        minTokensToHint: CACHE_HINT_MIN_TOKENS,
      })
      return decision.kind === 'hint' ? { idleMs: decision.idleMs, totalTokens: decision.totalTokens } : null
    },
  }
}

export interface PreparedStreamRequest<TBuilt extends { body: Record<string, unknown> }> {
  url: string
  headers: Record<string, string>
  built: TBuilt
  groupKey: string | undefined
  coordinationTtlMs?: number
  cacheTtlMs: number
  /** When present, retries once without the rejected cache field on HTTP 400/422. */
  cacheFieldFallback?: {
    isRejected: (detail: string) => boolean
    markRejected: () => void
    rebuildBody: () => Record<string, unknown>
  }
}

export interface SingleKeyAdapterSpec<
  TCreds extends { apiKey: string },
  TSettings extends SingleKeyAdapterSettings,
  TBuilt extends { body: Record<string, unknown> },
  TState extends { finished: boolean },
  TUsage extends BasicCacheUsage,
> {
  providerId: string
  providerName: string
  runtime: SingleKeyAdapterRuntime
  readCredentials: () => Promise<TCreds | null>
  readSettings: () => Promise<TSettings>
  missingCredentialMessage: () => string
  listCatalogOptions: (settings: TSettings) => Promise<readonly AdapterCatalogOption[]> | readonly AdapterCatalogOption[]
  resolveCatalogEntry: (model: string, settings: TSettings) => Promise<AdapterResolvedCatalogEntry> | AdapterResolvedCatalogEntry
  inputModalities?: (entry: { supportsImages: boolean; supportsVideo?: boolean }) => Array<'text' | 'image' | 'video'>
  resolveImages: (
    options: NormalizedGenerateOptions,
    attachments: AttachmentImageReader | undefined,
    signal: AbortSignal,
  ) => Promise<ResolvedRequestImages>
  offloadOldestImages: (
    options: NormalizedGenerateOptions,
    images: ResolvedRequestImages,
  ) => NormalizedGenerateOptions
  prepareRequest: (params: {
    requestOptions: NormalizedGenerateOptions
    images: ResolvedRequestImages
    settings: TSettings
    credentials: TCreds
    promptCache: PromptCacheOverride | undefined
  }) => Promise<PreparedStreamRequest<TBuilt>> | PreparedStreamRequest<TBuilt>
  /** Runs after credentials are read and before request normalization (e.g. snapshot restore). */
  beforeRequest?: () => Promise<void>
  classifyFailure: (status: number, detail: string) => LlmError
  createStreamState: (meta: { sessionId: string | undefined; model: string }, built: TBuilt) => TState
  processStreamLine: (line: string, state: TState) => Iterable<StreamChunk>
  assertStreamComplete: (state: TState) => void
  closeStream: (state: TState) => Iterable<StreamChunk>
  readCacheUsage: (state: TState) => TUsage | undefined
  recordCacheUsage: (usage: TUsage) => void
  promptTokens: (usage: TUsage) => number
}

function defaultInputModalities(_entry: { supportsImages: boolean }): Array<'text' | 'image'> {
  // Model selection must allow attaching images for every model. Upstream decides whether its
  // endpoint accepts them; a stale local capability row must never silently strip the payload.
  return ['text', 'image']
}

/** Type-erased runtime driver so provider subclasses inherit clean non-generic `.d.ts` signatures. */
export interface SingleKeyAdapterDriver {
  readonly providerName: string
  readonly retryPolicy: ResolvedRetryPolicy
  listModels(provider?: string): Promise<readonly LlmModelInfo[]>
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
  requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    adapterOptions: SingleKeyAdapterOptions,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk>
}

export function bindSingleKeyAdapterSpec<
  TCreds extends { apiKey: string },
  TSettings extends SingleKeyAdapterSettings,
  TBuilt extends { body: Record<string, unknown> },
  TState extends { finished: boolean },
  TUsage extends BasicCacheUsage,
>(spec: SingleKeyAdapterSpec<TCreds, TSettings, TBuilt, TState, TUsage>): SingleKeyAdapterDriver {
  const projectModalities = spec.inputModalities ?? defaultInputModalities
  return {
    providerName: spec.providerName,
    retryPolicy: spec.runtime.retryPolicy,
    async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
      const settings = await spec.readSettings()
      const credentials = await spec.readCredentials().catch(() => null)
      if (!settings.enabled || credentials === null) return []
      const items = await spec.listCatalogOptions(settings)
      return items.filter(model => model.enabled).map(model => ({
        provider: provider || spec.providerId,
        id: model.id,
        name: model.name,
        inputModalities: projectModalities(model),
      }))
    },
    async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
      if (signal?.aborted) {
        throw new LlmError(t('sc.modelResolveAborted', { provider: spec.providerName }), 'ABORTED')
      }
      const settings = await spec.readSettings()
      const entry = await spec.resolveCatalogEntry(model, settings)
      const contextWindow = settings.contextWindowOverrides[model] ?? entry.contextWindow
      const configured = settings.defaultReasoningEffort
      const defaultEffort = configured !== null && entry.reasoningEfforts.includes(configured)
        ? ReasoningEffortId(configured)
        : undefined
      return {
        provider,
        id: model,
        name: entry.name,
        inputModalities: projectModalities(entry),
        toolUpdate: 'in-history',
        context: { contextWindow },
        ...outputReservation(contextWindow, entry.maxOutputTokens),
        ...(entry.reasoningEfforts.length === 0 ? {} : {
          reasoning: {
            efforts: entry.reasoningEfforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })),
            ...(defaultEffort === undefined ? {} : { defaultEffort }),
          },
        }),
      }
    },
    async *requestStream(
      options: GenerateOptions,
      signal: AbortSignal,
      adapterOptions: SingleKeyAdapterOptions,
      activity?: StreamActivity,
    ): AsyncGenerator<StreamChunk> {
      const settings = await spec.readSettings()
      const credentials = await spec.readCredentials()
      if (credentials === null) throw new LlmError(spec.missingCredentialMessage(), 'MISSING_CREDENTIAL')
      if (spec.beforeRequest !== undefined) await spec.beforeRequest()
      const normalized = withStaticPrefixOrdering(
        spec.providerId,
        normalizeGenerateOptions(options) as NormalizedGenerateOptions,
        adapterOptions.promptCache,
      )
      const images = await spec.resolveImages(normalized, adapterOptions.attachments, signal)
      const requestOptions = spec.offloadOldestImages(normalized, images)
      const prepared = await spec.prepareRequest({
        requestOptions,
        images,
        settings,
        credentials,
        promptCache: adapterOptions.promptCache,
      })
      const startedAt = Date.now()
      const timing = adapterOptions.timing
      let beforeFetchAt: number | null = null
      let headersAt: number | null = null
      let firstContentAt: number | null = null
      let timingOutcome: StreamTimingOutcome = 'completed'
      const emitTiming = (outcome: StreamTimingOutcome = timingOutcome): void => {
        if (timing === undefined) return
        const now = Date.now()
        timing({
          provider: spec.providerId,
          model: options.model,
          preFetchMs: Math.max(0, (beforeFetchAt ?? now) - startedAt),
          headersMs: headersAt === null || beforeFetchAt === null ? null : Math.max(0, headersAt - beforeFetchAt),
          firstContentMs: firstContentAt === null || headersAt === null ? null : Math.max(0, firstContentAt - headersAt),
          totalMs: Math.max(0, now - startedAt),
          outcome,
        })
      }
      const cachePolicy = promptCachePolicyOf(spec.providerId, adapterOptions.promptCache)
      const effectiveGroupKey = cachePolicy.mode === 'none' || adapterOptions.promptCache?.coldStart === 'off'
        ? undefined
        : prepared.groupKey
      const fetchWithRecovery = fetchWithContextBudgetRecovery(adapterOptions.fetchFn ?? fetch)
      const send = (body: Record<string, unknown>) => fetchWithPrefixCoordination(
        fetchWithRecovery,
        spec.runtime.prefixRequests,
        effectiveGroupKey,
        cachePolicy.coldStart === 'warm' ? (prepared.coordinationTtlMs ?? cachePolicy.ttlMs) : undefined,
        prepared.url,
        {
          method: 'POST',
          headers: { ...prepared.headers, accept: 'text/event-stream' },
          body: JSON.stringify(body),
          signal,
        },
      )
      let response: Response
      try {
        beforeFetchAt = Date.now()
        response = await send(prepared.built.body)
        headersAt = Date.now()
        activity?.pulse()
        const fallback = prepared.cacheFieldFallback
        if (!response.ok && fallback !== undefined && (response.status === 400 || response.status === 422)) {
          const detail = (await response.text().catch(() => '')).slice(0, 600)
          if (!fallback.isRejected(detail)) throw spec.classifyFailure(response.status, detail)
          fallback.markRejected()
          response = await send(fallback.rebuildBody())
          headersAt = Date.now()
          activity?.pulse()
        }
      } catch (error) {
        if (error instanceof LlmError && prepared.cacheFieldFallback !== undefined) {
          emitTiming('error')
          throw error
        }
        emitTiming(signal.aborted ? 'aborted' : 'error')
        if (signal.aborted) {
          throw new LlmError(t('sc.requestAborted', { provider: spec.providerName }), 'ABORTED', { cause: error })
        }
        throw new LlmError(
          t('sc.requestFailed', { provider: spec.providerName, detail: error instanceof Error ? error.message : String(error) }),
          'TRANSPORT',
          { cause: error },
        )
      }
      if (!response.ok) {
        emitTiming('error')
        throw spec.classifyFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
      }
      if (response.body === null) {
        emitTiming('error')
        throw new LlmError(t('sc.emptyBody', { provider: spec.providerName }), 'PROVIDER_ERROR')
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const state = spec.createStreamState({ sessionId: options.sessionId, model: options.model }, prepared.built)
      let buffer = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value !== undefined && value.byteLength > 0) activity?.pulse()
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            activity?.pulse()
            for (const chunk of spec.processStreamLine(line, state)) {
              if (firstContentAt === null && chunk.type.endsWith('-delta')) firstContentAt = Date.now()
              yield chunk
            }
            if (state.finished) return
          }
        }
        buffer += decoder.decode()
        if (buffer.trim() !== '') {
          for (const line of buffer.split('\n')) {
            for (const chunk of spec.processStreamLine(line, state)) {
              if (firstContentAt === null && chunk.type.endsWith('-delta')) firstContentAt = Date.now()
              yield chunk
            }
          }
        }
        if (!state.finished) {
          spec.assertStreamComplete(state)
          for (const chunk of spec.closeStream(state)) {
            if (firstContentAt === null && chunk.type.endsWith('-delta')) firstContentAt = Date.now()
            yield chunk
          }
        }
      } catch (error) {
        timingOutcome = signal.aborted ? 'aborted' : 'error'
        throw error
      } finally {
        emitTiming()
        const usage = spec.readCacheUsage(state)
        if (usage !== undefined) {
          spec.recordCacheUsage(usage)
          const totalTokens = spec.promptTokens(usage)
          spec.runtime.activityStore.record(options.sessionId, totalTokens, startedAt)
          if (options.sessionId !== undefined) {
            recordCacheWarmupUsage({
              sessionId: options.sessionId,
              provider: spec.providerId, model: options.model,
              inputTokens: usage.inputTokens,
              cacheReadTokens: usage.cacheReadTokens,
              outputTokens: usage.outputTokens,
              totalTokens,
              at: startedAt,
              cacheTtlMs: prepared.cacheTtlMs,
              blockAlignedContinuation: false,
            })
          }
        }
        void reader.cancel().catch(() => undefined)
      }
    },
  }
}

export class SingleKeyChatAdapter extends LlmAdapter {
  private readonly driver: SingleKeyAdapterDriver
  private readonly adapterOptions: SingleKeyAdapterOptions
  /** Carries the main turn's effort into helper requests (compaction and friends). */
  private readonly effortMemory = new SessionEffortMemory()

  constructor(driver: SingleKeyAdapterDriver, options: SingleKeyAdapterOptions = {}) {
    super()
    this.driver = driver
    this.adapterOptions = options
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, this.driver.providerName) }
  }

  providerRetryPolicy(): ResolvedRetryPolicy {
    return this.driver.retryPolicy
  }

  imageRequestPricing(): undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
  }

  listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    return this.driver.listModels(provider)
  }

  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.driver.resolveModel(provider, model, signal)
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const followed = this.effortMemory.follow(options)
    yield* wrapStreamWithWatchdog(
      (signal, activity) => this.driver.requestStream(followed, signal, this.adapterOptions, activity),
      options.signal,
      STREAM_IDLE_TIMEOUT_MS,
      STREAM_IDLE_TIMEOUT_CODE,
      this.driver.providerName,
    )
  }
}
