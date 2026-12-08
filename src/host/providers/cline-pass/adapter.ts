import {
  EMPTY_RESPONSE_CODE,
  type GenerateOptions as HarnessGenerateOptions,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { setTimeout as sleep } from 'node:timers/promises'
import { LlmError } from '../../common/llm-compat.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import type { AttachmentImageReader } from '../../common/request-images.ts'
import {
  PooledKeyAdapterBase,
  createPooledKeyRetryPolicy,
  errorChain,
  isPreConnectionFailure,
  normalizeStreamError,
  openStreamWithPreConnectionRetry,
  readHttpErrorDetail,
  standDownPooledAccount,
  tapChunks,
} from '../_shared/pooled-key-adapter.ts'
import {
  DEFAULT_MODELS,
  POOL_COOLDOWN_MS,
  PROVIDER_ID,
  PROVIDER_NAME,
  type ClinePassConnection,
  type ClinePassDiscoveredModel,
} from './types.ts'
import { resolveModelInfo } from './catalog.ts'
import { isRecord, parseRouting, unwrapEnvelope, type ClinePipeline } from './protocol.ts'
import {
  buildClinePassBody,
  parseServerSentEvents,
  translate,
  streamErrorCode,
} from './mapper.ts'
import type { ClinePassEngine } from './engine.ts'
import type { ClinePassStore } from './store.ts'
import { listedClinePassCatalogModels, type ClinePassModelSettings, type ClinePassModelSettingsStore } from './token-store.ts'
import type { ClinePassAccountPool } from './account-pool.ts'

/** AUTH/QUOTA rotate inside the account pool and ABORTED is terminal, so all three stay outside retryableCodes. */
const RETRY_POLICY = createPooledKeyRetryPolicy(
  ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  'dsh-chatgpt-subscription.cline-pass.retry',
)

/** Replay a normal-stop turn with zero content or tool calls up to twice (three total attempts). */
const EMPTY_REPLY_REPLAYS = 2
const EMPTY_REPLY_DELAY_MS = 250

export interface ClinePassAdapterOptions {
  /** Durable attachment service, for request images. */
  attachments?: AttachmentImageReader
  /** Response-header deadline override, used by focused transport tests. */
  headerTimeoutMs?: number
}

export class ClinePassAdapter extends PooledKeyAdapterBase<ClinePassModelSettings> {
  protected readonly providerId = PROVIDER_ID
  protected readonly providerName = PROVIDER_NAME
  protected readonly retryPolicy = RETRY_POLICY

  constructor(
    private readonly engine: ClinePassEngine,
    private readonly store: ClinePassStore,
    private readonly modelSettings: ClinePassModelSettingsStore,
    private readonly accountPool: ClinePassAccountPool,
    private readonly options: ClinePassAdapterOptions = {},
  ) {
    super()
  }

  protected readSettings(): Promise<ClinePassModelSettings> {
    return this.modelSettings.read()
  }

  protected visibleModelIds(settings: ClinePassModelSettings): string[] {
    const ids = new Set<string>(DEFAULT_MODELS)
    for (const model of listedClinePassCatalogModels(settings)) ids.add(model.id)
    const hidden = new Set(settings.hiddenModels)
    const enabled = settings.enabledModelIds === null ? null : new Set(settings.enabledModelIds)
    return [...ids].filter((id) => !hidden.has(id) && (enabled === null || enabled.has(id)))
  }

  protected async resolveDescriptor(modelId: string): Promise<ReturnType<typeof resolveModelInfo>> {
    const settings = await this.readSettings()
    const catalogModels = this.store.catalog().models
    const raw = isRecord(catalogModels[modelId]) ? catalogModels[modelId] : undefined
    const discovered: ClinePassDiscoveredModel | undefined = raw === undefined
      ? undefined
      : {
          ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
          ...(typeof raw.contextWindow === 'number' ? { contextWindow: raw.contextWindow } : {}),
          ...(typeof raw.maxTokens === 'number' ? { maxTokens: raw.maxTokens } : {}),
          ...(Array.isArray(raw.inputModalities) ? { inputModalities: raw.inputModalities.filter((item): item is string => typeof item === 'string') } : {}),
          ...(Array.isArray(raw.input) ? { input: raw.input.filter((item): item is string => typeof item === 'string') } : {}),
          ...(typeof raw.reasoning === 'boolean' ? { reasoning: raw.reasoning } : {}),
          ...(Array.isArray(raw.efforts) ? { efforts: raw.efforts.filter((item): item is string => typeof item === 'string') } : {}),
        }
    return resolveModelInfo(modelId, {
      displayName: PROVIDER_NAME,
      synced: settings.catalogModels,
      ...(discovered === undefined ? {} : { discovered }),
      ...(settings.contextWindowOverrides[modelId] === undefined ? {} : { contextWindowOverride: settings.contextWindowOverrides[modelId] }),
      defaultContextWindow: settings.defaultContextWindow,
      defaultMaxTokens: settings.defaultMaxTokens,
    })
  }

  protected async *requestStream(
    rawOptions: HarnessGenerateOptions,
    settings: ClinePassModelSettings,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    this.assertLineEnabled(settings)
    const { options, images } = await this.prepareRequestOptions(rawOptions, this.options.attachments, signal)
    const connection: ClinePassConnection = {
      baseURL: settings.baseURL,
      displayName: PROVIDER_NAME,
      models: [],
      defaultContextWindow: settings.defaultContextWindow,
      maxTokens: settings.defaultMaxTokens,
      streamIdleTimeoutMs: settings.streamIdleTimeoutMs,
      maxConcurrentRequests: settings.maxConcurrentRequests,
    }
    const body = buildClinePassBody(options, connection, images)
    const startedAt = Date.now()
    const trace: string[] = []
    const refused = new Set<string>()
    let firstByteMs = 0
    let firstChunkMs = 0
    let delivered = false
    let lastError: LlmError | null = null
    let attemptIndex = 0
    // Aggregate usage across empty-reply replays because every attempt consumes billable tokens.
    let usage: TokenUsage | undefined
    let emptyReplays = 0

    // One automatically routed request per usable account; AUTH/QUOTA resets attemptIndex for the next account.
    while (attemptIndex < 1) {
      attemptIndex += 1
      let account: Awaited<ReturnType<ClinePassEngine['resolveAccount']>>
      try {
        account = await this.engine.resolveAccount(refused)
      } catch (error) {
        throw lastError ?? this.engine.noAccountError(error)
      }
      const consumer = new AbortController()
      const upstream = AbortSignal.any([signal, consumer.signal])
      const release = await this.acquireAccountSlot(account.id, upstream, signal, settings.maxConcurrentRequests)
      const attemptLabel = '(auto)'
      try {
        const opened = await openStreamWithPreConnectionRetry({
          providerName: PROVIDER_NAME,
          signal,
          upstream,
          headerTimeoutMs: this.options.headerTimeoutMs,
          activity,
          open: (headerSignal) => this.engine.openStream(account, body as unknown as Record<string, unknown>, headerSignal),
        })
        if (!opened.ok) {
          const note = errorChain(opened.error)
          const hint = isPreConnectionFailure(opened.error)
            ? ` The request never reached the gateway: ${account.baseURL} failed during TLS/connect. Check the network, proxy or TUN, or set a custom proxy in the plugin.`
            : ''
          trace.push(attemptLabel)
          lastError = new LlmError(note + hint, 'TRANSPORT', { cause: opened.error })
          continue
        }
        const { response } = opened
        if (!response.ok) {
          const { detail } = await readHttpErrorDetail(response, (parsed) => errorMessage(unwrapEnvelope(parsed)))
          trace.push(attemptLabel)
          const code = streamErrorCode(detail, response.status)
          lastError = new LlmError(`${detail || `HTTP ${response.status}`} [model=${options.model}]`, code, { status: response.status })
          if (code === 'AUTH' || code === 'QUOTA') {
            refused.add(account.id)
            await this.standDown(account.id, code, detail)
            attemptIndex = 0
            this.store.record({
              model: options.model,
              provider: '',
              attempts: trace.map(String),
              ms: Date.now() - startedAt,
              stream: true,
              error: detail.replace(/\s+/g, ' ').trim().slice(0, 200),
              code,
              account: account.name,
            })
          }
          continue
        }
        if (response.body === null) {
          lastError = new LlmError('gateway returned no response body', 'EMPTY_RESPONSE', { status: response.status })
          continue
        }
        const observed: ObservedRouting = { provider: null, canonical: null, pipeline: null, fingerprint: null, anonymous: false }
        const responseBody = tapChunks(response.body, () => {
          activity?.pulse()
          if (firstByteMs === 0) firstByteMs = Date.now() - startedAt
        })
        const iterator = translate(tapRouting(parseServerSentEvents(responseBody), observed))[Symbol.asyncIterator]()
        let yielded = false
        let finishFailure: { message: string; code: string } | null = null
        let finishChunk: Extract<StreamChunk, { type: 'finish' }> | undefined
        // Buffer non-content chunks until real content arrives so an empty-reply replay leaks nothing.
        const held: StreamChunk[] = []
        let contentSeen = false
        try {
          for (;;) {
            const next = await iterator.next()
            if (next.done === true) break
            const chunk = next.value
            if (firstChunkMs === 0) firstChunkMs = Date.now() - startedAt
            if (chunk.type === 'usage') {
              usage = mergeTokenUsage(usage, chunk.usage)
              continue
            }
            if (chunk.type === 'finish') {
              finishChunk = chunk
              if (chunk.reason.kind === 'error') finishFailure = chunk.reason.failure
              continue
            }
            if (!contentSeen && isContentChunk(chunk)) {
              contentSeen = true
              for (const buffered of held) {
                yielded = true
                yield buffered
              }
              held.length = 0
            }
            if (!contentSeen) {
              held.push(chunk)
              continue
            }
            yielded = true
            yield chunk
          }
        } catch (error) {
          if (signal.aborted) throw this.callerAbortedError(error)
          const { llmError, note, code } = normalizeStreamError(error)
          trace.push(attemptLabel)
          const recordStreamFailure = () => {
            this.store.record({
              model: options.model,
              provider: observed.provider ?? '',
              canonical: observed.canonical ?? '',
              attempts: trace.map(String),
              ms: Date.now() - startedAt,
              ttfb: firstByteMs,
              ttft: firstChunkMs,
              stream: true,
              error: note.slice(0, 200),
              code,
              account: account.name,
            })
          }
          // Once content reaches the caller, retrying would duplicate output; surface the error.
          if (yielded) {
            recordStreamFailure()
            throw llmError
          }
          if (code === 'AUTH' || code === 'QUOTA') {
            refused.add(account.id)
            await this.standDown(account.id, code, note)
            attemptIndex = 0
            recordStreamFailure()
          }
          lastError = llmError
          continue
        } finally {
          consumer.abort('Cline Pass stream consumer stopped')
          void iterator.return?.(undefined).catch(() => undefined)
        }
        if (!contentSeen && isEmptyReply(finishChunk) && emptyReplays < EMPTY_REPLY_REPLAYS) {
          emptyReplays += 1
          trace.push(attemptLabel)
          try {
            await sleep(EMPTY_REPLY_DELAY_MS, undefined, { signal })
          } catch (waitError) {
            if (signal.aborted) throw this.callerAbortedError(waitError)
            throw waitError
          }
          // Replay on the same account: the turn was empty, not refused.
          attemptIndex -= 1
          continue
        }
        // Emit aggregated usage once before the single terminal finish chunk.
        if (usage !== undefined) {
          yielded = true
          yield { type: 'usage', usage }
        }
        if (finishChunk !== undefined) {
          yielded = true
          yield finishChunk
        }
        delivered = true
        const warnings: string[] = []
        if (observed.anonymous) {
          warnings.push(`anonymousServed: this answer came from the gateway's anonymous contributor route (${observed.provider ?? 'openai-compatible-private'}) — it may be used for training and carries no zero-data-retention guarantee`)
        }
        trace.push(attemptLabel)
        this.store.record({
          model: options.model,
          provider: observed.provider ?? '',
          canonical: observed.canonical ?? '',
          attempts: trace.map(String),
          ms: Date.now() - startedAt,
          ttfb: firstByteMs,
          ttft: firstChunkMs,
          stream: true,
          error: finishFailure?.message ?? '',
          code: finishFailure?.code ?? '',
          account: account.name,
          fingerprint: observed.fingerprint ?? '',
          anonymous: observed.anonymous,
          warnings,
          ...(usage === undefined ? {} : { usage }),
          effort: options.reasoningEffort === undefined ? '' : String(options.reasoningEffort),
        })
        // Persist the latest fingerprint/provider proof for the model card.
        if (observed.fingerprint !== null || observed.provider !== null) {
          this.store.learn(options.model, {
            ...(observed.provider === null ? {} : { lastProvider: observed.provider }),
            ...(observed.fingerprint === null ? {} : { lastFingerprint: observed.fingerprint }),
          })
        }
        void this.accountPool.recordModel(account.id, options.model)
        return
      } finally {
        release()
      }
    }
    if (!delivered) {
      const message = lastError?.message ?? 'the gateway could not serve the request'
      this.store.record({
        model: options.model,
        provider: '',
        attempts: trace.map(String),
        ms: Date.now() - startedAt,
        ttfb: firstByteMs,
        ttft: firstChunkMs,
        stream: true,
        error: message.slice(0, 200),
        account: '',
      })
      throw lastError ?? new LlmError(`${message} [model=${options.model}]`, 'UPSTREAM')
    }
  }

  private standDown(accountId: string, code: string, detail: string): Promise<void> {
    return standDownPooledAccount(this.accountPool, accountId, code, detail, {
      providerName: PROVIDER_NAME,
      cooldownMs: POOL_COOLDOWN_MS,
      quotaReason: `${PROVIDER_NAME} quota exhausted`,
    })
  }
}

interface ObservedRouting {
  provider: string | null
  canonical: string | null
  pipeline: ClinePipeline | null
  fingerprint: string | null
  anonymous: boolean
}

function isContentChunk(chunk: StreamChunk): boolean {
  return chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta'
}

/** Mapper emits EMPTY_RESPONSE_CODE only after a normal stop that opened no content/tool block. */
function isEmptyReply(finish: Extract<StreamChunk, { type: 'finish' }> | undefined): boolean {
  return finish !== undefined
    && finish.reason.kind === 'error'
    && finish.reason.failure.code === EMPTY_RESPONSE_CODE
}

/** Sum token usage across replayed attempts; returns the first attempt unchanged when un-replayed. */
export function mergeTokenUsage(current: TokenUsage | undefined, next: TokenUsage): TokenUsage {
  if (current === undefined) return next
  const totalTokens = current.totalTokens !== undefined && next.totalTokens !== undefined
    ? current.totalTokens + next.totalTokens
    : undefined
  const cacheReadTokens = (current.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0)
  const cacheWriteTokens = (current.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0)
  const reasoningTokens = (current.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0)
  return {
    inputTokens: current.inputTokens + next.inputTokens,
    outputTokens: current.outputTokens + next.outputTokens,
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cacheReadTokens === 0 ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === 0 ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === 0 ? {} : { reasoningTokens }),
  }
}

function errorMessage(payload: Record<string, unknown>): string {
  const value = payload.error ?? payload.message
  if (typeof value === 'string') return value
  if (isRecord(value) && typeof value.message === 'string') return value.message
  return ''
}

/** Inspect every SSE frame for routing metadata and fingerprint without altering the stream; last reading wins. */
async function* tapRouting(
  payloads: AsyncIterable<unknown | '[DONE]'>,
  observed: ObservedRouting,
): AsyncGenerator<unknown | '[DONE]'> {
  for await (const payload of payloads) {
    if (payload !== '[DONE]') {
      const routing = parseRouting(payload)
      if (routing.finalProvider !== null) {
        observed.provider = routing.finalProvider
        observed.pipeline = routing.pipeline
        observed.anonymous = routing.anonymous
        if (routing.canonicalSlug !== null) observed.canonical = routing.canonicalSlug
      }
      if (routing.fingerprint !== null) observed.fingerprint = routing.fingerprint
    }
    yield payload
  }
}
