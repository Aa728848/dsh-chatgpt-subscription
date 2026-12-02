import { createHash } from 'node:crypto'
import {
  LlmAdapter,
  ReasoningEffortId,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions as CommonGenerateOptions } from '../../common/llm-compat.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { isHttpContextOverflow } from '../../common/context-overflow.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import {
  NO_RESOLVED_IMAGES,
  requestImageTargetOrOriginal,
  resolveRequestImages,
  type AttachmentImageReader,
} from '../../common/request-images.ts'
import { parseResponsesStream } from '../codex-chatgpt/responses-client.ts'
import {
  chatGptApiModelOptions,
  convergeChatGptApiSelection,
  resolveChatGptApiModel,
  type ChatGptApiModelEntry,
} from './model-catalog.ts'
import { ChatGptApiAccountPool, type ChatGptApiPoolAccount } from './account-pool.ts'
import { ChatGptApiCatalogManager } from './catalog-manager.ts'
import type { ChatGptApiSettings, ChatGptApiSettingsStore } from './token-store.ts'
import {
  buildChatGptApiHeaders,
  classifyChatGptApiResponse,
  chatGptApiErrorDetail,
} from './client.ts'
import { buildChatGptApiRequest } from './mapper.ts'
import { ChatGptApiCacheStats } from './cache-stats.ts'
import { ChatGptApiAffinityStore } from './affinity-store.ts'
import {
  CHATGPT_API_RESPONSES_PATH,
  PROVIDER_ID,
  PROVIDER_NAME,
  chatGptApiSafeDetail,
} from './types.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal', maxRetries: 3,
  retryableCodes: ['RATE_LIMIT', 'SERVER_ERROR', 'SERVER', 'NETWORK', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.chatgpt-api.retry')

const MAX_FAILOVER_ATTEMPTS = 5
const MAX_COOLDOWN_MS = 60 * 60_000

/** Endpoint+model pairs that refused automatic compaction stay refused for this process. */
const serverCompactionRejected = new Set<string>()
export function resetChatGptApiServerCompactionLatch(): void { serverCompactionRejected.clear() }

export interface ChatGptApiAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  cacheStats?: ChatGptApiCacheStats
  affinityStore?: ChatGptApiAffinityStore
}

interface ClassifiedError extends LlmError {
  status?: number
  chatgptApiStatus?: number
  chatgptApiBody?: string
}

interface StreamFailure { response: Response; body: string }

function retryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined
}

function isCompactionUnsupported(body: string): boolean {
  const text = body.toLowerCase()
  return (text.includes('context_management') || text.includes('compaction'))
    && (text.includes('not supported') || text.includes('unsupported') || text.includes('unknown parameter') || text.includes('invalid'))
}

function sessionCacheKey(sessionId: unknown): string | undefined {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  return 'chatgpt-api:' + createHash('sha256').update(sessionId).digest('hex').slice(0, 40)
}

function finishWithProvider(chunk: StreamChunk): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const replay = typeof chunk.replayState === 'object' && chunk.replayState !== null && !Array.isArray(chunk.replayState)
    ? chunk.replayState as unknown as Record<string, unknown>
    : {}
  const response = typeof replay.response === 'object' && replay.response !== null && !Array.isArray(replay.response)
    ? replay.response as Record<string, unknown>
    : {}
  return { ...chunk, replayState: { ...replay, response: { ...response, provider: PROVIDER_ID } } }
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
    this.fetchFn = options.fetchFn ?? fetch
    this.cacheStats = options.cacheStats ?? new ChatGptApiCacheStats()
    this.affinity = options.affinityStore ?? new ChatGptApiAffinityStore()
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }
  providerRetryPolicy(): ResolvedRetryPolicy { return RETRY_POLICY }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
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
    const contextWindow = settings.contextWindowOverrides[entry.id] ?? entry.contextWindow
    return {
      ...this.modelInfo(provider, entry, settings),
      context: { contextWindow },
      ...outputReservation(contextWindow, entry.maxOutputTokens),
    }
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
    const configured = settings.defaultReasoningEffort
    const defaultEffort = configured !== null && (entry.reasoningEfforts as readonly string[]).includes(configured)
      ? ReasoningEffortId(configured) : undefined
    return {
      provider, id: entry.id, name: entry.name,
      inputModalities: entry.supportsImages ? ['text', 'image'] : ['text'],
      context: { contextWindow: settings.contextWindowOverrides[entry.id] ?? entry.contextWindow },
      ...(entry.reasoningEfforts.length === 0 ? {} : {
        reasoning: {
          efforts: entry.reasoningEfforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })),
          ...(defaultEffort === undefined ? {} : { defaultEffort }),
        },
      }),
    }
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
    // DSH 0.1.7+ delivers each result as a role:'tool' message. Normalize at the
    // adapter boundary so the mapper answers that call with function_call_output
    // instead of forwarding an unsupported 'tool' role to the Responses API.
    const commonOptions = normalizeGenerateOptions(options)
    const images = this.options.attachments === undefined
      ? NO_RESOLVED_IMAGES
      : await resolveRequestImages(commonOptions, this.options.attachments, signal)
    const sessionId = typeof (options as { sessionId?: unknown }).sessionId === 'string'
      ? (options as { sessionId: string }).sessionId : undefined
    const cacheKey = sessionCacheKey(sessionId)
    const preferred = sessionId === undefined ? undefined : await this.affinity.get(sessionId)
    const tried = new Set<string>()
    let lastError: unknown
    for (let attempt = 0; attempt < MAX_FAILOVER_ATTEMPTS; attempt += 1) {
      const { account, credentials } = await this.pool.getEffectiveAccount(
        tried, this.fetchFn, false, undefined,
        preferred === undefined ? undefined : { preferAccountIds: [preferred] },
      )
      tried.add(account.id)
      try {
        const response = await this.openWithCompactionFallback(commonOptions, images, entry, settings, credentials, cacheKey, signal, account)
        if (sessionId !== undefined) this.affinity.set(sessionId, account.id)
        for await (const chunk of parseResponsesStream(response, signal, new Set(), activity)) {
          if (chunk.type === 'usage') this.cacheStats.record(chunk.usage)
          yield finishWithProvider(chunk)
        }
        return
      } catch (error) {
        lastError = error
        if (signal.aborted) throw error
        const status = this.statusOf(error)
        if (status === 401 || status === 403) {
          await this.pool.markAuthFailed(account.id, 'OpenAI rejected the API key.', 'invalid').catch(() => undefined)
        } else if (status === 429 || (status !== undefined && status >= 500) || status === 408) {
          const cooldown = status === 429 ? Math.min(this.retryAfterOf(error) ?? 60_000, MAX_COOLDOWN_MS) : 30_000
          await this.pool.markCooldown(account.id, cooldown, 'ChatGPT API requested a temporary cooldown.').catch(() => undefined)
        }
        if (!(await this.pool.hasAnotherAvailableAccount(tried))) throw error
      }
    }
    throw lastError instanceof Error ? lastError : new LlmError('ChatGPT API had no usable account.', 'AUTH')
  }

  private async openWithCompactionFallback(
    options: CommonGenerateOptions,
    images: Parameters<typeof buildChatGptApiRequest>[1],
    entry: ChatGptApiModelEntry,
    settings: ChatGptApiSettings,
    credentials: ChatGptApiPoolAccount['credentials'],
    cacheKey: string | undefined,
    signal: AbortSignal,
    _account: ChatGptApiPoolAccount,
  ): Promise<Response> {
    const send = async (serverCompaction: boolean): Promise<StreamFailure> => {
      const body = buildChatGptApiRequest(options, images, {
        entry, settings: { ...settings, serverCompaction }, ...(cacheKey === undefined ? {} : { promptCacheKey: cacheKey }),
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
      error.chatgptApiBody = result.body
      if (isHttpContextOverflow(result.response.status, chatGptApiErrorDetail(result.response.status, result.body, credentials.apiKey))) {
        throw error
      }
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
    return typeof candidate.providerRetryAfterMs === 'number' ? candidate.providerRetryAfterMs : retryAfterMs(null)
  }
}

/** Exported for the status card and tests; no credential is included. */
export function chatGptApiModelRows(entries: readonly ChatGptApiModelEntry[], settings: ChatGptApiSettings, live: boolean) {
  return chatGptApiModelOptions(entries, settings, live)
}
