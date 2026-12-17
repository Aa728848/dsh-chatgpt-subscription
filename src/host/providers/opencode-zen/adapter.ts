import { readStreamLines } from '../../common/sse-reader.ts'
import {
  LlmAdapter,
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
import { GatewaySummaryRequests } from '../_shared/gateway-responses.ts'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions as NormalizedGenerateOptions } from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { sharedPrefixGroupKey, withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { recordCacheWarmupUsage } from '../../runtime/cache-warmup/index.ts'
import { evaluateCacheHint } from '../../common/cache-hint.ts'
import { requestImageTargetOrOriginal, resolveRequestImages, type AttachmentImageReader } from '../../common/request-images.ts'
import { buildResolvedRegionalModelInfo, toRegionalModelInfo } from '../_shared/regional-adapter.ts'
import {
  OPENCODE_ZEN_MODEL_CATALOG,
  openCodeZenModelOptions,
  resolveOpenCodeZenModel,
  type OpenCodeZenCatalogManager,
  type OpenCodeZenModelEntry,
} from './model-catalog.ts'
import { OpenCodeZenCredentialStore, OpenCodeZenSettingsStore, type OpenCodeZenSettings } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, openCodeZenHeaders, openCodeZenSessionId } from './types.ts'
import { classifyOpenCodeZenFailure, offloadOldestOpenCodeZenRequestImages, openCodeZenErrorDetail } from './mapper.ts'
import { streamOpenCodeZenResponses } from './mapper-responses.ts'
import type { OpenCodeZenUsageMetadata } from './mapper-shared.ts'
import { createOpenCodeZenLineDriver, isOpenCodeZenProtocolUnsupported, openCodeZenProtocolTarget } from './protocol.ts'
import { lockedProtocolMessage, resolveProtocol } from '../../../shared/protocol-preference.ts'
import { openCodeZenPromptTokens, recordOpenCodeZenCacheUsage } from './cache-stats.ts'
import { OpenCodeZenRequestCompressor, fetchWithOpenCodeZenRequestCompression } from './request-compression.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT', 'SERVER', 'SERVER_ERROR', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.opencode-zen.retry')
const prefixRequests = new PrefixRequestCoordinator({ waitMs: 2500 })
const activityStore = promptCacheActivityStore(PROVIDER_ID)
/**
 * Zen publishes no cache TTL. This value only drives the local warmup heuristic and the
 * composer hint; it never reaches the wire, so a wrong guess costs a hint, not a request.
 */
const ASSUMED_CACHE_TTL_MS = 5 * 60_000

export interface OpenCodeZenAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
  catalog?: OpenCodeZenCatalogManager
}

export class OpenCodeZenAdapter extends LlmAdapter {
  private readonly summaries = new GatewaySummaryRequests()
  private readonly requestCompressor = new OpenCodeZenRequestCompressor()
  private readonly store: OpenCodeZenCredentialStore
  private readonly settingsStore: OpenCodeZenSettingsStore
  private readonly catalog: OpenCodeZenCatalogManager | undefined
  private readonly options: OpenCodeZenAdapterOptions
  private readonly effortMemory = new SessionEffortMemory()
  constructor(
    store: OpenCodeZenCredentialStore = new OpenCodeZenCredentialStore(),
    settingsStore: OpenCodeZenSettingsStore = new OpenCodeZenSettingsStore(),
    options: OpenCodeZenAdapterOptions = {},
  ) {
    super()
    this.store = store
    this.settingsStore = settingsStore
    this.catalog = options.catalog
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
  private entries(): readonly OpenCodeZenModelEntry[] {
    return this.catalog?.entriesNow() ?? OPENCODE_ZEN_MODEL_CATALOG
  }
  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const settings = await this.settingsStore.read()
    if (!settings.enabled) return []
    const options = openCodeZenModelOptions(this.entries(), settings)
    // An explicit selection is user intent even before the first live catalog fetch;
    // ignoring it made a keyless install keep showing models the user had switched off.
    const visible = settings.enabledModelIds === null ? options : options.filter(model => model.enabled)
    return visible.map(model => toRegionalModelInfo(provider || PROVIDER_ID, model))
  }
  resolveEntry(model: string): OpenCodeZenModelEntry {
    return this.entries().find(candidate => candidate.id === model) ?? resolveOpenCodeZenModel(model)
  }
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settingsStore.read()
    const entry = this.resolveEntry(model)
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
    yield* wrapStreamWithWatchdog(
      (signal, activity) => this.requestStream(followed, signal, activity),
      options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME,
    )
  }
  private async *requestStream(options: GenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const settings: OpenCodeZenSettings = await this.settingsStore.read()
    const credentials = await this.store.read().catch(() => null)
    const entry = this.resolveEntry(options.model)
    if (credentials?.apiKey == null && !entry.free) {
      throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
    }
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options) as NormalizedGenerateOptions, this.options.promptCache)
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestOpenCodeZenRequestImages(normalized, images)
    const startedAt = Date.now()
    const headers = { ...openCodeZenHeaders(credentials, openCodeZenSessionId(options.sessionId)), accept: 'text/event-stream' }
    const tier = credentials?.apiKey == null ? 'keyless' : 'keyed'
    // Auto keeps the listing's shape with chat fallback; a concrete line selection is strict.
    const resolved = resolveProtocol(entry.protocol, settings.protocol)
    let protocol = resolved.protocol
    let response: Response
    try {
      for (;;) {
        const target = openCodeZenProtocolTarget(protocol, requestOptions, images, entry, settings)
        response = await this.summaries.send(target.body, target.url, credentials?.apiKey ?? '', signal, body =>
          fetchWithPrefixCoordination(
            fetchWithContextBudgetRecovery(fetchWithOpenCodeZenRequestCompression(this.options.fetchFn ?? fetch, this.requestCompressor)),
            prefixRequests, sharedPrefixGroupKey(PROVIDER_ID, requestOptions, protocol, tier), undefined,
            target.url,
            { method: 'POST', headers, body, signal },
          ))
        if (protocol !== 'chat-completions' && !response.ok) {
          const detail = await response.clone().text().catch(() => '')
          if (isOpenCodeZenProtocolUnsupported(response.status, detail)) {
            if (resolved.strict) {
              const failure = classifyOpenCodeZenFailure(response.status, detail)
              const safeDetail = credentials?.apiKey ? openCodeZenErrorDetail(detail).split(credentials.apiKey).join('[REDACTED]') : openCodeZenErrorDetail(detail)
              throw new LlmError(lockedProtocolMessage(protocol, response.status, safeDetail), failure.code, { status: response.status })
            }
            protocol = 'chat-completions'
            continue
          }
        }
        break
      }
      activity?.pulse()
    } catch (error) {
      if (error instanceof LlmError) throw error
      if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
      throw new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }), 'TRANSPORT', { cause: error })
    }
    if (!response.ok) throw classifyOpenCodeZenFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    let measured: OpenCodeZenUsageMetadata | null = null
    // One measurement path for all three shapes: the usage chunk is the contract, and the
    // Responses reader's own metadata only fills in when the stream carried no usage event.
    const measure = (chunks: StreamChunk[]): StreamChunk[] => {
      for (const chunk of chunks) {
        if (chunk.type !== 'usage') continue
        measured = {
          inputTokens: chunk.usage.inputTokens,
          outputTokens: chunk.usage.outputTokens,
          cacheReadTokens: chunk.usage.cacheReadTokens ?? 0,
          cacheWriteTokens: chunk.usage.cacheWriteTokens ?? 0,
          reasoningTokens: chunk.usage.reasoningTokens ?? 0,
        }
      }
      return chunks
    }
    try {
      if (protocol === 'responses') {
        for await (const chunk of streamOpenCodeZenResponses(response, signal, activity, usage => { if (usage !== null) measured = usage })) {
          for (const next of measure([chunk])) yield next
        }
        return
      }
      if (response.body === null) throw new LlmError(t('sc.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
      const driver = createOpenCodeZenLineDriver(protocol)
      for await (const line of readStreamLines(response.body, { activity, cancelOnEarlyReturn: true })) {
        for (const chunk of measure(driver.process(line))) yield chunk
        if (driver.finished()) return
      }
      if (!driver.finished()) {
        driver.assertComplete()
        for (const chunk of measure(driver.close())) yield chunk
      }
      return
    } finally {
      const usage = measured as OpenCodeZenUsageMetadata | null
      if (usage !== null) {
        recordOpenCodeZenCacheUsage(usage)
        const totalTokens = openCodeZenPromptTokens(usage)
        activityStore.record(options.sessionId, totalTokens, startedAt)
        if (options.sessionId !== undefined) recordCacheWarmupUsage({
          sessionId: options.sessionId, provider: PROVIDER_ID, model: options.model,
          inputTokens: usage.inputTokens, cacheReadTokens: usage.cacheReadTokens,
          outputTokens: usage.outputTokens, totalTokens, at: startedAt,
          cacheTtlMs: ASSUMED_CACHE_TTL_MS, blockAlignedContinuation: false,
        })
      }
    }
  }
}

export function readOpenCodeZenCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  const activity = activityStore.read(sessionId)
  if (activity === undefined) return null
  const decision = evaluateCacheHint({
    now: Date.now(), lastActiveAt: activity.lastActiveAt, totalTokens: activity.totalTokens,
    ttlMs: ASSUMED_CACHE_TTL_MS, minTokensToHint: 100_000,
  })
  return decision.kind === 'hint' ? { idleMs: decision.idleMs, totalTokens: decision.totalTokens } : null
}
export { PROVIDER_ID, PROVIDER_NAME }
