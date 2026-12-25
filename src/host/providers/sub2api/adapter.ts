import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { GatewaySummaryRequests } from '../_shared/gateway-responses.ts'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions as NormalizedGenerateOptions, type TokenUsage } from '../../common/llm-compat.ts'
import { withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { isAuxiliaryRequest } from '../../common/prefix-request-coordinator.ts'
import { createPooledKeyRetryPolicy } from '../_shared/pooled-key-adapter.ts'
import { buildResolvedRegionalModelInfo, consumeSseStream, toRegionalModelInfo } from '../_shared/regional-adapter.ts'
import { requestImageTargetOrOriginal, offloadOldestRequestImages, resolveRequestImages, type AttachmentImageReader } from '../../common/request-images.ts'
import { MAX_REQUEST_AUDIO_SECONDS } from '../../common/audio.ts'
import { NO_RESOLVED_AUDIO, offloadOldestRequestAudio, offloadOldestRequestAudioByDuration, omitOldestResponseInputAudio, requestHasAudio, resolveRequestAudio, type ResolvedRequestAudios } from '../../common/audio-request.ts'
import { gateAudioReadTool } from '../../common/audio-read-tool.ts'
import { projectAudioReadHistory } from '../../common/audio-read-history.ts'
import { codexModelSupportsVideoRead } from '../../../shared/model-catalog.ts'
import { gateVideoReadTool, videoReadAvailable } from '../../common/video-read-tool.ts'
import { hasSub2ApiUserAudio, omitSub2ApiAudio, projectSub2ApiVideoHistory } from './media.ts'
import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'
import { stableSessionId } from '../../infra/network/wire-auth.ts'
import { parseResponsesStream } from '../codex-chatgpt/responses-client.ts'
import { latestCodexContextAnchor } from '../codex-chatgpt/codex-remote-compaction.ts'
import { SUB2API_CHAT_PATH, SUB2API_COOLDOWN_MS, SUB2API_MAX_REQUEST_AUDIO_BYTES, SUB2API_MAX_REQUEST_IMAGE_BYTES, PROVIDER_ID, PROVIDER_NAME, STREAM_FIRST_OUTPUT_TIMEOUT_MS, sub2ApiHeaders, sub2ApiSafeDetail } from './types.ts'
import { sub2ApiUrl, type Sub2ApiResolvedProtocol } from '../../../shared/sub2api-contracts.ts'
import { lockedProtocolMessage } from '../../../shared/protocol-preference.ts'
import type { Sub2ApiAccountPool } from './account-pool.ts'
import { sub2ApiCredentialFingerprint, sub2ApiEffectiveProtocol, Sub2ApiSettingsStore } from './token-store.ts'
import { Sub2ApiCatalogManager, isSub2ApiPromptCacheKeyModel, resolveSub2ApiModel, sub2ApiEffectiveReasoningEffort, type Sub2ApiModelEntry } from './model-catalog.ts'
import { insertReasoningSeed, shouldSeedLocalRequest, type ReasoningSeedSelection, type SeedMessage } from '../../runtime/deepseek-v41-flash/reasoning-seed.ts'
import { assertSub2ApiStreamComplete, buildSub2ApiChatRequest, closeSub2ApiChatStream, createSub2ApiChatStreamState, processSub2ApiStreamLine } from './mapper.ts'
import { buildSub2ApiResponsesRequest } from './mapper-responses.ts'
import { assertSub2ApiAnthropicStreamComplete, buildSub2ApiMessagesRequest, closeSub2ApiAnthropicStream, createSub2ApiAnthropicStreamState, processSub2ApiAnthropicLine } from './mapper-messages.ts'
import { buildSub2ApiGeminiRequest, streamSub2ApiGemini } from './mapper-gemini.ts'
import { fetchWithSub2ApiRequestCompression, Sub2ApiRequestCompressor } from './request-compression.ts'
import { recordSub2ApiUsage } from './cache-stats.ts'
import {
  isDefiniteSub2ApiCompactionFailure,
  latestSub2ApiCompaction,
  noteSub2ApiModelProtocol,
  estimateSub2ApiPayloadTokens,
  noteSub2ApiRemoteCompactionResult,
  noteSub2ApiSessionProtocol,
  projectFreshSub2ApiCompaction,
  shouldCompactSub2ApiTokens,
  sub2ApiRemoteCompactionEnabled,
  sub2ApiRemoteCompactionOwns,
  sub2ApiCheckpointFromOutputItems,
  withSub2ApiCompactionMetadata,
  withSub2ApiCompactionTrigger,
  type Sub2ApiRemoteCompactionCheckpoint,
} from './remote-compaction.ts'

const RETRY_POLICY = createPooledKeyRetryPolicy(
  ['RATE_LIMIT', 'SERVER_ERROR', 'NETWORK', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS', 'STREAM_CLOSED'],
  'dsh-chatgpt-subscription.sub2api.retry',
)

const PROTOCOL_PATHS: Record<Exclude<Sub2ApiResolvedProtocol, 'gemini'>, string> = {
  responses: '/v1/responses',
  chat: SUB2API_CHAT_PATH,
  messages: '/v1/messages',
}

interface ClassifiedError extends LlmError {
  status?: number
  sub2ApiStatus?: number
  sub2ApiDetail?: string
}

/** The Chat-only seed injector; the provider applies it after the account protocol is known. */
export interface Sub2ApiReasoningSeedOptions {
  readonly selection: () => ReasoningSeedSelection
  readonly allowProvider?: (provider: string) => boolean
}

export interface Sub2ApiAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader & Partial<Pick<AttachmentStore, 'readFileStream'>>
  promptCache?: PromptCacheOverride
  cacheAffinity?: () => boolean
  accountPool: Sub2ApiAccountPool
  reasoningSeed?: Sub2ApiReasoningSeedOptions
}

export async function classifySub2ApiResponse(response: Response, apiKey?: string): Promise<ClassifiedError> {
  const detail = sub2ApiSafeDetail(await response.text().catch(() => ''), apiKey)
  const options = { status: response.status }
  let error: ClassifiedError
  if (isHttpContextOverflow(response.status, detail)) error = new LlmError('Sub2API context window exceeded: ' + detail, CONTEXT_OVERFLOW_CODE, options)
  else if (response.status === 401 || response.status === 403) error = new LlmError('Sub2API rejected the API key or its group permissions: ' + detail, 'AUTH', options)
  else if (response.status === 404) error = new LlmError('Sub2API model or endpoint was not found: ' + detail, 'NOT_FOUND', options)
  else if (response.status === 429) error = new LlmError('Sub2API rate limit reached: ' + detail, 'RATE_LIMIT', options)
  else if (response.status >= 500) error = new LlmError('Sub2API upstream service error (' + response.status + '): ' + detail, 'SERVER_ERROR', options)
  else error = new LlmError('Sub2API request failed (' + response.status + '): ' + detail, 'PROVIDER_ERROR', options)
  error.sub2ApiStatus = response.status
  error.sub2ApiDetail = detail
  return error
}

function isProtocolUnsupported(status: number, detail: string): boolean {
  if (status === 404 || status === 405 || status === 415) return true
  if (status !== 400 && status !== 422) return false
  if (/context length|maximum context|too many tokens|max_tokens|max_output_tokens/i.test(detail)) return false
  return /unsupported (?:api|protocol|endpoint)|not supported|unknown (?:api|protocol|endpoint)|no route|method not allowed/i.test(detail)
}

function isSub2ApiAudioTooLong(error: ClassifiedError): boolean {
  if (error.sub2ApiStatus !== 400 && error.sub2ApiStatus !== 422) return false
  const detail = error.sub2ApiDetail ?? ''
  return /audio[^.\n]{0,80}(?:too (?:long|large)|combined|exceed(?:s|ed)?|max(?:imum)?|limit|length|duration)/i.test(detail)
}

function reapplyAudioOmissions(body: Record<string, unknown>, count: number): Record<string, unknown> {
  let next = body
  for (let index = 0; index < count; index += 1) {
    const reduced = omitOldestResponseInputAudio(next)
    if (reduced === undefined) break
    next = reduced
  }
  return next
}

function withSub2ApiProvider(chunk: StreamChunk): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const replay = typeof chunk.replayState === 'object' && chunk.replayState !== null && !Array.isArray(chunk.replayState)
    ? chunk.replayState as unknown as Record<string, unknown> : {}
  const response = typeof replay.response === 'object' && replay.response !== null && !Array.isArray(replay.response)
    ? replay.response as Record<string, unknown> : {}
  return { ...chunk, replayState: { ...replay, response: { ...response, provider: 'sub2api', protocol: 'responses' } } }
}

function withSub2ApiModalities<T extends LlmModelInfo>(info: T, entry: Sub2ApiModelEntry, protocol: Sub2ApiResolvedProtocol, videoRead: boolean): T {
  const base = info.inputModalities ?? ['text']
  const modalities = [...base]
  if (protocol === 'responses' && entry.supportsAudio === true && !modalities.includes('audio')) modalities.push('audio')
  if (videoRead && codexModelSupportsVideoRead(entry.id) && !modalities.includes('video')) modalities.push('video')
  return modalities.length === base.length ? info : { ...info, inputModalities: modalities }
}

function anySub2ApiVideoRead(settings: { accountVideoRead?: Record<string, boolean> }): boolean {
  return Object.values(settings.accountVideoRead ?? {}).some(Boolean)
}

export class Sub2ApiAdapter extends LlmAdapter {
  private readonly summaries = new GatewaySummaryRequests()
  private readonly fetchFn: typeof fetch
  private readonly pool: Sub2ApiAccountPool
  private readonly settingsStore: Sub2ApiSettingsStore
  private readonly catalog: Sub2ApiCatalogManager
  private readonly options: Sub2ApiAdapterOptions
  /** Preserve one account per DSH session so a warm prefix is read from the cache that wrote it. */
  private readonly sessionAccounts = new Map<string, string>()
  /** Native protocol that a deployment refused, keyed by account/model/selected protocol. */
  private readonly fallbacks = new Map<string, Sub2ApiResolvedProtocol>()
  /** Endpoint/model pairs that definitively refused remote compaction. */
  private readonly unsupportedRemoteCompaction = new Set<string>()

  constructor(
    pool: Sub2ApiAccountPool,
    settingsStore: Sub2ApiSettingsStore = new Sub2ApiSettingsStore(),
    catalog: Sub2ApiCatalogManager = new Sub2ApiCatalogManager(),
    options: Sub2ApiAdapterOptions = { accountPool: pool },
  ) {
    super()
    this.pool = pool
    this.settingsStore = settingsStore
    this.catalog = catalog
    this.options = { ...options, accountPool: pool }
    const rawFetchFn = options.fetchFn ?? fetch
    this.fetchFn = fetchWithContextBudgetRecovery(fetchWithSub2ApiRequestCompression(rawFetchFn, new Sub2ApiRequestCompressor()))
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }
  providerRetryPolicy(): ResolvedRetryPolicy { return RETRY_POLICY }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
  }

  private rememberAccount(sessionId: string | undefined, accountId: string): void {
    if (sessionId === undefined || sessionId.trim() === '') return
    this.sessionAccounts.set(sessionId, accountId)
    if (this.sessionAccounts.size > 512) {
      const oldest = this.sessionAccounts.keys().next().value
      if (oldest !== undefined) this.sessionAccounts.delete(oldest)
    }
  }

  private preferredAccounts(sessionId: string | undefined): string[] {
    if (sessionId === undefined) return []
    const accountId = this.sessionAccounts.get(sessionId)
    return accountId === undefined ? [] : [accountId]
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const settings = await this.settingsStore.read()
    if (!settings.enabled || !(await this.pool.hasCredential())) return []
    const stable = await this.pool.stableAccount()
    if (stable === null) return []
    await this.catalog.warm({ accountId: stable.id, baseUrl: stable.credentials.baseUrl, apiKey: stable.credentials.apiKey }, this.fetchFn)
      .catch(() => this.catalog.snapshot().entries)
    const entries = this.catalog.snapshot().entries
    for (const entry of entries) noteSub2ApiModelProtocol(entry.id, sub2ApiEffectiveProtocol(settings, stable.credentials, stable.id, entry.protocol).protocol)
    const prov = provider || PROVIDER_ID
    return entries
      .filter(entry => settings.enabledModelIds === null || settings.enabledModelIds.includes(entry.id))
      .map(entry => {
        const protocol = sub2ApiEffectiveProtocol(settings, stable.credentials, stable.id, entry.protocol).protocol
        return withSub2ApiModalities(toRegionalModelInfo(prov, entry), entry, protocol, videoReadAvailable() && anySub2ApiVideoRead(settings))
      })
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const [settings, stable] = await Promise.all([this.settingsStore.read(), this.pool.stableAccount()])
    if (stable === null) throw new LlmError('Sub2API is not configured.', 'MISSING_CREDENTIAL')
    await this.catalog.restore(stable.id)
    let entry = resolveSub2ApiModel(this.catalog.snapshot().entries, model)
    if (entry === undefined) {
      await this.catalog.warm({ accountId: stable.id, baseUrl: stable.credentials.baseUrl, apiKey: stable.credentials.apiKey }, this.fetchFn)
        .catch(() => this.catalog.snapshot().entries)
      entry = resolveSub2ApiModel(this.catalog.snapshot().entries, model)
    }
    if (entry === undefined) {
      throw new LlmError('Sub2API model "' + model + '" is not in the current key catalog. Refresh the line settings.', 'NOT_FOUND')
    }
    for (const item of this.catalog.snapshot().entries) noteSub2ApiModelProtocol(item.id, sub2ApiEffectiveProtocol(settings, stable.credentials, stable.id, item.protocol).protocol)
    const info = buildResolvedRegionalModelInfo({
      provider, model: entry.id, name: entry.name, supportsImages: entry.supportsImages,
      contextWindowOverride: settings.contextWindowOverrides[model], defaultContextWindow: entry.contextWindow,
      declaredMaxOutputTokens: entry.maxOutputTokens, efforts: entry.reasoningEfforts, configuredEffort: sub2ApiEffectiveReasoningEffort(entry, settings),
    })
    return withSub2ApiModalities(info, entry, sub2ApiEffectiveProtocol(settings, stable.credentials, stable.id, entry.protocol).protocol, videoReadAvailable() && anySub2ApiVideoRead(settings))
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* wrapStreamWithWatchdog(
      (signal, activity) => this.requestStream(options, signal, activity),
      options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME,
      STREAM_FIRST_OUTPUT_TIMEOUT_MS,
    )
  }

  private async entryFor(accountId: string, baseUrl: string, apiKey: string, model: string, signal: AbortSignal): Promise<Sub2ApiModelEntry> {
    await this.catalog.restore(accountId)
    let entry = resolveSub2ApiModel(this.catalog.snapshot().entries, model)
    if (entry === undefined) {
      await this.catalog.refresh({ accountId, baseUrl, apiKey }, this.fetchFn)
      entry = resolveSub2ApiModel(this.catalog.snapshot().entries, model)
    }
    if (signal.aborted) throw new LlmError('Sub2API request was aborted.', 'ABORTED')
    if (entry === undefined) throw new LlmError('Sub2API model "' + model + '" is not in the current key catalog.', 'NOT_FOUND')
    return entry
  }

  private target(credentials: { baseUrl: string; apiKey: string }, protocol: Sub2ApiResolvedProtocol, model: string): string {
    if (protocol === 'gemini') return sub2ApiUrl(credentials.baseUrl, '/v1beta/models/' + encodeURIComponent(model) + ':streamGenerateContent?alt=sse')
    return sub2ApiUrl(credentials.baseUrl, PROTOCOL_PATHS[protocol])
  }

  private headers(credentials: { apiKey: string }, protocol: Sub2ApiResolvedProtocol, remoteCompaction = false, affinity?: string): Record<string, string> {
    return {
      ...sub2ApiHeaders(credentials.apiKey),
      accept: 'text/event-stream',
      ...(protocol === 'messages' ? { 'anthropic-version': '2023-06-01' } : {}),
      ...(protocol === 'gemini' ? { 'x-goog-api-key': credentials.apiKey } : {}),
      ...(affinity === undefined ? {} : { 'x-session-affinity': affinity }),
      ...(remoteCompaction ? { 'x-codex-beta-features': 'remote_compaction_v2' } : {}),
    }
  }

  private buildBody(
    protocol: Sub2ApiResolvedProtocol,
    requestOptions: NormalizedGenerateOptions,
    images: Awaited<ReturnType<typeof resolveRequestImages>>,
    entry: Sub2ApiModelEntry,
    settings: Awaited<ReturnType<Sub2ApiSettingsStore['read']>>,
    scope: string | undefined,
    sessionKey: string | undefined,
    audio: ResolvedRequestAudios = NO_RESOLVED_AUDIO,
  ): Record<string, unknown> {
    const toolOptions = gateAudioReadTool(requestOptions, protocol === 'responses' && entry.supportsAudio === true)
    if (protocol === 'responses') return buildSub2ApiResponsesRequest(toolOptions, images, entry, settings, scope, sessionKey, audio)
    const mediaOptions = omitSub2ApiAudio(toolOptions)
    if (protocol === 'messages') {
      const body = buildSub2ApiMessagesRequest(mediaOptions, images, entry, settings)
      if (sessionKey !== undefined) body.metadata = { user_id: sessionKey }
      return body
    }
    if (protocol === 'gemini') return buildSub2ApiGeminiRequest(mediaOptions, images, entry, settings)
    const body = buildSub2ApiChatRequest(mediaOptions, images, entry, settings)
    if (sessionKey !== undefined && isSub2ApiPromptCacheKeyModel(entry.id)) body.prompt_cache_key = sessionKey
    return body
  }

  private async openRequest(
    credentials: { baseUrl: string; apiKey: string },
    protocol: Sub2ApiResolvedProtocol,
    model: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
    remoteCompaction = false,
    affinity?: string,
  ): Promise<Response> {
    try {
      const url = this.target(credentials, protocol, model)
      return await this.summaries.send(body, url, credentials.apiKey, signal, serialized => this.fetchFn(url, {
        method: 'POST',
        headers: this.headers(credentials, protocol, remoteCompaction, affinity),
        body: serialized, signal,
      }), remoteCompaction)
    } catch (error) {
      if (signal.aborted) throw new LlmError('Sub2API request was aborted.', 'ABORTED', { cause: error })
      throw new LlmError('Sub2API request failed: ' + sub2ApiSafeDetail(error, credentials.apiKey), 'TRANSPORT', { cause: error })
    }
  }

  /** Run the side request without emitting its chunks into the user-visible turn. */
  private async remoteCompact(
    credentials: { baseUrl: string; apiKey: string },
    body: Record<string, unknown>,
    model: string,
    scope: string,
    signal: AbortSignal,
    activity?: StreamActivity,
    affinity?: string,
  ): Promise<Sub2ApiRemoteCompactionCheckpoint> {
    const response = await this.openRequest(credentials, 'responses', model, withSub2ApiCompactionTrigger(body), signal, true, affinity)
    if (!response.ok) throw await classifySub2ApiResponse(response, credentials.apiKey)
    let checkpoint: Sub2ApiRemoteCompactionCheckpoint | null = null
    try {
      for await (const chunk of parseResponsesStream(response, signal, undefined, activity)) {
        if (chunk.type !== 'finish') continue
        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') { checkpoint = null; continue }
        const replay = chunk.replayState as { response?: { outputItems?: unknown } } | undefined
        const items = replay?.response?.outputItems
        if (Array.isArray(items)) checkpoint = sub2ApiCheckpointFromOutputItems(items, model, scope)
      }
      if (checkpoint === null) throw new LlmError('Sub2API remote compaction did not return exactly one encrypted compaction item.', 'PROTOCOL_ERROR')
      return checkpoint
    } finally {
      await response.body?.cancel().catch(() => undefined)
    }
  }

  private async *pumpResponses(
    response: Response,
    freshCompaction: Sub2ApiRemoteCompactionCheckpoint | null,
    signal: AbortSignal,
    activity: StreamActivity | undefined,
    model: string,
    payloadTokens?: number,
  ): AsyncGenerator<StreamChunk> {
    let usage: TokenUsage | null = null
    try {
      for await (const chunk of parseResponsesStream(response, signal, undefined, activity, freshCompaction ?? undefined, {
        provider: PROVIDER_ID,
        model,
        ...(payloadTokens === undefined ? {} : { payloadTokens }),
      })) {
        if (chunk.type === 'usage') usage = chunk.usage
        const mapped = freshCompaction === null ? withSub2ApiProvider(chunk) : withSub2ApiCompactionMetadata(chunk, freshCompaction)
        yield mapped
      }
    } catch (error) {
      if (error instanceof LlmError) {
        const message = error.message.replace(/Codex|ChatGPT/g, 'Sub2API')
        if (message !== error.message) throw new LlmError(message, error.code, { cause: error })
      }
      throw error
    } finally {
      if (usage !== null) recordSub2ApiUsage(usage)
      await response.body?.cancel().catch(() => undefined)
    }
  }

  private async *pumpMessages(response: Response, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    if (response.body === null) throw new LlmError('Sub2API returned an empty response body.', 'PROVIDER_ERROR')
    let usage: TokenUsage | null = null
    try {
      yield* consumeSseStream({
        body: response.body, state: createSub2ApiAnthropicStreamState(), activity,
        onChunk: (chunk) => { if (chunk.type === 'usage') usage = chunk.usage },
        processLine: processSub2ApiAnthropicLine, assertComplete: assertSub2ApiAnthropicStreamComplete, closeStream: closeSub2ApiAnthropicStream,
      })
    } finally {
      if (usage !== null) recordSub2ApiUsage(usage)
    }
  }

  private async *pumpGemini(response: Response, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    let usage: TokenUsage | null = null
    try {
      for await (const chunk of streamSub2ApiGemini(response, signal, activity)) {
        if (chunk.type === 'usage') usage = chunk.usage
        yield chunk
      }
    } finally {
      if (usage !== null) recordSub2ApiUsage(usage)
    }
  }

  private async *pumpChat(response: Response, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    if (response.body === null) throw new LlmError('Sub2API returned an empty response body.', 'PROVIDER_ERROR')
    const state = createSub2ApiChatStreamState()
    try {
      yield* consumeSseStream({
        body: response.body, state, activity,
        processLine: processSub2ApiStreamLine, assertComplete: assertSub2ApiStreamComplete, closeStream: closeSub2ApiChatStream,
      })
    } finally {
      if (state.usage !== null) recordSub2ApiUsage(state.usage)
    }
  }

  private seedChatRequest(
    options: NormalizedGenerateOptions,
    entry: Sub2ApiModelEntry,
  ): NormalizedGenerateOptions {
    const seed = this.options.reasoningSeed
    if (seed === undefined || options.messages.length === 0) return options
    let selection: ReasoningSeedSelection
    try {
      selection = seed.selection()
    } catch {
      return options
    }
    const eligible = shouldSeedLocalRequest({
      provider: PROVIDER_ID,
      model: entry.id,
      purpose: options.purpose,
      reasoningEffort: options.reasoningEffort,
      tools: options.tools,
    }, seed.allowProvider, selection)
    if (!eligible) return options
    // The seed builder only reads role/content/source; GenerateOptions uses a wider id type.
    const messages = insertReasoningSeed(options.messages as unknown as SeedMessage[], PROVIDER_ID, entry.id)
    return messages === options.messages ? options : { ...options, messages: [...messages] as unknown as NormalizedGenerateOptions['messages'] }
  }

  private async *requestStream(options: GenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const useAffinity = this.options.cacheAffinity?.() ?? true
    const preferred = useAffinity ? this.preferredAccounts(options.sessionId) : []
    const excluded = new Set<string>()
    let lastError: unknown
    accounts: for (let attempt = 0; attempt < 20; attempt += 1) {
      const effective = await this.pool.getEffectiveAccount(
        excluded, this.fetchFn, false, undefined,
        preferred.length === 0 ? undefined : { preferAccountIds: preferred },
      )
      const account = effective.account
      const credentials = effective.credentials
      if (useAffinity) this.rememberAccount(options.sessionId, account.id)
      let entry: Sub2ApiModelEntry
      try {
        entry = await this.entryFor(account.id, credentials.baseUrl, credentials.apiKey, options.model, signal)
      } catch (error) {
        lastError = error
        if (error instanceof LlmError && error.code === 'NOT_FOUND') {
          excluded.add(account.id)
          if (await this.pool.hasAnotherAvailableAccount(excluded).catch(() => false)) continue
        }
        throw error
      }
      const settings = await this.settingsStore.read()
      const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options) as NormalizedGenerateOptions, this.options.promptCache)
      const videoRead = videoReadAvailable() && settings.accountVideoRead?.[account.id] === true && codexModelSupportsVideoRead(entry.id)
      const videoGated = gateVideoReadTool(normalized, videoRead)
      const projected = projectAudioReadHistory(projectSub2ApiVideoHistory(videoGated, videoRead))
      const nativeAudio = hasSub2ApiUserAudio(normalized) || requestHasAudio(projected)
      const durationBudgeted = offloadOldestRequestAudioByDuration(projected, MAX_REQUEST_AUDIO_SECONDS, { includeToolResultAudio: false })
      const withinAudioBudget = offloadOldestRequestAudio(durationBudgeted, SUB2API_MAX_REQUEST_AUDIO_BYTES, { includeToolResultAudio: false })
      const images = await resolveRequestImages(withinAudioBudget, this.options.attachments, signal)
      let requestOptions = offloadOldestRequestImages(withinAudioBudget, SUB2API_MAX_REQUEST_IMAGE_BYTES, images)
      const audio = requestHasAudio(withinAudioBudget)
        ? await resolveRequestAudio(withinAudioBudget, this.options.attachments, signal)
        : NO_RESOLVED_AUDIO
      const scope = sub2ApiCredentialFingerprint(credentials)
      const sessionId = requestOptions.sessionId?.trim()
      const sessionKey = sessionId !== undefined && sessionId !== '' && !isAuxiliaryRequest(requestOptions)
        && promptCachePolicyOf(PROVIDER_ID, this.options.promptCache).mode !== 'none'
        ? stableSessionId(JSON.stringify([PROVIDER_ID, scope, entry.id, sessionId])) : undefined
      const resolved = sub2ApiEffectiveProtocol(settings, credentials, account.id, entry.protocol)
      const selected = resolved.protocol
      const fallbackKey = account.id + ':' + entry.id + ':' + selected
      // Explicit choices ignore a fallback remembered under automatic routing; only auto may replay it.
      let protocol = resolved.strict ? selected : this.fallbacks.get(fallbackKey) ?? selected
      noteSub2ApiModelProtocol(entry.id, protocol)
      noteSub2ApiSessionProtocol(sessionId, entry.id, protocol)
      if (protocol !== 'responses' && nativeAudio) {
        throw new LlmError('Sub2API native audio input requires the Responses protocol for this model. Choose automatic routing or Responses, or remove the audio.', 'PROVIDER_ERROR')
      }
      if (protocol === 'chat') requestOptions = this.seedChatRequest(requestOptions, entry)
      const remotePair = account.id + ':' + entry.id
      const storedCompaction = protocol === 'responses' ? latestSub2ApiCompaction(requestOptions.messages, entry.id, scope) : null
      let checkpoint = storedCompaction?.checkpoint ?? null
      let freshCompaction: Sub2ApiRemoteCompactionCheckpoint | null = null
      if (protocol !== 'responses') {
        noteSub2ApiRemoteCompactionResult(sessionId, entry.id, false)
      } else if (!this.unsupportedRemoteCompaction.has(remotePair)) {
        // A protocol switch makes Responses eligible again unless this pair actually refused compaction.
        noteSub2ApiRemoteCompactionResult(sessionId, entry.id, true)
      }
      let body = this.buildBody(protocol, requestOptions, images, entry, settings, protocol === 'responses' ? scope : undefined, sessionKey, audio)
      let payloadTokens = protocol === 'responses' && requestOptions.purpose === undefined
        ? estimateSub2ApiPayloadTokens(body) : undefined
      // A DSH compaction request asks for native compression now. Main turns still
      // compact only at the provider's threshold; other auxiliary calls stay untouched.
      const requestedCompaction = requestOptions.purpose === 'compaction'
        && sub2ApiRemoteCompactionEnabled() && sub2ApiRemoteCompactionOwns(sessionId, entry.id)
      if (protocol === 'responses' && !this.unsupportedRemoteCompaction.has(remotePair)
        && (requestedCompaction || (requestOptions.purpose === undefined
          && (storedCompaction === null || storedCompaction.index < requestOptions.messages.length - 1)
          && sub2ApiRemoteCompactionEnabled() && sub2ApiRemoteCompactionOwns(sessionId, entry.id)
          && payloadTokens !== undefined
          && shouldCompactSub2ApiTokens(
            payloadTokens,
            settings.contextWindowOverrides[entry.id] ?? entry.contextWindow,
            sessionId,
            entry.id,
            latestCodexContextAnchor(requestOptions.messages, entry.id, PROVIDER_ID),
          )))) {
        try {
          checkpoint = await this.remoteCompact(credentials, body, entry.id, scope, signal, activity, sessionKey)
          freshCompaction = checkpoint
          this.unsupportedRemoteCompaction.delete(remotePair)
          noteSub2ApiRemoteCompactionResult(sessionId, entry.id, true)
          body = projectFreshSub2ApiCompaction(body, checkpoint)
        } catch (error) {
          if (signal.aborted) throw error
          if (isDefiniteSub2ApiCompactionFailure(error)) {
            this.unsupportedRemoteCompaction.add(remotePair)
            noteSub2ApiRemoteCompactionResult(sessionId, entry.id, false)
          }
        }
      }
      let response: Response | null = null
      let retryAccount = false
      let audioRecoveries = 0
      // Audio recovery gets three extra attempts without consuming protocol/compaction recovery.
      for (let recovery = 0; recovery < 3 + audioRecoveries; recovery += 1) {
        // Sub2API's OpenAI Chat gateway copies this header into prompt_cache_key for API-key accounts,
        // and DeepSeek's Responses bridge rejects the field. Keep it only where the model accepts it.
        const sessionAffinity = protocol === 'chat' && !isSub2ApiPromptCacheKeyModel(entry.id) ? undefined : sessionKey
        const candidate = await this.openRequest(credentials, protocol, entry.id, body, signal, false, sessionAffinity)
        activity?.pulse()
        if (candidate.ok) { response = candidate; break }
        const classified = await classifySub2ApiResponse(candidate, credentials.apiKey)
        if (isSub2ApiAudioTooLong(classified) && audioRecoveries < 3) {
          const reduced = omitOldestResponseInputAudio(body)
          if (reduced !== undefined) {
            body = reduced
            payloadTokens = protocol === 'responses' && requestOptions.purpose === undefined
              ? estimateSub2ApiPayloadTokens(body) : undefined
            audioRecoveries += 1
            lastError = classified
            continue
          }
        }
        if (checkpoint !== null && isDefiniteSub2ApiCompactionFailure(classified)) {
          this.unsupportedRemoteCompaction.add(remotePair)
          noteSub2ApiRemoteCompactionResult(sessionId, entry.id, false)
          checkpoint = null
          freshCompaction = null
          body = reapplyAudioOmissions(this.buildBody(protocol, requestOptions, images, entry, settings, undefined, sessionKey, audio), audioRecoveries)
          continue
        }
        if (protocol !== 'chat' && isProtocolUnsupported(classified.sub2ApiStatus ?? 0, classified.sub2ApiDetail ?? '')) {
          const upstreamStatus = classified.sub2ApiStatus ?? 0
          const upstreamDetail = classified.sub2ApiDetail ?? ''
          if (resolved.strict) {
            const locked = new LlmError(lockedProtocolMessage(protocol, upstreamStatus, upstreamDetail), classified.code, { status: upstreamStatus, cause: classified }) as ClassifiedError
            locked.sub2ApiStatus = upstreamStatus
            locked.sub2ApiDetail = upstreamDetail
            throw locked
          }
          if (nativeAudio) {
            throw new LlmError('The Sub2API deployment refused the Responses protocol, so the attached audio cannot be sent over Chat Completions.', 'PROVIDER_ERROR')
          }
          this.fallbacks.set(fallbackKey, 'chat')
          protocol = 'chat'
          checkpoint = null
          freshCompaction = null
          noteSub2ApiRemoteCompactionResult(sessionId, entry.id, false)
          noteSub2ApiModelProtocol(entry.id, 'chat')
          noteSub2ApiSessionProtocol(sessionId, entry.id, 'chat')
          requestOptions = this.seedChatRequest(requestOptions, entry)
          body = this.buildBody('chat', requestOptions, images, entry, settings, undefined, sessionKey, audio)
          continue
        }
        if (classified.sub2ApiStatus === 401 || classified.sub2ApiStatus === 403) {
          await this.pool.markAuthFailed(account.id, 'Sub2API 拒绝了这个 API Key（' + classified.sub2ApiStatus + '）。', 'invalid').catch(() => undefined)
        } else if (classified.sub2ApiStatus === 429) {
          await this.pool.markCooldown(account.id, SUB2API_COOLDOWN_MS, 'Sub2API 429').catch(() => undefined)
        }
        if (classified.sub2ApiStatus === 401 || classified.sub2ApiStatus === 403 || classified.sub2ApiStatus === 429) {
          excluded.add(account.id)
          if (await this.pool.hasAnotherAvailableAccount(excluded).catch(() => false)) {
            lastError = classified
            retryAccount = true
            break
          }
        }
        throw classified
      }
      if (response === null) {
        if (retryAccount) continue accounts
        throw lastError instanceof Error ? lastError : new LlmError('Sub2API request did not produce a response.', 'PROVIDER_ERROR')
      }
      if (protocol === 'responses') {
        yield* this.pumpResponses(response, freshCompaction, signal, activity, entry.id, freshCompaction === null ? payloadTokens : undefined)
        return
      }
      if (protocol === 'messages') {
        yield* this.pumpMessages(response, activity)
        return
      }
      if (protocol === 'gemini') {
        yield* this.pumpGemini(response, signal, activity)
        return
      }
      yield* this.pumpChat(response, activity)
      return
    }
    throw lastError instanceof Error ? lastError : new LlmError('Sub2API has no available account.', 'RATE_LIMIT')
  }
}

export { PROVIDER_ID, PROVIDER_NAME }
