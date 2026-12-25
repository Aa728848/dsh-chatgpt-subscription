import { createHash } from 'node:crypto'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions as CommonGenerateOptions } from '../../common/llm-compat.ts'
import { openAiGptReservedOutputTokens } from '../../common/openai-gpt-defaults.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { createPooledKeyRetryPolicy } from '../_shared/pooled-key-adapter.ts'
import { buildResolvedRegionalModelInfo } from '../_shared/regional-adapter.ts'
import {
  MAX_REQUEST_IMAGE_BYTES,
  NO_RESOLVED_IMAGES,
  offloadOldestRequestImages,
  requestImageTargetOrOriginal,
  resolveRequestImages,
  type AttachmentImageReader,
} from '../../common/request-images.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { parseResponsesStream } from '../codex-chatgpt/responses-client.ts'
import { ChatGptApiRequestCompressor, fetchWithChatGptApiRequestCompression } from './request-compression.ts'
import {
  chatGptApiContextWindow,
  chatGptApiModelOptions,
  convergeChatGptApiSelection,
  resolveChatGptApiModel,
  type ChatGptApiModelEntry,
} from './model-catalog.ts'
import { ChatGptApiAccountPool, type ChatGptApiPoolAccount } from './account-pool.ts'
import { ChatGptApiCatalogManager } from './catalog-manager.ts'
import type { ChatGptApiSettings, ChatGptApiSettingsStore } from './token-store.ts'
import { buildChatGptApiHeaders, classifyChatGptApiResponse } from './client.ts'
import { buildChatGptApiRequest } from './mapper.ts'
import { NO_RESOLVED_AUDIO, requestHasAudio, resolveRequestAudio, type ResolvedRequestAudios } from '../../common/audio-request.ts'
import { projectAudioReadHistory } from '../../common/audio-read-history.ts'
import { codexModelSupportsAudioInput, codexModelSupportsVideoRead } from '../../../shared/model-catalog.ts'
import { videoReadAvailable } from '../../common/video-read-tool.ts'
import { ChatGptApiCacheStats } from './cache-stats.ts'
import { ChatGptApiAffinityStore } from './affinity-store.ts'
import { isPersistentReasoningRequest } from '../../../shared/persistent-mode.ts'
import {
  CHATGPT_API_RESPONSES_PATH,
  PROVIDER_ID,
  PROVIDER_NAME,
  chatGptApiSafeDetail,
} from './types.ts'

const RETRY_POLICY = createPooledKeyRetryPolicy(
  ['RATE_LIMIT', 'SERVER_ERROR', 'SERVER', 'NETWORK', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  'dsh-chatgpt-subscription.chatgpt-api.retry',
)

const MAX_FAILOVER_ATTEMPTS = 5
const MAX_COOLDOWN_MS = 60 * 60_000
/** An aborted local consumer must not leave a 24-hour background job running and billing. */
const BACKGROUND_CANCEL_TIMEOUT_MS = 10_000

/** Endpoint+model pairs that refused automatic compaction stay refused for this process. */
const serverCompactionRejected = new Set<string>()
export function resetChatGptApiServerCompactionLatch(): void { serverCompactionRejected.clear() }

export interface ChatGptApiAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader & Partial<Pick<AttachmentStore, 'readFileStream'>>
  cacheStats?: ChatGptApiCacheStats
  affinityStore?: ChatGptApiAffinityStore
  cacheAffinity?: () => boolean
  promptCache?: PromptCacheOverride
}

interface ClassifiedError extends LlmError {
  status?: number
  chatgptApiStatus?: number
  chatgptApiBody?: string
}

interface StreamFailure { response: Response; body: string }

function isCompactionUnsupported(body: string): boolean {
  const text = body.toLowerCase()
  return (text.includes('context_management') || text.includes('compaction'))
    && (text.includes('not supported') || text.includes('unsupported') || text.includes('unknown parameter') || text.includes('invalid'))
}

function sessionCacheKey(sessionId: unknown): string | undefined {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  return 'chatgpt-api:' + createHash('sha256').update(sessionId).digest('hex').slice(0, 40)
}

function finishWithProvider(chunk: StreamChunk, model?: string): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const replay = typeof chunk.replayState === 'object' && chunk.replayState !== null && !Array.isArray(chunk.replayState)
    ? chunk.replayState as unknown as Record<string, unknown>
    : {}
  const response = typeof replay.response === 'object' && replay.response !== null && !Array.isArray(replay.response)
    ? replay.response as Record<string, unknown>
    : {}
  return {
    ...chunk,
    replayState: {
      ...replay,
      response: {
        ...response,
        provider: PROVIDER_ID,
        ...(model !== undefined && model.trim() !== '' ? { model: model.trim() } : {}),
      },
    },
  }
}

export class ChatGptApiAdapter extends LlmAdapter {
  private readonly pool: ChatGptApiAccountPool
  private readonly fetchFn: typeof fetch
  private readonly cacheStats: ChatGptApiCacheStats
  private readonly affinity: ChatGptApiAffinityStore

  constructor(
    pool: ChatGptApiAccountPool,
    private readonly settingsStore: ChatGptApiSettingsStore,
    private readonly catalog: ChatGptApiCatalogManager,
    private readonly options: ChatGptApiAdapterOptions = {},
  ) {
    super()
    this.pool = pool
    this.fetchFn = fetchWithChatGptApiRequestCompression(options.fetchFn ?? fetch, new ChatGptApiRequestCompressor())
    this.cacheStats = options.cacheStats ?? new ChatGptApiCacheStats()
    this.affinity = options.affinityStore ?? new ChatGptApiAffinityStore()
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }
  providerRetryPolicy(): ResolvedRetryPolicy { return RETRY_POLICY }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image, undefined, MAX_REQUEST_IMAGE_BYTES)
  }

  async listModels(provider?: string): Promise<readonly LlmResolvedModelInfo[]> {
    const [settings, account] = await Promise.all([this.settingsStore.read(), this.pool.stableAccount()])
    await this.catalog.warm()
    if (!settings.enabled || account === null) return []
    const snapshot = this.catalog.snapshot()
    const allowed = convergeChatGptApiSelection(snapshot.entries, settings, snapshot.live)
    return snapshot.entries.filter(entry => allowed.has(entry.id))
      .map(entry => this.modelInfo(provider || PROVIDER_ID, entry, settings))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError('ChatGPT API model resolution was aborted.', 'ABORTED')
    const settings = await this.settingsStore.read()
    await this.catalog.warm()
    const entry = resolveChatGptApiModel(model, this.catalog.snapshot().entries)
    const contextWindow = chatGptApiContextWindow(entry, settings.contextWindowOverrides)
    const reservedOutputTokens = openAiGptReservedOutputTokens(entry.id, entry.maxOutputTokens)
    return {
      ...this.modelInfo(provider, entry, settings),
      context: { contextWindow },
      ...(reservedOutputTokens === undefined ? {} : outputReservation(contextWindow, reservedOutputTokens)),
    }
  }

  /**
   * Whether an automatic or requested compaction should leave the choice to the
   * Responses endpoint. A refused endpoint pair is released to DSH's local fallback.
   */
  async serverCompactionOwns(model: string): Promise<boolean> {
    const settings = await this.settingsStore.read()
    if (!settings.serverCompaction) return false
    const entry = resolveChatGptApiModel(model, this.catalog.snapshot().entries)
    if (!entry.supportsServerCompaction) return false
    const suffix = '\n' + entry.id
    for (const scope of serverCompactionRejected) {
      if (scope.endsWith(suffix)) return false
    }
    return true
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal)
    const entry = resolveChatGptApiModel(resolved.id, this.catalog.snapshot().entries)
    return { model: resolved, stream: options => this.streamWithEntry(options, entry) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await this.catalog.warm()
    const entry = resolveChatGptApiModel(options.model, this.catalog.snapshot().entries)
    yield* this.streamWithEntry(options, entry)
  }

  private modelInfo(provider: string, entry: ChatGptApiModelEntry, settings: ChatGptApiSettings): LlmResolvedModelInfo {
    const info = buildResolvedRegionalModelInfo({
      provider, model: entry.id, name: entry.name, supportsImages: entry.supportsImages,
      contextWindowOverride: settings.contextWindowOverrides[entry.id], defaultContextWindow: chatGptApiContextWindow(entry),
      efforts: entry.reasoningEfforts, configuredEffort: settings.defaultReasoningEffort, toolUpdate: null,
    })
    // Audio is stated per model in the shipped table; a live id it never heard of gets none.
    // Video rides the API's client-executed video_read, answered by local ffmpeg.
    const modalities = [
      ...(info.inputModalities ?? ['text']),
      ...(codexModelSupportsAudioInput(entry.id) ? ['audio' as const] : []),
      ...(settings.videoRead !== false && videoReadAvailable() && codexModelSupportsVideoRead(entry.id) ? ['video' as const] : []),
    ]
    return modalities.length === (info.inputModalities ?? ['text']).length ? info : { ...info, inputModalities: modalities }
  }

  private async *streamWithEntry(options: GenerateOptions, entry: ChatGptApiModelEntry): AsyncIterable<StreamChunk> {
    yield* wrapStreamWithWatchdog(
      (signal, activity) => this.requestStream(options, entry, signal, activity),
      options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME,
    )
  }

  private async *requestStream(
    options: GenerateOptions,
    entry: ChatGptApiModelEntry,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncIterable<StreamChunk> {
    const settings = await this.settingsStore.read()
    // The harness delivers each tool result as a role:'tool' message. Normalize at the
    // adapter boundary so the mapper answers with function_call_output instead of
    // forwarding an unsupported 'tool' role to the Responses API.
    const normalized = projectAudioReadHistory(normalizeGenerateOptions(options))
    const images = this.options.attachments === undefined
      ? NO_RESOLVED_IMAGES
      : await resolveRequestImages(normalized, this.options.attachments, signal, undefined, MAX_REQUEST_IMAGE_BYTES)
    const commonOptions = offloadOldestRequestImages(normalized, MAX_REQUEST_IMAGE_BYTES, images)
    const audio = codexModelSupportsAudioInput(entry.id) && requestHasAudio(commonOptions)
      ? await resolveRequestAudio(commonOptions, this.options.attachments, signal)
      : NO_RESOLVED_AUDIO
    const sessionId = typeof (options as { sessionId?: unknown }).sessionId === 'string'
      ? (options as { sessionId: string }).sessionId : undefined
    const cacheKey = sessionCacheKey(sessionId)
    const cachePolicy = promptCachePolicyOf(PROVIDER_ID, this.options.promptCache)
    const useAffinity = cachePolicy.affinity && (this.options.cacheAffinity?.() ?? true)
    const preferred = useAffinity && sessionId !== undefined ? await this.affinity.get(sessionId) : undefined
    const tried = new Set<string>()
    const persistent = isPersistentReasoningRequest(options)
    let lastError: unknown
    for (let attempt = 0; attempt < MAX_FAILOVER_ATTEMPTS; attempt += 1) {
      const { account, credentials } = await this.pool.getEffectiveAccount(
        tried, this.fetchFn, false, undefined,
        preferred === undefined ? undefined : { preferAccountIds: [preferred] },
      )
      tried.add(account.id)
      let emitted = false
      let backgroundResponseId: string | undefined
      let responseSettled = false
      try {
        const response = await this.openWithCompactionFallback(commonOptions, images, audio, entry, settings, credentials, cacheKey, signal, account)
        if (useAffinity && sessionId !== undefined) this.affinity.set(sessionId, account.id)
        const streamOptions = persistent ? {
          onResponseId: (id: string) => { backgroundResponseId = id },
          onResponseSettled: () => { responseSettled = true },
          resumeResponseStream: (id: string, cursor: number, resumeSignal?: AbortSignal) =>
            this.resumeBackgroundResponse(credentials, id, cursor, resumeSignal),
        } : undefined
        for await (const chunk of parseResponsesStream(response, signal, new Set(), activity, undefined, streamOptions)) {
          if (chunk.type === 'usage') this.cacheStats.record(chunk.usage)
          if (chunk.type !== 'usage') emitted = true
          yield finishWithProvider(chunk, options.model)
        }
        return
      } catch (error) {
        lastError = error
        // Once a background job exists, re-posting would start a second billable 24-hour job.
        if (signal.aborted || emitted || backgroundResponseId !== undefined) throw error
        const status = this.statusOf(error)
        const isAuth = status === 401 || status === 403
        const isTransientHttp = status === 429 || status === 408 || (status !== undefined && status >= 500)
        // Request-shape / client errors (e.g. 400 context overflow, 404, 422) never fail over across keys.
        const isTransport = status === undefined && error instanceof LlmError
          && (error.code === 'TRANSPORT' || error.code === 'NETWORK' || error.code === 'TIMEOUT')
        if (!isAuth && !isTransientHttp && !isTransport) throw error
        const hasAlternative = await this.pool.hasAnotherAvailableAccount(tried)
        if (isAuth) {
          await this.pool.markAuthFailed(account.id, 'OpenAI rejected the API key.', 'invalid').catch(() => undefined)
        } else if (isTransientHttp && hasAlternative) {
          const cooldown = status === 429 ? Math.min(this.retryAfterOf(error) ?? 60_000, MAX_COOLDOWN_MS) : 30_000
          await this.pool.markCooldown(account.id, cooldown, 'ChatGPT API requested a temporary cooldown.').catch(() => undefined)
        }
        if (!hasAlternative) throw error
      } finally {
        if (persistent && backgroundResponseId !== undefined && !responseSettled) {
          await this.cancelBackgroundResponse(credentials, backgroundResponseId)
        }
      }
    }
    throw lastError instanceof Error ? lastError : new LlmError('ChatGPT API had no usable account.', 'AUTH')
  }

  /** Reopen the same background response after an SSE drop; never submit its input again. */
  private async resumeBackgroundResponse(
    credentials: ChatGptApiPoolAccount['credentials'],
    responseId: string,
    startingAfter: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = credentials.baseUrl.replace(/\/+$/, '') + CHATGPT_API_RESPONSES_PATH + '/' + encodeURIComponent(responseId)
      + '?stream=true&starting_after=' + encodeURIComponent(String(startingAfter))
    let response: Response
    try {
      response = await this.fetchFn(url, { method: 'GET', headers: buildChatGptApiHeaders(credentials.apiKey, true), signal })
    } catch (error) {
      if (signal?.aborted) throw new LlmError('ChatGPT API background resume was aborted.', 'ABORTED', { cause: error })
      throw new LlmError('ChatGPT API background resume failed: ' + chatGptApiSafeDetail(error, credentials.apiKey), 'TRANSPORT', { cause: error })
    }
    if (response.ok) return response
    throw classifyChatGptApiResponse(response, credentials.apiKey, await response.text().catch(() => ''))
  }

  /** Best-effort stop for an accepted background job whose local consumer went away. */
  private async cancelBackgroundResponse(credentials: ChatGptApiPoolAccount['credentials'], responseId: string): Promise<void> {
    try {
      const response = await this.fetchFn(
        credentials.baseUrl.replace(/\/+$/, '') + CHATGPT_API_RESPONSES_PATH + '/' + encodeURIComponent(responseId) + '/cancel',
        { method: 'POST', headers: buildChatGptApiHeaders(credentials.apiKey, false), signal: AbortSignal.timeout(BACKGROUND_CANCEL_TIMEOUT_MS) },
      )
      await response.text().catch(() => undefined)
    } catch {
      // The original abort/timeout wins; cancel is idempotent and avoids turning cleanup into a new failure.
    }
  }

  private async openWithCompactionFallback(
    options: CommonGenerateOptions,
    images: Parameters<typeof buildChatGptApiRequest>[1],
    audio: ResolvedRequestAudios,
    entry: ChatGptApiModelEntry,
    settings: ChatGptApiSettings,
    credentials: ChatGptApiPoolAccount['credentials'],
    cacheKey: string | undefined,
    signal: AbortSignal,
    _account: ChatGptApiPoolAccount,
  ): Promise<Response> {
    const send = async (serverCompaction: boolean): Promise<StreamFailure> => {
      const body = buildChatGptApiRequest(options, images, {
        entry, settings: { ...settings, serverCompaction }, ...(cacheKey === undefined ? {} : { promptCacheKey: cacheKey }), audio,
        videoRead: settings.videoRead !== false && videoReadAvailable() && codexModelSupportsVideoRead(entry.id),
      })
      const response = await this.fetchFn(credentials.baseUrl.replace(/\/+$/, '') + CHATGPT_API_RESPONSES_PATH, {
        method: 'POST',
        headers: buildChatGptApiHeaders(credentials.apiKey, true),
        body: JSON.stringify(body),
        signal,
      }).catch((error: unknown) => {
        if (signal.aborted) throw new LlmError('ChatGPT API request was aborted.', 'ABORTED')
        throw new LlmError('ChatGPT API request failed: ' + chatGptApiSafeDetail(error, credentials.apiKey), 'TRANSPORT')
      })
      if (response.ok) return { response, body: '' }
      return { response, body: await response.text().catch(() => '') }
    }
    const compactionScope = credentials.baseUrl + '\n' + entry.id
    const compactionEnabled = settings.serverCompaction && !serverCompactionRejected.has(compactionScope)
    let result = await send(compactionEnabled)
    if (!result.response.ok && result.response.status === 400 && compactionEnabled && isCompactionUnsupported(result.body)) {
      serverCompactionRejected.add(compactionScope)
      result = await send(false)
    }
    if (!result.response.ok) {
      const error = classifyChatGptApiResponse(result.response, credentials.apiKey, result.body) as ClassifiedError
      error.chatgptApiStatus = result.response.status
      error.chatgptApiBody = result.body
      throw error
    }
    return result.response
  }

  private statusOf(error: unknown): number | undefined {
    const candidate = error as Partial<ClassifiedError>
    return candidate.chatgptApiStatus ?? candidate.status
  }

  private retryAfterOf(error: unknown): number | undefined {
    const candidate = error as { providerRetryAfterMs?: unknown }
    return typeof candidate.providerRetryAfterMs === 'number' ? candidate.providerRetryAfterMs : undefined
  }
}

/** Exported for the status card and tests; no credential is included. */
export function chatGptApiModelRows(entries: readonly ChatGptApiModelEntry[], settings: ChatGptApiSettings, live: boolean) {
  return chatGptApiModelOptions(entries, settings, live)
}
