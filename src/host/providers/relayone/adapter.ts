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
import { createPooledKeyRetryPolicy } from '../_shared/pooled-key-adapter.ts'
import { buildResolvedRegionalModelInfo, consumeSseStream, toRegionalModelInfo } from '../_shared/regional-adapter.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import {
  offloadOldestRequestImages,
  requestImageTargetOrOriginal,
  resolveRequestImages,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { isAuxiliaryRequest } from '../../common/prefix-request-coordinator.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { stableSessionId } from '../../infra/network/wire-auth.ts'
import { GatewaySummaryRequests } from '../_shared/gateway-responses.ts'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { parseResponsesStream } from '../codex-chatgpt/responses-client.ts'
import { latestCodexContextAnchor } from '../codex-chatgpt/codex-remote-compaction.ts'
import type { RelayOneEndpointId, RelayOneProtocol } from '../../../shared/relayone-contracts.ts'
import { lockedProtocolMessage, resolveProtocol } from '../../../shared/protocol-preference.ts'
import { RelayOneCatalogManager } from './catalog-manager.ts'
import {
  fallbackRelayOneProtocol,
  isRelayOneProtocolUnsupported,
  isRelayOneOpenAIModel,
  relayOneGatewayModelId,
  relayOneModelOptions,
  resolveRelayOneModel,
  type RelayOneModelEntry,
} from './model-catalog.ts'
import {
  RelayOneCredentialStore,
  RelayOneSettingsStore,
  relayOneCredentialFingerprint,
  type RelayOneCredentials,
} from './token-store.ts'
import type { RelayOneAccountPool } from './account-pool.ts'
import {
  PROVIDER_ID,
  PROVIDER_NAME,
  RELAYONE_CHAT_URL,
  RELAYONE_MAX_REQUEST_IMAGE_BYTES,
  RELAYONE_MESSAGES_URL,
  RELAYONE_RESPONSES_URL,
  relayOneHeaders,
  relayOneSafeDetail,
  relayOneUrlAt,
} from './types.ts'
import {
  buildRelayOneResponsesRequest,
  buildRelayOneChatRequest,
  createRelayOneChatStreamState,
  processRelayOneChatLine,
  assertRelayOneChatStreamComplete,
  closeRelayOneChatStream,
} from './mapper-openai.ts'
import {
  buildRelayOneAnthropicRequest,
  createRelayOneAnthropicStreamState,
  processRelayOneAnthropicLine,
  assertRelayOneAnthropicStreamComplete,
  closeRelayOneAnthropicStream,
} from './mapper-anthropic.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import {
  isDefiniteRelayOneCompactionFailure,
  estimateRelayOnePayloadTokens,
  latestRelayOneCompaction,
  noteRelayOneRemoteCompactionResult,
  projectFreshRelayOneCompaction,
  relayOneRemoteCompactionEnabled,
  relayOneRemoteCompactionOwns,
  relayOneCheckpointFromOutputItems,
  shouldCompactRelayOneTokens,
  withRelayOneCompactionMetadata,
  withRelayOneCompactionTrigger,
  type RelayOneRemoteCompactionCheckpoint,
} from './remote-compaction.ts'

const RETRY_POLICY = createPooledKeyRetryPolicy(
  ['RATE_LIMIT', 'SERVER_ERROR', 'SERVER', 'NETWORK', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  'dsh-chatgpt-subscription.relayone.retry',
)

export interface RelayOneAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
  /**
 * Multi-key pool. Without one, requests use the single stored key. With one,
 * requests always use the user's selected key; request failures never switch
 * accounts or disable the selected key silently.
 */
  accountPool?: RelayOneAccountPool | null
}

/** How long one key is rested after RelayOne answers 429 for it. */
const RELAYONE_COOLDOWN_MS = 60_000
interface ClassifiedError extends LlmError {
  status?: number
  relayOneStatus?: number
  relayOneDetail?: string
}

function protocolUrl(protocol: RelayOneProtocol, endpoint: RelayOneEndpointId | undefined): string {
  return relayOneUrlAt(protocol === 'openai-responses' ? RELAYONE_RESPONSES_URL
    : protocol === 'anthropic' ? RELAYONE_MESSAGES_URL : RELAYONE_CHAT_URL, endpoint)
}

function requiresRelayOneAdaptiveThinking(error: ClassifiedError): boolean {
  return (error.relayOneStatus ?? error.status ?? 0) === 400
    && /requires\s+adaptive\s+thinking/i.test(error.relayOneDetail ?? '')
}

function lockedProtocolFailure(error: ClassifiedError, protocol: RelayOneProtocol): ClassifiedError {
  const status = error.relayOneStatus ?? error.status ?? 0
  const detail = error.relayOneDetail ?? ''
  const locked = new LlmError(lockedProtocolMessage(protocol, status, detail), error.code, {
    cause: error,
    ...(error.status === undefined ? {} : { status: error.status }),
  }) as ClassifiedError
  if (error.relayOneStatus !== undefined) locked.relayOneStatus = error.relayOneStatus
  if (error.relayOneDetail !== undefined) locked.relayOneDetail = error.relayOneDetail
  return locked
}

export async function classifyRelayOneResponse(response: Response, apiKey?: string): Promise<ClassifiedError> {
  const detail = relayOneSafeDetail(await response.text().catch(() => ''), apiKey)
  const options = { status: response.status }
  let error: ClassifiedError
  if (isHttpContextOverflow(response.status, detail)) error = new LlmError('MOSBRIDGE context window exceeded: ' + detail, CONTEXT_OVERFLOW_CODE, options)
  else if (response.status === 401 || response.status === 403) error = new LlmError('MOSBRIDGE rejected the API key or its group permissions: ' + detail, 'AUTH', options)
  else if (response.status === 404) error = new LlmError('MOSBRIDGE model or endpoint was not found: ' + detail, 'NOT_FOUND', options)
  else if (response.status === 429) error = new LlmError('MOSBRIDGE rate limit reached: ' + detail, 'RATE_LIMIT', options)
  else if (response.status >= 500) error = new LlmError('MOSBRIDGE upstream service error (' + response.status + '): ' + detail, 'SERVER_ERROR', options)
  else error = new LlmError('MOSBRIDGE request failed (' + response.status + '): ' + detail, 'PROVIDER_ERROR', options)
  error.relayOneStatus = response.status
  error.relayOneDetail = detail
  return error
}

export class RelayOneAdapter extends LlmAdapter {
  private readonly summaries = new GatewaySummaryRequests()
  private readonly fetchFn: typeof fetch
  private readonly fallbacks = new Map<string, RelayOneProtocol>()
  /** Endpoint/model pairs that definitively refused remote compaction. */
  private readonly unsupportedRemoteCompaction = new Set<string>()
  /** Key/model pairs whose upstream accepted a forced adaptive thinking shape. */
  private readonly forcedAdaptiveThinking = new Set<string>()
  /** The pool, when this line runs several keys; null means the single-key path. */
  private readonly pool: RelayOneAccountPool | null
  /**
   * An auxiliary request (compaction summary, Timeline report, auto-review) names
   * no effort, so without this it falls back to the settings default and sends a
   * body the main turns never cached against — the whole prefix then re-reads cold.
   */
  private readonly effortMemory = new SessionEffortMemory()
  constructor(
    private readonly store: RelayOneCredentialStore = new RelayOneCredentialStore(),
    private readonly settingsStore: RelayOneSettingsStore = new RelayOneSettingsStore(),
    private readonly catalog: RelayOneCatalogManager = new RelayOneCatalogManager(store),
    private readonly options: RelayOneAdapterOptions = {},
  ) {
    super()
    this.fetchFn = fetchWithContextBudgetRecovery(options.fetchFn ?? fetch)
    this.pool = options.accountPool ?? null
  }

  /**
   * Whether the line has any key at all. Through the pool this asks the pool, so an install that
   * migrated its single key into the pool is not reported as unconfigured by a `store` that the
   * mirror has not written yet.
   */
  private async hasCredential(): Promise<boolean> {
    if (this.pool !== null) return (await this.pool.anyCredential().catch(() => null)) !== null
    return (await this.store.read().catch(() => null)) !== null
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
    const configured = await this.hasCredential()
    await this.catalog.warm()
    if (!settings.enabled || !configured) return []
    const prov = provider || PROVIDER_ID
    return relayOneModelOptions(this.catalog.snapshot().entries, settings)
      .filter(model => model.kind === 'chat' && model.enabled)
      .map(model => toRegionalModelInfo(prov, model))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError('MOSBRIDGE model resolution was aborted.', 'ABORTED')
    const [settings] = await Promise.all([this.settingsStore.read(), this.catalog.warm()])
    const entry = resolveRelayOneModel(this.catalog.snapshot().entries, model)
    if (entry === undefined || entry.kind !== 'chat') {
      throw new LlmError('MOSBRIDGE model "' + model + '" is not in the current key catalog. Refresh the line settings.', 'NOT_FOUND')
    }
    return buildResolvedRegionalModelInfo({
      provider, model: entry.id, name: entry.name, supportsImages: entry.supportsImages,
      contextWindowOverride: settings.contextWindowOverrides[model], defaultContextWindow: entry.contextWindow,
      declaredMaxOutputTokens: entry.maxOutputTokens, efforts: entry.reasoningEfforts,
      configuredEffort: settings.defaultReasoningEffort, toolUpdate: null,
    })
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal)
    const entry = resolveRelayOneModel(this.catalog.snapshot().entries, resolved.id)!
    return { model: resolved, stream: options => this.streamWithEntry(this.followEffort(options), entry) }
  }

  /** A title request is a different conversation: it must neither read nor write the memory. */
  private followEffort(options: GenerateOptions): GenerateOptions {
    const isTitle = options.messages?.some(message => (message as { source?: { kind?: unknown } }).source?.kind === 'dsh-session-title-llm') ?? false
    return this.effortMemory.follow(options, isTitle)
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const followed = this.followEffort(options)
    await this.catalog.warm()
    const entry = resolveRelayOneModel(this.catalog.snapshot().entries, followed.model)
    if (entry === undefined || entry.kind !== 'chat') throw new LlmError('MOSBRIDGE model is absent from the current key catalog.', 'NOT_FOUND')
    yield* this.streamWithEntry(followed, entry)
  }

  private async *streamWithEntry(rawOptions: GenerateOptions, entry: RelayOneModelEntry): AsyncIterable<StreamChunk> {
    // DSH normally materializes defaultMaxTokens before calling us, but the
    // adapter's public stream is also callable directly. Without this fallback
    // the field is omitted and DeepSeek applies its own 8K/64K/128K defaults.
    const settings = await this.settingsStore.read()
    const contextWindow = settings.contextWindowOverrides[entry.id] ?? entry.contextWindow
    const defaultMaxTokens = outputReservation(contextWindow, entry.maxOutputTokens).defaultMaxTokens
    const options = rawOptions.maxTokens === undefined && defaultMaxTokens !== undefined
      ? { ...rawOptions, maxTokens: defaultMaxTokens }
      : rawOptions
    yield* wrapStreamWithWatchdog(
      (signal, activity) => this.requestStream(options, entry, signal, activity),
      options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME,
    )
  }

  private buildRequest(
    protocol: RelayOneProtocol,
    options: ReturnType<typeof normalizeGenerateOptions>,
    images: ResolvedRequestImages,
    entry: RelayOneModelEntry,
    settings: Awaited<ReturnType<RelayOneSettingsStore['read']>>,
    compactionScope: string | undefined,
    sessionKey: string | undefined,
    forceAdaptive = false,
  ): Record<string, unknown> {
    // New API's reference affinity rules read prompt_cache_key on Responses and metadata.user_id
    // on Messages. Most other Chat-compatible vendors do not declare the OpenAI cache-key field.
    if (protocol === 'anthropic') {
      const body = buildRelayOneAnthropicRequest(options, images, entry, settings, forceAdaptive)
      if (sessionKey !== undefined) body.metadata = { user_id: sessionKey }
      return body
    }
    const responses = protocol === 'openai-responses'
    const body = responses ? buildRelayOneResponsesRequest(options, images, entry, settings, compactionScope)
      : buildRelayOneChatRequest(options, images, entry, settings)
    if (sessionKey !== undefined && (responses || isRelayOneOpenAIModel(entry.id, entry.vendor))) body.prompt_cache_key = sessionKey
    return body
  }

  private async openRequest(
    protocol: RelayOneProtocol,
    body: Record<string, unknown>,
    apiKey: string,
    endpoint: RelayOneEndpointId | undefined,
    signal: AbortSignal,
    remoteCompaction = false,
  ): Promise<Response> {
    let response: Response
    try {
      const url = protocolUrl(protocol, endpoint)
      response = await this.summaries.send(body, url, apiKey, signal, serialized => this.fetchFn(url, {
        method: 'POST',
        headers: {
          ...relayOneHeaders(apiKey),
          accept: 'text/event-stream',
          'accept-encoding': 'identity',
          ...(protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
          ...(remoteCompaction ? { 'x-codex-beta-features': 'remote_compaction_v2' } : {}),
        },
        body: serialized, signal,
      }), remoteCompaction)
    } catch (error) {
      if (signal.aborted) throw new LlmError('MOSBRIDGE request was aborted.', 'ABORTED')
      throw new LlmError('MOSBRIDGE request failed: ' + relayOneSafeDetail(error, apiKey), 'TRANSPORT')
    }
    if (!response.ok) throw await classifyRelayOneResponse(response, apiKey)
    return response
  }

  /** Resolve the key that serves this request. The pool answers with the key the user selected —
   * there is no rotation, so this is stable across requests until the selection changes. A
   * failed request never retries on a different key behind the user's back. */
  private async resolveKey(): Promise<{ apiKey: string; accountId: string | null }> {
    if (this.pool === null) {
      const credentials = await this.store.read()
      if (credentials === null) throw new LlmError('MOSBRIDGE API key is not configured.', 'MISSING_CREDENTIAL')
      return { apiKey: credentials.apiKey, accountId: null }
    }
    const effective = await this.pool.getEffectiveCredential(undefined, this.fetchFn)
    return { apiKey: effective.credentials.apiKey, accountId: effective.account.id }
  }

  /**
   * A 401/403 may describe only one request, a group or a model permission, so it must never
   * disable the key. Only 429 records a short, self-expiring routing cooldown; every other
   * failure stays scoped to this request and is left to the harness retry policy.
   */
  private async noteAccountVerdict(accountId: string | null, error: ClassifiedError): Promise<void> {
    if (this.pool === null || accountId === null) return
    const status = error.relayOneStatus ?? error.status ?? 0
    if (status === 429) {
      await this.pool.markCooldown(accountId, RELAYONE_COOLDOWN_MS, 'MOSBRIDGE 429').catch(() => undefined)
    }
  }

  private async remoteCompact(
    body: Record<string, unknown>,
    model: string,
    scope: string,
    key: string,
    endpoint: RelayOneEndpointId | undefined,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): Promise<RelayOneRemoteCompactionCheckpoint> {
    const response = await this.openRequest('openai-responses', withRelayOneCompactionTrigger(body), key, endpoint, signal, true)
    let checkpoint: RelayOneRemoteCompactionCheckpoint | null = null
    try {
      for await (const chunk of parseResponsesStream(response, signal, undefined, activity)) {
        if (chunk.type !== 'finish') continue
        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
          checkpoint = null
          continue
        }
        const replay = chunk.replayState as { response?: { outputItems?: unknown } } | undefined
        const items = replay?.response?.outputItems
        if (Array.isArray(items)) checkpoint = relayOneCheckpointFromOutputItems(items, model, scope)
      }
      if (checkpoint === null) {
        throw new LlmError('MOSBRIDGE remote compaction did not return exactly one encrypted compaction item.', 'PROTOCOL_ERROR')
      }
      return checkpoint
    } finally {
      await response.body?.cancel().catch(() => undefined)
    }
  }

  private async *requestStream(
    rawOptions: GenerateOptions,
    entry: RelayOneModelEntry,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const settings = await this.settingsStore.read()
    const { apiKey: key, accountId } = await this.resolveKey()
    const credentials: RelayOneCredentials = { apiKey: key, authenticatedAt: 0 }
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(rawOptions), this.options.promptCache)
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestRequestImages(normalized, RELAYONE_MAX_REQUEST_IMAGE_BYTES, images)
    const scope = relayOneCredentialFingerprint(credentials)
    // Never generate a random fallback or key on prompt content: a retry, tool reply, or
    // compaction belongs to the same DSH session. Do not send its local ID to the gateway.
    const sessionId = requestOptions.sessionId?.trim()
    const sessionKey = sessionId && !isAuxiliaryRequest(requestOptions)
      && !requestOptions.messages.some(message => String(message.source?.kind) === 'dsh-session-title-llm')
      && promptCachePolicyOf(PROVIDER_ID, this.options.promptCache).mode !== 'none'
      ? stableSessionId(JSON.stringify([PROVIDER_ID, scope, entry.id, sessionId])) : undefined
    const primary = entry.protocol
    if (primary === null) throw new LlmError('MOSBRIDGE selected a media-only model for a chat request.', 'NOT_FOUND')
    const resolved = resolveProtocol(primary, settings.protocol, accountId === null ? undefined : settings.accountProtocols?.[accountId])
    const strict = resolved.strict
    const fallbackKey = scope + ':' + entry.id + ':' + primary
    // Locks ignore older automatic fallback discoveries; automatic mode keeps its learned fallback.
    let protocol = strict ? resolved.protocol : this.fallbacks.get(fallbackKey) ?? primary
    const remotePair = scope + ':' + entry.id
    const adaptivePair = scope + ':' + entry.id
    let forcedAdaptive = this.forcedAdaptiveThinking.has(adaptivePair)
    const storedCompaction = protocol === 'openai-responses'
      ? latestRelayOneCompaction(requestOptions.messages, entry.id, scope) : null
    let nativeCompaction = storedCompaction?.checkpoint ?? null
    // Reused checkpoints already have a durable origin; only a fresh one may be recorded again.
    let freshCompaction: RelayOneRemoteCompactionCheckpoint | null = null
    if (protocol !== 'openai-responses') {
      noteRelayOneRemoteCompactionResult(sessionId, entry.id, false)
    } else if (!this.unsupportedRemoteCompaction.has(remotePair)) {
      // A protocol switch makes Responses eligible again unless this pair actually refused compaction.
      noteRelayOneRemoteCompactionResult(sessionId, entry.id, true)
    }
    let body = this.buildRequest(protocol, requestOptions, images, entry, settings, scope, sessionKey, forcedAdaptive)
    const payloadTokens = protocol === 'openai-responses' && requestOptions.purpose === undefined
      ? estimateRelayOnePayloadTokens(body) : undefined
    // A DSH compaction request asks for native compression now. Main turns still
    // compact only at the provider's threshold; other auxiliary calls stay untouched.
    const requestedCompaction = requestOptions.purpose === 'compaction'
      && relayOneRemoteCompactionEnabled() && relayOneRemoteCompactionOwns(sessionId, entry.id)
    if (protocol === 'openai-responses' && !this.unsupportedRemoteCompaction.has(remotePair)
      && (requestedCompaction || (requestOptions.purpose === undefined
        && (storedCompaction === null || storedCompaction.index < requestOptions.messages.length - 1)
        && relayOneRemoteCompactionEnabled() && relayOneRemoteCompactionOwns(sessionId, entry.id)
        && payloadTokens !== undefined
        && shouldCompactRelayOneTokens(
          payloadTokens,
          settings.contextWindowOverrides[entry.id] ?? entry.contextWindow,
          sessionId,
          entry.id,
          latestCodexContextAnchor(requestOptions.messages, entry.id, PROVIDER_ID),
        )))) {
      try {
        nativeCompaction = await this.remoteCompact(body, entry.id, scope, key, settings.endpoint, signal, activity)
        freshCompaction = nativeCompaction
        this.unsupportedRemoteCompaction.delete(remotePair)
        noteRelayOneRemoteCompactionResult(sessionId, entry.id, true)
        body = projectFreshRelayOneCompaction(body, nativeCompaction)
      } catch (error) {
        if (signal.aborted) throw error
        if (isDefiniteRelayOneCompactionFailure(error)) {
          this.unsupportedRemoteCompaction.add(remotePair)
          noteRelayOneRemoteCompactionResult(sessionId, entry.id, false)
        }
        // A failed side request never fabricates a checkpoint. Send the original
        // full window; DSH pressure/overflow compaction remains the fallback.
      }
    }
    // At most one extra request per call, before any chunk is yielded; a successful shape is remembered by key/model.
    const open = async (): Promise<Response> => {
      try {
        return await this.openRequest(protocol, body, key, settings.endpoint, signal)
      } catch (error) {
        const classified = error as ClassifiedError
        if (protocol !== 'anthropic' || forcedAdaptive
          || !relayOneGatewayModelId(entry.id).startsWith('claude-')
          || !requiresRelayOneAdaptiveThinking(classified)) throw error
        forcedAdaptive = true
        body = this.buildRequest(protocol, requestOptions, images, entry, settings, undefined, sessionKey, true)
        const retried = await this.openRequest(protocol, body, key, settings.endpoint, signal)
        this.forcedAdaptiveThinking.add(adaptivePair)
        return retried
      }
    }
    let response: Response
    try {
      response = await open()
    } catch (error) {
      const classified = error as ClassifiedError
      // The selected key's request failed. A 429 may start a cooldown, but never
      // disable the key or retry on another account behind the user's back.
      await this.noteAccountVerdict(accountId, classified)
      if (nativeCompaction !== null && isDefiniteRelayOneCompactionFailure(classified)) {
        this.unsupportedRemoteCompaction.add(remotePair)
        noteRelayOneRemoteCompactionResult(sessionId, entry.id, false)
        nativeCompaction = null
        freshCompaction = null
        body = this.buildRequest(protocol, requestOptions, images, entry, settings, undefined, sessionKey, forcedAdaptive)
        response = await open()
      } else {
        const refusal = isRelayOneProtocolUnsupported(classified.relayOneStatus ?? classified.status ?? 0, classified.relayOneDetail ?? '')
        if (strict) {
          if (refusal) throw lockedProtocolFailure(classified, protocol)
          throw error
        }
        const fallback = fallbackRelayOneProtocol(entry, protocol)
        if (fallback === null || protocol !== primary || !refusal) throw error
        this.fallbacks.set(fallbackKey, fallback)
        protocol = fallback
        nativeCompaction = null
        freshCompaction = null
        noteRelayOneRemoteCompactionResult(sessionId, entry.id, false)
        body = this.buildRequest(protocol, requestOptions, images, entry, settings, undefined, sessionKey, forcedAdaptive)
        response = await open()
      }
    }
    if (accountId !== null && this.pool !== null) await this.pool.recordModel(accountId, entry.id).catch(() => undefined)
    activity?.pulse()
    if (protocol === 'openai-responses') {
      yield* this.pumpResponses(response, freshCompaction, signal, activity, entry.id, freshCompaction === null ? payloadTokens : undefined)
      return
    }
    if (response.body === null) throw new LlmError('MOSBRIDGE returned no response stream.', 'PROVIDER_ERROR')
    if (protocol === 'openai-chat') {
      yield* consumeSseStream({
        body: response.body, state: createRelayOneChatStreamState(), activity,
        processLine: processRelayOneChatLine, assertComplete: assertRelayOneChatStreamComplete, closeStream: closeRelayOneChatStream,
      })
      return
    }
    yield* consumeSseStream({
      body: response.body, state: createRelayOneAnthropicStreamState(), activity,
      processLine: processRelayOneAnthropicLine, assertComplete: assertRelayOneAnthropicStreamComplete, closeStream: closeRelayOneAnthropicStream,
    })
  }

  private async *pumpResponses(
    response: Response,
    freshCompaction: RelayOneRemoteCompactionCheckpoint | null,
    signal: AbortSignal,
    activity: StreamActivity | undefined,
    model: string,
    payloadTokens?: number,
  ): AsyncGenerator<StreamChunk> {
    try {
      for await (const chunk of parseResponsesStream(response, signal, undefined, activity, freshCompaction ?? undefined, {
        provider: PROVIDER_ID,
        model,
        ...(payloadTokens === undefined ? {} : { payloadTokens }),
      })) {
        yield freshCompaction === null ? chunk : withRelayOneCompactionMetadata(chunk, freshCompaction)
      }
    } catch (error) {
      if (error instanceof LlmError && /Codex|ChatGPT/.test(error.message)) {
        throw new LlmError(error.message.replace(/Codex|ChatGPT/g, 'MOSBRIDGE'), error.code, { cause: error })
      }
      throw error
    } finally {
      await response.body?.cancel().catch(() => undefined)
    }
  }
}

export { PROVIDER_ID, PROVIDER_NAME }
