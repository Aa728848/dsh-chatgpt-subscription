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
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { recordCacheWarmupUsage } from '../../runtime/cache-warmup/index.ts'
import { evaluateCacheHint } from '../../common/cache-hint.ts'
import { requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { catalogModelOptions, resolveTokenHubModel } from './model-catalog.ts'
import { TokenHubCredentialStore, TokenHubSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, tokenhubChatCompletionsUrl, tokenhubHeaders } from './types.ts'
import {
  assertTokenHubStreamComplete,
  tokenhubCacheFieldRejected,
  buildTokenHubChatRequest,
  classifyTokenHubFailure,
  closeTokenHubStream,
  createTokenHubStreamState,
  offloadOldestTokenHubRequestImages,
  processTokenHubStreamLine,
  readTokenHubCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { tokenhubPromptTokens, recordTokenHubCacheUsage } from './cache-stats.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.tencent-tokenhub.retry')
const prefixRequests = new PrefixRequestCoordinator({ waitMs: 2500 })
const activityStore = promptCacheActivityStore(PROVIDER_ID)
/**
 * TokenHub publishes no cache TTL for the plans; the value below only drives the local
 * warmup heuristic and the composer hint, and never reaches the wire.
 */
const ASSUMED_CACHE_TTL_MS = 5 * 60_000
/**
 * Set once the plan endpoint has refused the cache parameter; from then on this process
 * sends none. The doc's example endpoint is `/v1` while this line calls `/plan/v3`.
 */
let cacheParamsRejected = false

/**
 * `prompt_cache_options` for this request, or none.
 *
 * TTL is fixed at the documented default: the line exposes no TTL setting, and a value
 * that only restates the default is still worth sending explicitly — it is what the
 * documented switch looks like, and the refusal path handles an endpoint that disagrees.
 */
function tokenhubCacheParams(override: PromptCacheOverride | undefined): Record<string, unknown> {
  const policy = promptCachePolicyOf(PROVIDER_ID, override)
  return policy.mode === 'none' || cacheParamsRejected ? {} : { prompt_cache_options: { mode: 'implicit', ttl: '5m' } }
}

export interface TokenHubAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class TencentTokenHubAdapter extends LlmAdapter {
  private readonly store: TokenHubCredentialStore
  private readonly settingsStore: TokenHubSettingsStore
  private readonly options: TokenHubAdapterOptions
  /** Carries the main turn's effort into helper requests (compaction and friends). */
  private readonly effortMemory = new SessionEffortMemory()
  constructor(
    store: TokenHubCredentialStore = new TokenHubCredentialStore(),
    settingsStore: TokenHubSettingsStore = new TokenHubSettingsStore(),
    options: TokenHubAdapterOptions = {},
  ) {
    super()
    this.store = store
    this.settingsStore = settingsStore
    this.options = options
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
    // The bundled table is the only catalog this line has, so the whitelist and the
    // catalog share one id vocabulary and filtering cannot empty a cold start.
    return catalogModelOptions(settings).filter(model => model.enabled).map(model => ({
      provider: provider || PROVIDER_ID,
      id: model.id,
      name: model.name,
      inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
    }))
  }
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settingsStore.read()
    const entry = resolveTokenHubModel(model)
    const contextWindow = settings.contextWindowOverrides[model] ?? entry.defaultContextWindow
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
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options) as NormalizedGenerateOptions, this.options.promptCache)
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestTokenHubRequestImages(normalized, images)
    const groupKey = sharedPrefixGroupKey(PROVIDER_ID, requestOptions, settings.deployment, 'single-key')
    const cacheParams = tokenhubCacheParams(this.options.promptCache)
    const built = buildTokenHubChatRequest(requestOptions, images, settings, cacheParams)
    const startedAt = Date.now()
    const fetchWithRecovery = fetchWithContextBudgetRecovery(this.options.fetchFn ?? fetch)
    const send = (body: Record<string, unknown>) => fetchWithPrefixCoordination(
      fetchWithRecovery, prefixRequests, groupKey, undefined,
      tokenhubChatCompletionsUrl(settings.deployment),
      { method: 'POST', headers: { ...tokenhubHeaders(credentials.apiKey), accept: 'text/event-stream' }, body: JSON.stringify(body), signal },
    )
    let response: Response
    try {
      response = await send(built.body)
      activity?.pulse()
      if (!response.ok && Object.keys(cacheParams).length > 0 && (response.status === 400 || response.status === 422)) {
        const detail = (await response.text().catch(() => '')).slice(0, 600)
        if (!tokenhubCacheFieldRejected(detail)) throw classifyTokenHubFailure(response.status, detail)
        cacheParamsRejected = true
        response = await send(buildTokenHubChatRequest(requestOptions, images, settings).body)
        activity?.pulse()
      }
    } catch (error) {
      if (error instanceof LlmError) throw error
      if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
      throw new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }), 'TRANSPORT', { cause: error })
    }
    if (!response.ok) throw classifyTokenHubFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    if (response.body === null) throw new LlmError(t('sc.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = createTokenHubStreamState({ sessionId: options.sessionId, model: options.model })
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
          for (const chunk of processTokenHubStreamLine(line, state)) yield chunk
          if (state.finished) return
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') for (const line of buffer.split('\n')) for (const chunk of processTokenHubStreamLine(line, state)) yield chunk
      if (!state.finished) {
        assertTokenHubStreamComplete(state)
        for (const chunk of closeTokenHubStream(state)) yield chunk
      }
    } finally {
      const usage = readTokenHubCacheUsage(state)
      if (usage !== undefined) {
        recordTokenHubCacheUsage(usage)
        const totalTokens = tokenhubPromptTokens(usage)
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

export function readTokenHubCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  const activity = activityStore.read(sessionId)
  if (activity === undefined) return null
  const decision = evaluateCacheHint({
    now: Date.now(), lastActiveAt: activity.lastActiveAt, totalTokens: activity.totalTokens,
    ttlMs: ASSUMED_CACHE_TTL_MS, minTokensToHint: 100_000,
  })
  return decision.kind === 'hint' ? { idleMs: decision.idleMs, totalTokens: decision.totalTokens } : null
}
export { PROVIDER_ID, PROVIDER_NAME }
