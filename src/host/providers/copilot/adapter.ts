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
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { sharedPrefixGroupKey, withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import { requestImageTargetOrOriginal } from '../../common/request-images.ts'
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

/**
 * Process-wide serialization of same-prefix requests.
 *
 * Copilot publishes no cache TTL, so the coordinator is given no warm window: it
 * only stops two requests that share one cold prefix from racing each other into
 * two separate cache entries.
 */
const prefixRequests = new PrefixRequestCoordinator({ waitMs: 2500 })

/**
 * The guarded transport: trade the session token at call time, then send.
 *
 * The trade is deliberately late (inside both the coordinator and the budget-recovery
 * wrapper) so a re-trade cannot reorder two requests that share one cached prefix, and a
 * recovered retry carries the same bearer decision as the first attempt. Exported so the
 * recovery path can be driven directly in tests without inventing a wire output cap the
 * endpoint may refuse.
 */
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
      inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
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
    const { account, credentials } = await this.pool.getEffectiveAccount(undefined, baseFetch, false)
    const normalized = withStaticPrefixOrdering(PROVIDER_ID, normalizeGenerateOptions(options) as NormalizedGenerateOptions, this.options.promptCache)
    const entry = resolveCopilotModel(options.model, this.catalog())
    const requested = normalized.reasoningEffort === undefined || normalized.reasoningEffort === null
      ? null
      : String(normalized.reasoningEffort)
    const effectiveEffort = requested !== null && isCopilotReasoningEffort(requested) && entry.reasoningEfforts.includes(requested)
      ? requested
      : null
    const built = buildCopilotChatRequest({
      model: options.model,
      messages: projectDshMessages(normalized.messages),
      tools: (normalized.tools ?? []).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
      supportedEfforts: entry.reasoningEfforts,
      reasoningEffort: effectiveEffort,
    })
    const groupKey = sharedPrefixGroupKey(PROVIDER_ID, normalized, 'copilot-chat', account.id)
    const guarded = copilotGuardedFetch(baseFetch, async () => this.sessions.bearerFor(account.id, credentials, baseFetch))
    const startedAt = Date.now()
    let response: Response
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
      throw new LlmError(PROVIDER_NAME + ' request failed: ' + (error instanceof Error ? error.message : String(error)), 'TRANSPORT', { cause: error })
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      await this.pool.markAuthFailed(account.id, 'Copilot rejected the GitHub token.').catch(() => undefined)
      throw classifyCopilotFailure(response.status, body)
    }
    if (response.body === null) throw new LlmError(PROVIDER_NAME + ' answered with an empty body.', 'PROVIDER_ERROR')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = createCopilotStreamState()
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
          for (const chunk of processCopilotStreamLine(line, state)) yield chunk
          if (state.finished) break
        }
        if (state.finished) break
      }
      if (!state.finished) {
        buffer += decoder.decode()
        if (buffer.trim() !== '') {
          for (const chunk of processCopilotStreamLine(buffer, state)) yield chunk
        }
        assertCopilotStreamComplete(state)
      }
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
      void reader.cancel().catch(() => undefined)
    }
  }
}

export { PROVIDER_ID, PROVIDER_NAME }
