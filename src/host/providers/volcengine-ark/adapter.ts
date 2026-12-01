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
import { catalogModelOptions, resolveArkModel } from './model-catalog.ts'
import { ArkCredentialStore, ArkSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, arkChatCompletionsUrl, arkHeaders } from './types.ts'
import {
  arkCacheFieldRejected,
  assertArkStreamComplete,
  buildArkChatRequest,
  classifyArkFailure,
  closeArkStream,
  createArkStreamState,
  offloadOldestArkRequestImages,
  processArkStreamLine,
  readArkCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { arkPromptTokens, recordArkCacheUsage } from './cache-stats.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.volcengine-ark.retry')
const prefixRequests = new PrefixRequestCoordinator({ waitMs: 2500 })
const activityStore = promptCacheActivityStore(PROVIDER_ID)
/**
 * Ark publishes no cache TTL for the plans; the value below only drives the local
 * warmup heuristic and the composer hint, and never reaches the wire.
 */
const ASSUMED_CACHE_TTL_MS = 5 * 60_000
/**
 * Set once the plan endpoint has refused `prompt_cache_key`; from then on this process
 * sends no cache parameter at all. The doc describes the pay-as-you-go surface and the
 * plans serve a narrower one, so the field has to degrade rather than break a turn.
 */
let cacheKeyRejected = false

/**
 * `prompt_cache_key` for this request, or none.
 *
 * The value is the same unreadable prefix group key the coordinator already used: Ark
 * asks for an internal session id and forbids personal data, credentials or prompt text,
 * and reusing one derivation keeps the two mechanisms pinned to the same prefix.
 */
function arkCacheParams(override: PromptCacheOverride | undefined, groupKey: string | undefined): Record<string, unknown> {
  const policy = promptCachePolicyOf(PROVIDER_ID, override)
  if (groupKey === undefined || policy.mode === 'none' || cacheKeyRejected) return {}
  return { prompt_cache_key: groupKey }
}

export interface ArkAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class VolcengineArkAdapter extends LlmAdapter {
  private readonly store: ArkCredentialStore
  private readonly settingsStore: ArkSettingsStore
  private readonly options: ArkAdapterOptions
  /** Carries the main turn's effort into helper requests (compaction and friends). */
  private readonly effortMemory = new SessionEffortMemory()
  constructor(
    store: ArkCredentialStore = new ArkCredentialStore(),
    settingsStore: ArkSettingsStore = new ArkSettingsStore(),
    options: ArkAdapterOptions = {},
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
    const entry = resolveArkModel(model)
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
    const requestOptions = offloadOldestArkRequestImages(normalized, images)
    const groupKey = sharedPrefixGroupKey(PROVIDER_ID, requestOptions, settings.plan, 'single-key')
    const cacheParams = arkCacheParams(this.options.promptCache, groupKey)
    const built = buildArkChatRequest(requestOptions, images, settings, cacheParams)
    const startedAt = Date.now()
    const fetchWithRecovery = fetchWithContextBudgetRecovery(this.options.fetchFn ?? fetch)
    const send = (body: Record<string, unknown>) => fetchWithPrefixCoordination(
      fetchWithRecovery, prefixRequests, groupKey, undefined,
      arkChatCompletionsUrl(settings.plan),
      { method: 'POST', headers: { ...arkHeaders(credentials.apiKey), accept: 'text/event-stream' }, body: JSON.stringify(body), signal },
    )
    let response: Response
    try {
      response = await send(built.body)
      activity?.pulse()
      if (!response.ok && Object.keys(cacheParams).length > 0 && (response.status === 400 || response.status === 422)) {
        const detail = (await response.text().catch(() => '')).slice(0, 600)
        if (!arkCacheFieldRejected(detail)) throw classifyArkFailure(response.status, detail)
        cacheKeyRejected = true
        response = await send(buildArkChatRequest(requestOptions, images, settings).body)
        activity?.pulse()
      }
    } catch (error) {
      if (error instanceof LlmError) throw error
      if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
      throw new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }), 'TRANSPORT', { cause: error })
    }
    if (!response.ok) throw classifyArkFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    if (response.body === null) throw new LlmError(t('sc.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = createArkStreamState({ sessionId: options.sessionId, model: options.model })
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
          for (const chunk of processArkStreamLine(line, state)) yield chunk
          if (state.finished) return
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') for (const line of buffer.split('\n')) for (const chunk of processArkStreamLine(line, state)) yield chunk
      if (!state.finished) {
        assertArkStreamComplete(state)
        for (const chunk of closeArkStream(state)) yield chunk
      }
    } finally {
      const usage = readArkCacheUsage(state)
      if (usage !== undefined) {
        recordArkCacheUsage(usage)
        const totalTokens = arkPromptTokens(usage)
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

export function readArkCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  const activity = activityStore.read(sessionId)
  if (activity === undefined) return null
  const decision = evaluateCacheHint({
    now: Date.now(), lastActiveAt: activity.lastActiveAt, totalTokens: activity.totalTokens,
    ttlMs: ASSUMED_CACHE_TTL_MS, minTokensToHint: 100_000,
  })
  return decision.kind === 'hint' ? { idleMs: decision.idleMs, totalTokens: decision.totalTokens } : null
}
export { PROVIDER_ID, PROVIDER_NAME }
