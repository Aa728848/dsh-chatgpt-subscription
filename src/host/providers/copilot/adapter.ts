import { readStreamLines } from '../../common/sse-reader.ts'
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
import { LlmError, normalizeGenerateOptions, type GenerateOptions as NormalizedGenerateOptions } from '../../common/llm-compat.ts'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { sharedPrefixGroupKey, withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import { MAX_REQUEST_IMAGE_BYTES, offloadOldestRequestImages, requestImageTargetOrOriginal, resolveRequestImages, type AttachmentImageReader } from '../../common/request-images.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { CopilotAccountPool } from './account-pool.ts'
import { CopilotSessionTokenCache } from './session-token.ts'
import { CopilotSettingsStore } from './token-store.ts'
import { convergeCopilotSelection, resolveCopilotModel, type CopilotModelRecord } from './model-catalog.ts'
import { assertCopilotStreamComplete, buildCopilotChatRequest, classifyCopilotFailure, copilotUsage, createCopilotStreamState, processCopilotStreamLine, projectDshMessages } from './mapper.ts'
import { isCopilotReasoningEffort } from '../../../shared/copilot-contracts.ts'
import { recordCopilotCacheUsage } from './cache-stats.ts'
import { PROVIDER_ID, PROVIDER_NAME, copilotHeaders } from './types.ts'
import { COPILOT_CHAT_COMPLETIONS_URL } from './types.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 3,
  retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT'],
  backoff: { initialDelayMs: 1500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.copilot.retry')

/** Process-wide serialization of same-prefix requests. Copilot publishes no cache TTL, so the
 * coordinator is given no warm window: it only stops two requests that share one cold prefix from
 * racing each other into two separate cache entries. */
const prefixRequests = new PrefixRequestCoordinator({ waitMs: 2500 })

/** The guarded transport: trade the session token at call time, then send. The trade is deliberately
 * late (inside both the coordinator and the budget-recovery wrapper) so a re-trade cannot reorder two
 * requests that share one cached prefix, and a recovered retry carries the same bearer decision as the
 * first attempt. Exported so the recovery path can be driven directly in tests without inventing a
 * wire output cap the endpoint may refuse. */
export function copilotGuardedFetch(
  baseFetch: typeof fetch,
  bearer: () => Promise<{ token: string }>,
): typeof fetch {
  return fetchWithContextBudgetRecovery(async (input, init) => {
    const { token } = await bearer()
    return baseFetch(input, {
      ...init,
      headers: { ...copilotHeaders(token), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    })
  })
}

export interface CopilotAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  catalog?: () => readonly CopilotModelRecord[]
  catalogSource?: () => 'live' | 'snapshot' | 'fallback'
  sessions?: CopilotSessionTokenCache
  promptCache?: PromptCacheOverride
}

export class CopilotAdapter extends LlmAdapter {
  private readonly pool: CopilotAccountPool
  private readonly settingsStore: CopilotSettingsStore
  private readonly options: CopilotAdapterOptions
  private readonly sessions: CopilotSessionTokenCache
  /** Carries the main turn's named effort into helper requests (compaction and friends). */
  private readonly effortMemory = new SessionEffortMemory()

  constructor(
    pool: CopilotAccountPool = new CopilotAccountPool(),
    settingsStore: CopilotSettingsStore = new CopilotSettingsStore(),
    options: CopilotAdapterOptions = {},
  ) {
    super()
    this.pool = pool
    this.settingsStore = settingsStore
    this.options = options
    this.sessions = options.sessions ?? new CopilotSessionTokenCache()
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: PROVIDER_NAME }
  }

  providerRetryPolicy(): ResolvedRetryPolicy { return RETRY_POLICY }

  imageRequestPricing(): undefined { return undefined }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
  }

  private catalog(): readonly CopilotModelRecord[] { return this.options.catalog?.() ?? [] }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const settings = await this.settingsStore.read()
    if (!settings.enabled) return []
    const source = this.options.catalogSource?.() ?? 'live'
    const models = convergeCopilotSelection(this.catalog(), settings.enabledModelIds, source)
    return models.map(model => ({
      provider: provider ?? PROVIDER_ID,
      id: model.id,
      name: model.name,
      inputModalities: ['text', 'image'],
    }))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted === true) throw new LlmError('Model resolution was aborted.', 'ABORTED')
    const settings = await this.settingsStore.read()
    const entry = resolveCopilotModel(model, this.catalog())
    const contextWindow = settings.contextWindowOverrides[model] ?? entry.contextWindow
    const configured = settings.defaultReasoningEffort
    const defaultEffort = configured !== null && entry.reasoningEfforts.includes(configured)
      ? ReasoningEffortId(configured)
      : undefined
    return {
      provider,
      id: model,
      name: entry.name,
      inputModalities: ['text', 'image'],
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
    // An auxiliary request (compaction, review) arrives without an effort; following the
    // session's main turn keeps its prefix warm instead of re-reading it at another level.
    const followed = this.effortMemory.follow(options)
    yield* wrapStreamWithWatchdog(
      (signal, activity) => this.requestStream(followed, signal, activity),
      options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME,
    )
  }

  private async *requestStream(options: GenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const baseFetch = this.options.fetchFn ?? fetch
    const settings = await this.settingsStore.read().catch(() => null)
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options) as NormalizedGenerateOptions, this.options.promptCache)
    const entry = resolveCopilotModel(options.model, this.catalog())
    const requested = normalized.reasoningEffort !== undefined && normalized.reasoningEffort !== null && String(normalized.reasoningEffort).trim() !== ''
      ? String(normalized.reasoningEffort).trim()
      : settings?.defaultReasoningEffort ?? null
    const effectiveEffort = requested !== null && isCopilotReasoningEffort(requested) && entry.reasoningEfforts.includes(requested)
      ? requested
      : null
    const resolvedImages = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestRequestImages(normalized, MAX_REQUEST_IMAGE_BYTES, resolvedImages)
    const projectedMessages = projectDshMessages(requestOptions.messages, resolvedImages)
    const topSystem = typeof normalized.system === 'string' ? normalized.system.trim() : ''
    if (topSystem !== '' && projectedMessages[0]?.role !== 'system') {
      projectedMessages.unshift({ role: 'system', content: topSystem })
    }
    const built = buildCopilotChatRequest({
      model: options.model,
      messages: projectedMessages,
      tools: (normalized.tools ?? []).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
      supportedEfforts: entry.reasoningEfforts,
      reasoningEffort: effectiveEffort,
      ...(normalized.maxTokens !== undefined && normalized.maxTokens > 0 ? { maxOutputTokens: normalized.maxTokens } : {}),
      ...(normalized.temperature !== undefined ? { temperature: normalized.temperature } : {}),
      ...(normalized.stop !== undefined && normalized.stop.length > 0 ? { stop: normalized.stop } : {}),
    })
    const tried = new Set<string>()
    let response: Response | null = null
    let startedAt = Date.now()
    const maxAttempts = 8
    const cachePolicy = promptCachePolicyOf(PROVIDER_ID, this.options.promptCache)
    const disableColdStart = cachePolicy.mode === 'none' || this.options.promptCache?.coldStart === 'off'
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const { account, credentials } = await this.pool.getEffectiveAccount(tried.size > 0 ? tried : undefined, baseFetch, false)
      tried.add(account.id)
      const groupKey = disableColdStart ? undefined : sharedPrefixGroupKey(PROVIDER_ID, normalized, 'copilot-chat', account.id)
      const guarded = copilotGuardedFetch(baseFetch, async () => this.sessions.bearerFor(account.id, credentials, baseFetch))
      startedAt = Date.now()
      try {
        response = await fetchWithPrefixCoordination(
          guarded,
          prefixRequests, groupKey, undefined,
          COPILOT_CHAT_COMPLETIONS_URL,
          { method: 'POST', body: JSON.stringify(built.body), signal },
        )
        activity?.pulse()
      } catch (error) {
        if (signal.aborted) throw new LlmError(PROVIDER_NAME + ' request was aborted.', 'ABORTED', { cause: error })
        const transport = new LlmError(PROVIDER_NAME + ' request failed: ' + (error instanceof Error ? error.message : String(error)), 'TRANSPORT', { cause: error })
        const hasAlt = typeof this.pool.hasAnotherAvailableAccount === 'function'
          && await this.pool.hasAnotherAvailableAccount(tried).catch(() => false)
        if (hasAlt) continue
        throw transport
      }
      if (response.ok) break
      const body = await response.text().catch(() => '')
      const status = response.status
      const isAuth = status === 401 || status === 403
      const isTransient = status === 429 || status === 408 || status >= 500
      const hasAlt = typeof this.pool.hasAnotherAvailableAccount === 'function'
        && await this.pool.hasAnotherAvailableAccount(tried).catch(() => false)
      if (isAuth) {
        await this.pool.markAuthFailed?.(account.id, 'Copilot rejected the GitHub token.').catch(() => undefined)
        if (hasAlt) continue
      } else if (isTransient && hasAlt) {
        const waitMs = status === 429 ? (retryAfterMs(response.headers) ?? 60_000) : 30_000
        await this.pool.markCooldown?.(account.id, waitMs, 'Copilot temporary limit').catch(() => undefined)
        continue
      }
      const err = classifyCopilotFailure(status, body)
      const waitHeader = status === 429 ? retryAfterMs(response.headers) : undefined
      if (waitHeader !== undefined) {
        (err as { providerRetryAfterMs?: number }).providerRetryAfterMs = waitHeader
      }
      throw err
    }
    if (response === null || !response.ok) throw new LlmError(PROVIDER_NAME + ': no usable account.', 'RATE_LIMIT')
    if (response.body === null) throw new LlmError(PROVIDER_NAME + ' answered with an empty body.', 'PROVIDER_ERROR')
    const state = createCopilotStreamState()
    const pendingFinish: StreamChunk[] = []
    try {
      for await (const line of readStreamLines(response.body, { activity, cancelOnEarlyReturn: true })) {
        for (const chunk of processCopilotStreamLine(line, state)) {
          if (chunk.type === 'finish') {
            pendingFinish.push(chunk)
          } else {
            yield chunk
          }
        }
        // Keep draining until [DONE] or EOF after finish_reason so trailing usage frames are not lost.
        if (line.trim() === 'data: [DONE]') break
      }
      if (!state.finished) assertCopilotStreamComplete(state)
      for (const chunk of pendingFinish) yield chunk
    } finally {
      const usage = state.usage ?? copilotUsage(undefined)
      if (usage !== null) {
        recordCopilotCacheUsage({
          inputTokens: usage.inputTokens + (usage.cacheReadTokens ?? 0),
          outputTokens: usage.outputTokens,
          cachedTokens: usage.cacheReadTokens ?? 0,
          totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0),
          at: startedAt,
        })
      }
    }
  }
}

export { PROVIDER_ID, PROVIDER_NAME }
