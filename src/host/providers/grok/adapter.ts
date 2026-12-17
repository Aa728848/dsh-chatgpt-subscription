import { readStreamLines } from '../../common/sse-reader.ts'
import { LlmAdapter, resolveRetryPolicy, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo, type LlmResolvedModelInfo, type PreparedAdapterCall, type ResolvedRetryPolicy, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions as NormalizedGenerateOptions } from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { sharedPrefixGroupKey, withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { recordCacheWarmupUsage } from '../../runtime/cache-warmup/index.ts'
import { evaluateCacheHint } from '../../common/cache-hint.ts'
import { requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { buildResolvedRegionalModelInfo, toRegionalModelInfo } from '../_shared/regional-adapter.ts'
import { grokModelOptions, resolveGrokModel, type GrokCatalogManager } from './model-catalog.ts'
import { GrokCredentialStore, GrokSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, grokChatCompletionsUrl, grokHeaders, grokResponsesUrl } from './types.ts'
import { GrokLoginManager } from './oauth.ts'
import { GrokAccountPool } from './pool.ts'
import { assertGrokStreamComplete, buildGrokChatRequest, classifyGrokFailure, closeGrokStream, createGrokStreamState, offloadOldestGrokRequestImages, processGrokStreamLine, readGrokCacheUsage, resolveRequestImages } from './mapper.ts'
import { buildGrokResponsesRequest } from './responses.ts'
import { parseResponsesStream } from '../codex-chatgpt/responses-client.ts'
import { grokPromptTokens, recordGrokCacheUsage } from './cache-stats.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT', 'SERVER', 'SERVER_ERROR', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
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
  cacheAffinity?: () => boolean
  login?: GrokLoginManager
  pool?: GrokAccountPool
}

const MAX_FAILOVER_ATTEMPTS = 8
const MAX_SESSION_AFFINITY = 512

export class GrokAdapter extends LlmAdapter {
  private readonly store: GrokCredentialStore
  private readonly settingsStore: GrokSettingsStore
  private readonly catalog: GrokCatalogManager
  private readonly options: GrokAdapterOptions
  private readonly login: GrokLoginManager
  private readonly pool: GrokAccountPool
  private readonly effortMemory = new SessionEffortMemory()
  private readonly sessionAffinity = new Map<string, string>()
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
      .map(model => toRegionalModelInfo(provider || PROVIDER_ID, model))
  }
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settingsStore.read()
    await this.catalog.restore()
    const entry = resolveGrokModel(this.catalog.snapshot().entries, model)
    return buildResolvedRegionalModelInfo({
      provider,
      model,
      name: entry.name,
      supportsImages: entry.supportsImages,
      contextWindowOverride: settings.contextWindowOverrides[model],
      defaultContextWindow: entry.contextWindow,
      declaredMaxOutputTokens: entry.maxOutputTokens,
      efforts: entry.reasoningEfforts,
      configuredEffort: settings.defaultReasoningEffort,
    })
  }
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const followed = this.effortMemory.follow(options)
    yield* wrapStreamWithWatchdog((signal, activity) => this.requestStream(followed, signal, activity), options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME)
  }
  private async postStream(
    options: NormalizedGenerateOptions,
    url: string,
    body: unknown,
    subscription: boolean,
    token: string,
    accountId: string,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): Promise<Response> {
    let response: Response
    const cachePolicy = promptCachePolicyOf(PROVIDER_ID, this.options.promptCache)
    const isAuxiliary = options.purpose !== undefined
    try {
      const groupKey = cachePolicy.coldStart === 'off'
        ? undefined
        : sharedPrefixGroupKey(PROVIDER_ID, options, subscription ? 'subscription' : 'api-key', accountId)
      response = await fetchWithPrefixCoordination(
        fetchWithContextBudgetRecovery(this.options.fetchFn ?? fetch),
        prefixRequests, groupKey, cachePolicy.coldStart === 'warm' ? cachePolicy.ttlMs : undefined, url,
        {
          method: 'POST',
          headers: { ...grokHeaders({ subscription, token, conversationId: isAuxiliary ? undefined : options.sessionId, model: options.model }), accept: 'text/event-stream' },
          body: JSON.stringify(body),
          signal,
        },
      )
      activity?.pulse()
    } catch (error) {
      if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
      throw new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }), 'TRANSPORT', { cause: error })
    }
    if (!response.ok) {
      const err = classifyGrokFailure(response.status, (await response.text().catch(() => '')).slice(0, 600)) as LlmError & { grokStatus?: number; providerRetryAfterMs?: number }
      err.grokStatus = response.status
      const waitHeader = response.status === 429 ? retryAfterMs(response.headers) : undefined
      if (waitHeader !== undefined) err.providerRetryAfterMs = waitHeader
      throw err
    }
    return response
  }
  private rememberAffinity(sessionId: string | undefined, accountId: string): void {
    if (sessionId === undefined || sessionId === '') return
    this.sessionAffinity.delete(sessionId)
    this.sessionAffinity.set(sessionId, accountId)
    if (this.sessionAffinity.size > MAX_SESSION_AFFINITY) {
      const oldest = this.sessionAffinity.keys().next()
      if (!oldest.done) this.sessionAffinity.delete(oldest.value)
    }
  }
  private async *requestStream(options: GenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const settings = await this.settingsStore.read()
    await this.catalog.restore()
    const entries = this.catalog.snapshot().entries
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options) as NormalizedGenerateOptions, this.options.promptCache)
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestGrokRequestImages(normalized, images)
    const entry = resolveGrokModel(entries, normalized.model)
    const cachePolicy = promptCachePolicyOf(PROVIDER_ID, this.options.promptCache)
    const useAffinity = cachePolicy.affinity && (this.options.cacheAffinity?.() ?? true)
    const sessionId = typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : undefined
    const preferred = useAffinity && sessionId !== undefined ? this.sessionAffinity.get(sessionId) : undefined
    const body = entry.apiBackend === 'responses'
      ? buildGrokResponsesRequest(requestOptions, images, settings, entries)
      : buildGrokChatRequest(requestOptions, images, settings, entries)
    const tried = new Set<string>()
    let lastError: unknown
    for (let attempt = 0; attempt < MAX_FAILOVER_ATTEMPTS; attempt += 1) {
      const { account, credentials } = await this.pool.getEffectiveAccount(
        tried.size > 0 ? tried : undefined,
        this.options.fetchFn ?? fetch,
        false,
        undefined,
        preferred === undefined ? undefined : { preferAccountIds: [preferred] },
      )
      tried.add(account.id)
      const sub = credentials.mode === 'subscription'
      const token = sub ? credentials.accessToken : credentials.apiKey
      if (token === null) {
        const missing = new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
        const hasAlt = typeof this.pool.hasAnotherAvailableAccount === 'function'
          && await this.pool.hasAnotherAvailableAccount(tried).catch(() => false)
        if (hasAlt) continue
        throw missing
      }
      const startedAt = Date.now()
      let emitted = false
      try {
        const url = entry.apiBackend === 'responses' ? grokResponsesUrl(sub) : grokChatCompletionsUrl(sub)
        const response = await this.postStream(requestOptions, url, body, sub, token, account.id, signal, activity)
        if (useAffinity) this.rememberAffinity(sessionId, account.id)
        if (entry.apiBackend === 'responses') {
          let usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number } | undefined
          try {
            for await (const chunk of parseResponsesStream(response, signal, new Set(), activity, undefined, { provider: PROVIDER_ID, model: options.model })) {
              if (chunk.type === 'usage') usage = chunk.usage
              if (chunk.type !== 'usage') emitted = true
              yield chunk
            }
          } finally {
            if (usage !== undefined) recordStreamUsage(options.sessionId, options.model, usage, startedAt)
          }
          return
        }
        if (response.body === null) throw new LlmError(t('sc.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
        const state = createGrokStreamState({ sessionId: options.sessionId, model: options.model })
        try {
          for await (const line of readStreamLines(response.body, { activity, cancelOnEarlyReturn: true })) {
            for (const chunk of processGrokStreamLine(line, state)) {
              if (chunk.type !== 'usage') emitted = true
              yield chunk
            }
            if (state.finished) return
          }
          if (!state.finished) {
            assertGrokStreamComplete(state)
            for (const chunk of closeGrokStream(state)) {
              if (chunk.type !== 'usage') emitted = true
              yield chunk
            }
          }
        } finally {
          const usage = readGrokCacheUsage(state)
          if (usage !== undefined) recordStreamUsage(options.sessionId, options.model, usage, startedAt)
        }
        return
      } catch (error) {
        lastError = error
        if (signal.aborted || emitted) throw error
        const candidate = error as { grokStatus?: number; status?: number; providerRetryAfterMs?: number }
        const status = candidate.grokStatus ?? candidate.status
        const isAuth = status === 401 || status === 403
        const isTransient = status === 429 || status === 408 || (status !== undefined && status >= 500)
        const isTransport = status === undefined && error instanceof LlmError && error.code === 'TRANSPORT'
        if (!isAuth && !isTransient && !isTransport) throw error
        const hasAlt = typeof this.pool.hasAnotherAvailableAccount === 'function'
          && await this.pool.hasAnotherAvailableAccount(tried).catch(() => false)
        if (isAuth) {
          await this.pool.markAuthFailed?.(account.id, 'Grok rejected the credential.').catch(() => undefined)
        } else if (isTransient && hasAlt) {
          const cooldown = status === 429 ? (candidate.providerRetryAfterMs ?? 60_000) : 30_000
          await this.pool.markCooldown?.(account.id, cooldown, 'Grok temporary limit').catch(() => undefined)
        }
        if (!hasAlt) throw error
      }
    }
    throw lastError instanceof Error ? lastError : new LlmError(PROVIDER_NAME + ': no usable account.', 'RATE_LIMIT')
  }
}

function recordStreamUsage(sessionId: string | undefined, model: string, usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }, startedAt: number): void {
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
    sessionId, provider: PROVIDER_ID, model,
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
