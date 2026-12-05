import {
  LlmAdapter, ReasoningEffortId, resolveRetryPolicy, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo,
  type LlmResolvedModelInfo, type PreparedAdapterCall, type ResolvedRetryPolicy, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { catalogModelOptions, resolveCodeartsModelFrom, CodeartsCatalogManager } from './catalog.ts'
import { classifyCodeartsFailure, buildCodeartsChatRequest, closeCodeartsStream, createCodeartsStreamState, processCodeartsStreamLine, resolveRequestImages, assertCodeartsStreamComplete, type CodeartsStreamState } from './mapper.ts'
import { CodeartsSettingsStore } from './token-store.ts'
import { CodeartsAccountPool } from './account-pool.ts'
import { signCodeartsRequest } from './signer.ts'
import { codeartsSessionHeaders } from './http.ts'
import {
  CODEARTS_STREAM_IDLE_TIMEOUT_MS, CODEARTS_USER_AGENT, PROVIDER_ID, PROVIDER_NAME, codeartsChatUrl,
} from './types.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.codearts.retry')

function inputModalities(supportsImages: boolean): Array<'text' | 'image'> {
  return supportsImages ? ['text', 'image'] : ['text']
}

export interface CodeartsAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class CodeartsAdapter extends LlmAdapter {
  private readonly pool: CodeartsAccountPool
  private readonly settingsStore: CodeartsSettingsStore
  private readonly catalog: CodeartsCatalogManager
  private readonly options: CodeartsAdapterOptions
  constructor(
    pool: CodeartsAccountPool = new CodeartsAccountPool(),
    settingsStore: CodeartsSettingsStore = new CodeartsSettingsStore(),
    catalog: CodeartsCatalogManager = new CodeartsCatalogManager(),
    options: CodeartsAdapterOptions = {},
  ) {
    super()
    this.pool = pool; this.settingsStore = settingsStore; this.catalog = catalog; this.options = options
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
    const [settings, data] = await Promise.all([this.settingsStore.read(), this.pool.read().catch(() => null)])
    if (!settings.enabled || data === null || data.accounts.length === 0) return []
    void this.catalog.warm()
    return catalogModelOptions(this.catalog.current(), settings, this.catalog.isLive())
      .filter(model => model.enabled)
      .map(model => ({ provider: provider || PROVIDER_ID, id: model.id, name: model.name, inputModalities: inputModalities(model.supportsImages) }))
  }
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    await this.catalog.warm()
    const settings = await this.settingsStore.read()
    const entry = resolveCodeartsModelFrom(this.catalog.current(), model)
    const contextWindow = settings.contextWindowOverrides[model] ?? entry.contextWindow
    const configured = settings.defaultReasoningEffort
    const defaultEffort = configured !== null && entry.reasoningEfforts.includes(configured) ? ReasoningEffortId(configured) : undefined
    return {
      provider, id: model, name: entry.name,
      inputModalities: inputModalities(entry.supportsImages),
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
    yield* wrapStreamWithWatchdog(
      (signal, activity) => this.requestStream(options, signal, activity),
      options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME,
    )
  }
  private async *requestStream(options: GenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const settings = await this.settingsStore.read()
    if (!settings.enabled) throw new LlmError(PROVIDER_NAME + ' 已在设置中停用。', 'PROVIDER_ERROR')
    await this.catalog.warm()
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options), this.options.promptCache)
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const entry = resolveCodeartsModelFrom(this.catalog.current(), options.model)
    const built = buildCodeartsChatRequest(normalized, entry, images)
    const fetchFn = this.options.fetchFn ?? fetch
    const tried = new Set<string>()
    let response: Response | null = null
    let accountId = ''
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const effective = await this.pool.getEffectiveCredential(tried, fetchFn)
      accountId = effective.account.id
      tried.add(accountId)
      const body = Buffer.from(JSON.stringify(built.body))
      const url = codeartsChatUrl()
      const request = new Request(url, {
        method: 'POST',
        headers: {
          accept: 'text/event-stream', 'content-type': 'application/json',
          'x-auth-token': effective.credentials.securityToken, 'x-language': 'zh-cn',
          'app-id': 'CodeAgent3.0', is_confidential: 'false', 'user-agent': CODEARTS_USER_AGENT,
          ...codeartsSessionHeaders(effective.credentials),
        },
        body,
      })
      signCodeartsRequest(request, body, {
        accessKeyId: effective.credentials.accessKeyId, secretAccessKey: effective.credentials.secretAccessKey,
        securityToken: effective.credentials.securityToken,
      })
      request.headers.set('Chat-Id', built.chatId)
      request.headers.set('Session-Id', built.sessionId)
      try {
        // Same wrapper compatibility as fetchSignedCodearts: signed headers,
        // plain URL/init, never a Request object.
        response = await fetchFn(url, {
          method: 'POST',
          headers: Object.fromEntries(request.headers.entries()),
          body,
          signal,
        })
      } catch (error) {
        if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
        throw new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }), 'TRANSPORT', { cause: error })
      }
      activity?.pulse()
      if (response.ok) break
      const detail = (await response.text().catch(() => '')).slice(0, 600)
      if (response.status === 401 || response.status === 403) {
        await this.pool.markAuthFailed(accountId, 'CodeArts rejected the stored credential').catch(() => undefined)
        if (attempt === 0) continue
      } else if (response.status === 429) {
        await this.pool.markCooldown(accountId, 60_000, 'CodeArts rate limit').catch(() => undefined)
        if (attempt === 0) continue
      }
      throw classifyCodeartsFailure(response.status, detail)
    }
    if (response === null || !response.ok) throw new LlmError(PROVIDER_NAME + ': no usable account', 'RATE_LIMIT')
    if (response.body === null) throw new LlmError(t('sc.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state: CodeartsStreamState = createCodeartsStreamState(options.model)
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
          for (const chunk of processCodeartsStreamLine(line, state)) yield chunk
          if (state.finished) return
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') for (const line of buffer.split('\n')) for (const chunk of processCodeartsStreamLine(line, state)) yield chunk
      if (!state.finished) {
        assertCodeartsStreamComplete(state)
        for (const chunk of closeCodeartsStream(state)) yield chunk
      }
    } finally {
      void reader.cancel().catch(() => undefined)
    }
  }
}

export { PROVIDER_ID, PROVIDER_NAME }
export { CODEARTS_STREAM_IDLE_TIMEOUT_MS }

