import type {
  GenerateOptions as HarnessGenerateOptions,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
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
import { DEFAULT_EFFORTS, POOL_COOLDOWN_MS, PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import { resolveModelInfo } from './catalog.ts'
import { openDesignVisibleModelIds } from './line.ts'
import {
  buildOpenDesignBody,
  isModelEntitlementDenial,
  isUnsupportedMaxTokensError,
  parseServerSentEvents,
  streamErrorCode,
  translate,
  withCompletionTokens,
} from './mapper.ts'
import { openChatStream, firstMessage } from './client.ts'
import { bearerFor, type OpenDesignCredentials, type OpenDesignModelSettings, type OpenDesignModelSettingsStore } from './token-store.ts'
import type { OpenDesignAccountPool, OpenDesignPoolAccount } from './account-pool.ts'

/** Truncated SSE (`STREAM_CLOSED`) and opaque 200 error frames (`UPSTREAM`) are retryable attempt failures;
 * AUTH/QUOTA rotate inside the account pool instead. */
const RETRY_POLICY = createPooledKeyRetryPolicy(
  ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS', 'STREAM_CLOSED', 'UPSTREAM'],
  'dsh-chatgpt-subscription.opendesign.retry',
)

/** Fallback effort ladder when neither the shipped table nor the live catalog describes a model. */
export const REASONING_EFFORT_IDS = DEFAULT_EFFORTS

/** Use `in-history` tool updates so tool removals do not shrink the top-level tool list and bust prefix cache. */
export function toolUpdateMode(): 'in-history' | undefined {
  return 'in-history'
}

export interface OpenDesignAdapterOptions {
  fetchFn: typeof fetch
  /** Durable attachment service, for request images. */
  attachments?: AttachmentImageReader
  /** The account pool this adapter rotates over. */
  accountPool: OpenDesignAccountPool
  /** Response-header deadline override (cleared once headers arrive; streaming is bounded by idle watchdog). */
  headerTimeoutMs?: number
}

interface PickedAccount {
  account: OpenDesignPoolAccount
  credentials: OpenDesignCredentials
}

export class OpenDesignAdapter extends PooledKeyAdapterBase<OpenDesignModelSettings> {
  protected readonly providerId = PROVIDER_ID
  protected readonly providerName = PROVIDER_NAME
  protected readonly retryPolicy = RETRY_POLICY
  protected override readonly requireNonEmptyEfforts = true

  constructor(
    private readonly modelSettings: OpenDesignModelSettingsStore,
    private readonly options: OpenDesignAdapterOptions,
  ) {
    super()
  }

  protected override toolUpdate(): 'in-history' | undefined {
    return toolUpdateMode()
  }

  private get accountPool(): OpenDesignAccountPool {
    return this.options.accountPool
  }

  protected readSettings(): Promise<OpenDesignModelSettings> {
    return this.modelSettings.read()
  }

  protected visibleModelIds(settings: OpenDesignModelSettings): string[] {
    return openDesignVisibleModelIds(settings)
  }

  protected async resolveDescriptor(modelId: string): Promise<ReturnType<typeof resolveModelInfo>> {
    const settings = await this.readSettings()
    return resolveModelInfo(modelId, {
      synced: settings.catalogModels,
      ...(settings.contextWindowOverrides[modelId] === undefined ? {} : { contextWindowOverride: settings.contextWindowOverrides[modelId] }),
      defaultContextWindow: settings.defaultContextWindow,
      defaultMaxTokens: settings.defaultMaxTokens,
    })
  }

  private noAccountError(cause: unknown): LlmError {
    const detail = cause instanceof Error ? cause.message : String(cause)
    return new LlmError(
      `${PROVIDER_NAME} has no usable account: ${detail} Add an API key from the OpenDesign Cloud console in Settings > Subscription.`,
      'AUTH',
      { cause },
    )
  }

  protected async *requestStream(
    rawOptions: HarnessGenerateOptions,
    settings: OpenDesignModelSettings,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    this.assertLineEnabled(settings)
    const { options, images } = await this.prepareRequestOptions(rawOptions, this.options.attachments, signal)
    const info = await this.resolveDescriptor(options.model)
    let body = buildOpenDesignBody(options, { maxTokens: info.maxTokens }, images)
    const refused = new Set<string>()
    let lastError: LlmError | null = null
    // Allow one rewrite from `max_tokens` to `max_completion_tokens` when the gateway rejects the field by name.
    let downgraded = false

    for (;;) {
      let picked: PickedAccount
      try {
        picked = await this.accountPool.getEffectiveCredential(refused, this.options.fetchFn)
      } catch (error) {
        throw lastError ?? this.noAccountError(error)
      }
      const { account, credentials } = picked
      const baseURL = credentials.baseURL?.trim() || settings.baseURL
      const apiKey = bearerFor(credentials)
      const consumer = new AbortController()
      const upstream = AbortSignal.any([signal, consumer.signal])
      const release = await this.acquireAccountSlot(account.id, upstream, signal, settings.maxConcurrentRequests)
      try {
        const opened = await openStreamWithPreConnectionRetry({
          providerName: PROVIDER_NAME,
          signal,
          upstream,
          headerTimeoutMs: this.options.headerTimeoutMs,
          activity,
          open: (headerSignal) => openChatStream({
            fetchFn: this.options.fetchFn,
            baseURL,
            apiKey,
            body,
            signal: headerSignal,
          }),
        })
        if (!opened.ok) {
          const note = errorChain(opened.error)
          const preConnection = isPreConnectionFailure(opened.error)
          lastError = new LlmError(
            preConnection
              ? `${note} The request never reached the gateway: ${baseURL} failed during TLS/connect. Check the network or proxy.`
              : `${note} The gateway connection failed before response headers (HTTP/2 or proxy reset): ${baseURL}. Check the proxy path.`,
            'TRANSPORT',
            { cause: opened.error },
          )
          // Dead network path is not account-specific; stop rather than burning sibling keys on it.
          break
        }
        const { response } = opened
        if (!response.ok) {
          const { raw, detail } = await readHttpErrorDetail(response, firstMessage)
          if (response.status === 400
            && !downgraded
            && body.max_tokens !== undefined
            && (isUnsupportedMaxTokensError(detail) || isUnsupportedMaxTokensError(raw))) {
            downgraded = true
            body = withCompletionTokens(body)
            continue
          }
          const code = streamErrorCode(detail, response.status)
          lastError = new LlmError(`${detail || `HTTP ${response.status}`} [model=${options.model}]`, code, { status: response.status })
          if (code === 'AUTH' || code === 'QUOTA') {
            refused.add(account.id)
            await this.standDown(account.id, code, detail)
            continue
          }
          // Plan entitlement denial rotates to another account without parking this valid credential.
          if (isModelEntitlementDenial(detail, response.status)) {
            refused.add(account.id)
            continue
          }
          break
        }
        if (response.body === null) {
          lastError = new LlmError('gateway returned no response body', 'EMPTY_RESPONSE', { status: response.status })
          break
        }
        const responseBody = tapChunks(response.body, () => activity?.pulse())
        const iterator = translate(parseServerSentEvents(responseBody), options.model)[Symbol.asyncIterator]()
        let yielded = false
        try {
          for (;;) {
            const next = await iterator.next()
            if (next.done === true) break
            yielded = true
            yield next.value
          }
        } catch (error) {
          if (signal.aborted) throw this.callerAbortedError(error)
          const { llmError, note, code } = normalizeStreamError(error)
          if (yielded) throw llmError
          if (code === 'AUTH' || code === 'QUOTA') {
            refused.add(account.id)
            await this.standDown(account.id, code, note)
            lastError = llmError
            continue
          }
          lastError = llmError
          break
        } finally {
          consumer.abort('OpenDesign stream consumer stopped')
          void iterator.return?.(undefined).catch(() => undefined)
        }
        void this.accountPool.recordModel(account.id, options.model)
        return
      } finally {
        release()
      }
    }
    throw lastError ?? new LlmError(`no account could serve the request [model=${options.model}]`, 'UPSTREAM')
  }

  private standDown(accountId: string, code: string, detail: string): Promise<void> {
    return standDownPooledAccount(this.accountPool, accountId, code, detail, {
      providerName: PROVIDER_NAME,
      cooldownMs: POOL_COOLDOWN_MS,
      quotaReason: `${PROVIDER_NAME} credits exhausted`,
    })
  }
}
