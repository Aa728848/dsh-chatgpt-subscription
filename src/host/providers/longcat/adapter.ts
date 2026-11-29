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
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions as NormalizedGenerateOptions } from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { sharedPrefixGroupKey, withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { recordCacheWarmupUsage } from '../../runtime/cache-warmup/index.ts'
import { evaluateCacheHint } from '../../common/cache-hint.ts'
import { requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { longcatModelOptions, resolveLongcatModel, type LongcatCatalogManager } from './model-catalog.ts'
import { LongcatCredentialStore, LongcatSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, longcatChatCompletionsUrl, longcatHeaders } from './types.ts'
import {
  assertLongcatStreamComplete,
  buildLongcatChatRequest,
  classifyLongcatFailure,
  closeLongcatStream,
  createLongcatStreamState,
  offloadOldestLongcatRequestImages,
  processLongcatStreamLine,
  readLongcatCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { longcatPromptTokens, recordLongcatCacheUsage } from './cache-stats.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.longcat.retry')
const prefixRequests = new PrefixRequestCoordinator({ waitMs: 2500 })
const activityStore = promptCacheActivityStore(PROVIDER_ID)
/**
 * LongCat publishes no cache TTL; the value below only drives the local warmup
 * heuristic and the composer hint, and never reaches the wire.
 */
const ASSUMED_CACHE_TTL_MS = 5 * 60_000

export interface LongcatAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class LongcatAdapter extends LlmAdapter {
  private readonly store: LongcatCredentialStore
  private readonly settingsStore: LongcatSettingsStore
  private readonly catalog: LongcatCatalogManager
  private readonly options: LongcatAdapterOptions
  /** Carries the main turn's effort into helper requests (compaction and friends). */
  private readonly effortMemory = new SessionEffortMemory()
  constructor(
    store: LongcatCredentialStore = new LongcatCredentialStore(),
    settingsStore: LongcatSettingsStore = new LongcatSettingsStore(),
    catalog: LongcatCatalogManager,
    options: LongcatAdapterOptions = {},
  ) {
    super()
    this.store = store
    this.settingsStore = settingsStore
    this.catalog = catalog
    this.options = options
    // Warm the catalog from the persisted snapshot; a local read that never blocks setup.
    void catalog.restore().catch(() => undefined)
  }
  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }
  providerRetryPolicy(): ResolvedRetryPolicy { return RETRY_POLICY }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
  }
  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const settings = await this.settingsStore.read()
    const credentials = await this.store.read().catch(() => null)
    if (!settings.enabled || credentials === null) return []
    await this.catalog.restore()
    const snapshot = this.catalog.snapshot()
    // The whitelist is a live-catalog vocabulary; a bundled cold start is never
    // filtered through it, so the group cannot vanish before the first sync.
    return longcatModelOptions(snapshot.entries, settings, snapshot.source)
      .filter(model => model.enabled)
      .map(model => ({
        provider: provider || PROVIDER_ID,
        id: model.id,
        name: model.name,
        inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
      }))
  }
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settingsStore.read()
    await this.catalog.restore()
    const entry = resolveLongcatModel(this.catalog.snapshot().entries, model)
    const contextWindow = settings.contextWindowOverrides[model] ?? entry.contextWindow
    const configured = settings.defaultReasoningEffort
    const defaultEffort = configured !== null && entry.reasoningEfforts.includes(configured)
      ? ReasoningEffortId(configured) : undefined
    return {
      provider, id: model, name: entry.name,
      inputModalities: entry.supportsImages ? ['text', 'image'] : ['text'],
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
  }
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const followed = this.effortMemory.follow(options)
    yield* wrapStreamWithWatchdog(
      (signal, activity) => this.requestStream(followed, signal, activity),
      options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME,
    )
  }
  private async *requestStream(options: GenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const settings = await this.settingsStore.read()
    const credentials = await this.store.read()
    if (credentials === null) throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
    await this.catalog.restore()
    const entries = this.catalog.snapshot().entries
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options) as NormalizedGenerateOptions, this.options.promptCache)
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestLongcatRequestImages(normalized, images)
    const built = buildLongcatChatRequest(requestOptions, images, settings, entries)
    const startedAt = Date.now()
    let response: Response
    try {
      const groupKey = sharedPrefixGroupKey(PROVIDER_ID, requestOptions, 'longcat', 'single-key')
      response = await fetchWithPrefixCoordination(
        fetchWithContextBudgetRecovery(this.options.fetchFn ?? fetch),
        prefixRequests, groupKey, undefined,
        longcatChatCompletionsUrl(),
        { method: 'POST', headers: { ...longcatHeaders(credentials.apiKey), accept: 'text/event-stream' }, body: JSON.stringify(built.body), signal },
      )
      activity?.pulse()
    } catch (error) {
      if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
      throw new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }), 'TRANSPORT', { cause: error })
    }
    if (!response.ok) throw classifyLongcatFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    if (response.body === null) throw new LlmError(t('sc.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = createLongcatStreamState({ sessionId: options.sessionId, model: options.model })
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
          for (const chunk of processLongcatStreamLine(line, state)) yield chunk
          if (state.finished) return
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') for (const line of buffer.split('\n')) for (const chunk of processLongcatStreamLine(line, state)) yield chunk
      if (!state.finished) {
        assertLongcatStreamComplete(state)
        for (const chunk of closeLongcatStream(state)) yield chunk
      }
    } finally {
      const usage = readLongcatCacheUsage(state)
      if (usage !== undefined) {
        recordLongcatCacheUsage(usage)
        const totalTokens = longcatPromptTokens(usage)
        activityStore.record(options.sessionId, totalTokens, startedAt)
        if (options.sessionId !== undefined) recordCacheWarmupUsage({
          sessionId: options.sessionId, provider: PROVIDER_ID,
          inputTokens: usage.inputTokens, cacheReadTokens: usage.cacheReadTokens,
          outputTokens: usage.outputTokens, totalTokens, at: startedAt,
          cacheTtlMs: ASSUMED_CACHE_TTL_MS, blockAlignedContinuation: false,
        })
      }
      void reader.cancel().catch(() => undefined)
    }
  }
}

export function readLongcatCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  const activity = activityStore.read(sessionId)
  if (activity === undefined) return null
  const decision = evaluateCacheHint({
    now: Date.now(), lastActiveAt: activity.lastActiveAt, totalTokens: activity.totalTokens,
    ttlMs: ASSUMED_CACHE_TTL_MS, minTokensToHint: 100_000,
  })
  return decision.kind === 'hint' ? { idleMs: decision.idleMs, totalTokens: decision.totalTokens } : null
}
export { PROVIDER_ID, PROVIDER_NAME }

