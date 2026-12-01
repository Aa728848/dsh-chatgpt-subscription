import { LlmAdapter, ReasoningEffortId, resolveRetryPolicy, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo, type LlmResolvedModelInfo, type PreparedAdapterCall, type ResolvedRetryPolicy, type StreamChunk } from '@deepseek-ai/dsh-llm'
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
import { grokModelOptions, resolveGrokModel, type GrokCatalogManager } from './model-catalog.ts'
import { GrokCredentialStore, GrokSettingsStore, type GrokCredentials } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, grokChatCompletionsUrl, grokHeaders, grokResponsesUrl } from './types.ts'
import { GrokLoginManager } from './oauth.ts'
import { GrokAccountPool } from './pool.ts'
import { assertGrokStreamComplete, buildGrokChatRequest, classifyGrokFailure, closeGrokStream, createGrokStreamState, offloadOldestGrokRequestImages, processGrokStreamLine, readGrokCacheUsage, resolveRequestImages } from './mapper.ts'
import { buildGrokResponsesRequest } from './responses.ts'
import { parseResponsesStream } from '../codex-chatgpt/responses-client.ts'
import { grokPromptTokens, recordGrokCacheUsage } from './cache-stats.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.grok.retry')
const prefixRequests = new PrefixRequestCoordinator({ waitMs: 2500 })
const activityStore = promptCacheActivityStore(PROVIDER_ID)
/** xAI documents automatic prefix caching but no TTL; this only drives the local warmup heuristic. */
const ASSUMED_CACHE_TTL_MS = 5 * 60_000

export interface GrokAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
  login?: GrokLoginManager
  pool?: GrokAccountPool
}

export class GrokAdapter extends LlmAdapter {
  private readonly store: GrokCredentialStore
  private readonly settingsStore: GrokSettingsStore
  private readonly catalog: GrokCatalogManager
  private readonly options: GrokAdapterOptions
  private readonly login: GrokLoginManager
  private readonly pool: GrokAccountPool
  private readonly effortMemory = new SessionEffortMemory()
  constructor(store = new GrokCredentialStore(), settingsStore = new GrokSettingsStore(), catalog: GrokCatalogManager, options: GrokAdapterOptions = {}) {
    super()
    this.store = store
    this.settingsStore = settingsStore
    this.catalog = catalog
    this.options = options
    this.login = options.login ?? new GrokLoginManager(store)
    this.pool = options.pool ?? new GrokAccountPool({ store })
    void catalog.restore().catch(() => undefined)
  }
  providerInfo(provider: string): LlmProviderInfo { return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) } }
  providerRetryPolicy(): ResolvedRetryPolicy { return RETRY_POLICY }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) { return requestImageTargetOrOriginal(image) }
  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const settings = await this.settingsStore.read()
    const accounts = await this.pool.listAccounts().catch(() => [])
    if (!settings.enabled || accounts.length === 0) return []
    await this.catalog.restore()
    const snapshot = this.catalog.snapshot()
    return grokModelOptions(snapshot.entries, settings, snapshot.source)
      .filter(model => model.enabled)
      .map(model => ({ provider: provider || PROVIDER_ID, id: model.id, name: model.name, inputModalities: model.supportsImages ? ['text', 'image'] : ['text'] }))
  }
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settingsStore.read()
    await this.catalog.restore()
    const entry = resolveGrokModel(this.catalog.snapshot().entries, model)
    const contextWindow = settings.contextWindowOverrides[model] ?? entry.contextWindow
    const requested = settings.defaultReasoningEffort
    const defaultEffort = requested !== null && entry.reasoningEfforts.includes(requested) ? ReasoningEffortId(requested) : undefined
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
    yield* wrapStreamWithWatchdog((signal, activity) => this.requestStream(followed, signal, activity), options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME)
  }
  private async *requestStream(options: GenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const settings = await this.settingsStore.read()
    const { account, credentials } = await this.pool.getEffectiveAccount(undefined, this.options.fetchFn ?? fetch)
    await this.catalog.restore()
    const sub = credentials.mode === 'subscription'
    const token = sub ? credentials.accessToken : credentials.apiKey
    if (token === null) throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
    const entries = this.catalog.snapshot().entries
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options) as NormalizedGenerateOptions, this.options.promptCache)
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestGrokRequestImages(normalized, images)
    const entry = resolveGrokModel(entries, normalized.model)
    const startedAt = Date.now()
    if (entry.apiBackend === 'responses') {
      yield* this.requestResponses(requestOptions, credentials, account.id, images, settings, entries, startedAt, signal, activity)
      return
    }
    const body = buildGrokChatRequest(requestOptions, images, settings, entries)
    let response: Response
    try {
      const groupKey = sharedPrefixGroupKey(PROVIDER_ID, requestOptions, sub ? 'subscription' : 'api-key', account.id)
      response = await fetchWithPrefixCoordination(
        fetchWithContextBudgetRecovery(this.options.fetchFn ?? fetch),
        prefixRequests, groupKey, undefined,
        grokChatCompletionsUrl(sub),
        {
          method: 'POST',
          headers: {
            ...grokHeaders({ subscription: sub, token, conversationId: normalized.sessionId, model: normalized.model }),
            accept: 'text/event-stream',
          },
          body: JSON.stringify(body),
          signal,
        },
      )
      activity?.pulse()
    } catch (error) {
      if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
      throw new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }), 'TRANSPORT', { cause: error })
    }
    if (!response.ok) throw classifyGrokFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    if (response.body === null) throw new LlmError(t('sc.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = createGrokStreamState({ sessionId: options.sessionId, model: options.model })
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
          for (const chunk of processGrokStreamLine(line, state)) yield chunk
          if (state.finished) return
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') for (const line of buffer.split('\n')) for (const chunk of processGrokStreamLine(line, state)) yield chunk
      if (!state.finished) { assertGrokStreamComplete(state); for (const chunk of closeGrokStream(state)) yield chunk }
    } finally {
      const usage = readGrokCacheUsage(state)
      if (usage !== undefined) recordStreamUsage(options.sessionId, usage, startedAt)
      void reader.cancel().catch(() => undefined)
    }
  }
  private async *requestResponses(
    options: NormalizedGenerateOptions,
    credentials: GrokCredentials,
    accountId: string,
    images: Awaited<ReturnType<typeof resolveRequestImages>>,
    settings: Awaited<ReturnType<GrokSettingsStore['read']>>,
    entries: readonly import('./model-catalog.ts').GrokModelEntry[],
    startedAt: number,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const subscription = credentials.mode === 'subscription'
    const token = subscription ? credentials.accessToken : credentials.apiKey
    if (token === null) throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
    const body = buildGrokResponsesRequest(options, images, settings, entries)
    let response: Response
    try {
      const groupKey = sharedPrefixGroupKey(PROVIDER_ID, options, subscription ? 'subscription' : 'api-key', accountId)
      response = await fetchWithPrefixCoordination(
        fetchWithContextBudgetRecovery(this.options.fetchFn ?? fetch),
        prefixRequests, groupKey, undefined,
        grokResponsesUrl(subscription),
        {
          method: 'POST',
          headers: { ...grokHeaders({ subscription, token, conversationId: options.sessionId, model: options.model }), accept: 'text/event-stream' },
          body: JSON.stringify(body),
          signal,
        },
      )
      activity?.pulse()
    } catch (error) {
      if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
      throw new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }), 'TRANSPORT', { cause: error })
    }
    if (!response.ok) throw classifyGrokFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    let usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number } | undefined
    try {
      for await (const chunk of parseResponsesStream(response, signal, new Set(), activity)) {
        if (chunk.type === 'usage') usage = chunk.usage
        yield chunk
      }
    } finally {
      if (usage !== undefined) recordStreamUsage(options.sessionId, usage, startedAt)
    }
  }
}

function recordStreamUsage(sessionId: string | undefined, usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }, startedAt: number): void {
  const normalized = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    reasoningTokens: usage.reasoningTokens ?? 0,
  }
  recordGrokCacheUsage(normalized)
  const totalTokens = grokPromptTokens(normalized)
  activityStore.record(sessionId, totalTokens, startedAt)
  if (sessionId !== undefined) recordCacheWarmupUsage({
    sessionId, provider: PROVIDER_ID,
    inputTokens: normalized.inputTokens, cacheReadTokens: normalized.cacheReadTokens,
    outputTokens: normalized.outputTokens, totalTokens, at: startedAt,
    cacheTtlMs: ASSUMED_CACHE_TTL_MS, blockAlignedContinuation: false,
  })
}

export function readGrokCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  const activity = activityStore.read(sessionId)
  if (activity === undefined) return null
  const decision = evaluateCacheHint({ now: Date.now(), lastActiveAt: activity.lastActiveAt, totalTokens: activity.totalTokens, ttlMs: ASSUMED_CACHE_TTL_MS, minTokensToHint: 100_000 })
  return decision.kind === 'hint' ? { idleMs: decision.idleMs, totalTokens: decision.totalTokens } : null
}
export { PROVIDER_ID, PROVIDER_NAME }
