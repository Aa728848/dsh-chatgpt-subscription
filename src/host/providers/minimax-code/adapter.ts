
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'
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
import {
  DEFAULT_CONTEXT_WINDOW,
  PROVIDER_ID,
  PROVIDER_NAME,
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  computeMinimaxAuthOwner,
  messagesUrl,
  redactToken,
} from './types.ts'
import {
  MINIMAX_CODE_MODELS,
  contextWindowForModel,
  isThinkingDisabledEffort,
  minimaxCodeModelDef,
  resolveMinimaxCodeEnabledModelIds,
} from './model-catalog.ts'
import type { MinimaxCodeReasoningEffort } from '../../../shared/minimax-code-contracts.ts'
import {
  MinimaxCodeCredentialStore,
  MinimaxCodeModelSettingsStore,
  type MinimaxCodeCredentials,
  type MinimaxCodeModelSettings,
  type MinimaxCodePreferenceStore,
} from './token-store.ts'
import {
  MinimaxCodeUnauthorizedError,
  ensureAccessToken,
} from './oauth.ts'
import { modelRequestHeaders, summarizeFailureBody } from './client.ts'
import { inBandAnthropicStatus, reclassifyInBandError } from '../../common/stream-error.ts'
import {
  assertRequestBodyFits,
  assertStreamComplete,
  buildMinimaxRequest,
  clampOutputToContext,
  closeMinimaxStream,
  createStreamState,
  estimatedInputTokens,
  maxOutputTokensFor,
  floorForcedThinkingTokens,
  maxRequestImageBytes,
  MAX_REQUEST_VIDEO_BYTES,
  offloadOldestRequestImages,
  offloadOldestRequestVideos,
  processMinimaxStreamLine,
  resolveRequestVideos,
  type AttachmentVideoReader,
  resolveRequestImages,
  type AttachmentImageReader,
  type ResolvedRequestImages,
  type ResolvedRequestVideos,
} from './mapper.ts'
import {
  MinimaxSignedReasoningSeedCache,
  isMinimaxThinkingSignatureError,
  resolveMinimaxSignedReasoningSeed,
  stripSyntheticReasoningSeed,
} from './signed-reasoning-seed.ts'
import { agentBaseUrl } from './types.ts'
import { fileRef, uploadMediaFile } from './files-api.ts'
import type { MinimaxCodeAccountPool } from './account-pool.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions as NormalizedGenerateOptions } from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { sharedPrefixGroupKey, withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { offloadRequestImagesWithStickyBudget } from '../../common/request-images.ts'
import { StickyImageBudgetStore } from '../../common/sticky-image-budget.ts'
import type { ProviderFailureClassification } from '../../common/failure-classification.ts'
import { wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { orderReasoningEfforts } from '../../common/reasoning-efforts.ts'
import { requestImageTargetOrOriginal } from '../../common/request-images.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { recordCacheWarmupUsage } from '../../runtime/cache-warmup/index.ts'

/**
 * Retry 5xx, rate limit, transport and timeout failures; never a refused credential, provider 4xx or an aborted call.
 */
export const MINIMAX_CODE_RETRY_POLICY_CONFIG: {
  mode: 'normal'
  maxRetries: number
  retryableCodes: string[]
  backoff: { initialDelayMs: number; maxDelayMs: number; jitterRatio: number }
} = {
  mode: 'normal',
  maxRetries: 3,
  retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}

const RETRY_POLICY = resolveRetryPolicy(
  MINIMAX_CODE_RETRY_POLICY_CONFIG,
  'dsh-chatgpt-subscription.minimax-code.retry',
)

/** What one failed response means for the retry policy. */
export interface MinimaxFailureClassification extends ProviderFailureClassification {
  /** DSH error code; decides whether the route retries. */
  code: string
  /** Message shown to the user, with the service's own text appended. */
  message: string
  /** True only when the failure is worth retrying. */
  retryable: boolean
  /**
   * Account-scoped only for a spent Token Plan window; back-pressure and request errors belong to the request.
   */
  accountScoped: boolean
}

/**
 * Default cooldown for a rate-limited account, shared with the sibling lines.
 */
const POOL_COOLDOWN_MS = 15 * 60_000

/**
 * Spent-window fallback; 15 minutes would let the account re-enter inside the same five-hour window.
 */
const QUOTA_WINDOW_COOLDOWN_MS = 5 * 60 * 60_000

/**
 * A weekly window is not an interval window: cooling five hours would spend a request
 * every five hours to learn an answer that changes at most once a week.
 */
const WEEKLY_WINDOW_COOLDOWN_MS = 7 * 24 * 60 * 60_000

/** Body text naming the weekly window rather than the interval one. */
const WEEKLY_QUOTA_WINDOW_PATTERN = /weekly|周(?:额度|配额|重置|窗口)|每周/iu

/**
 * Cooldown from the window named in the body, never Retry-After; a spent plan does not refill in N seconds.
 */
function quotaCooldownMs(bodyText: string): number {
  return WEEKLY_QUOTA_WINDOW_PATTERN.test(bodyText) ? WEEKLY_WINDOW_COOLDOWN_MS : QUOTA_WINDOW_COOLDOWN_MS
}

/**
 * Raw-body phrases for terminal account refusals, because envelopes put the verdict in different fields.
 * This is the fallback when the body carries no numeric status code.
 */
const QUOTA_EXHAUSTED_PATTERNS = [
  // English phrases; bare "quota" or "balance" would misclassify ordinary rate limits.
  /insufficient\s+(?:balance|quota|credit|funds)/i,
  /(?:balance|credit)\s+(?:is\s+)?(?:exhausted|depleted|insufficient|not\s+enough)/i,
  /quota\s+(?:is\s+)?(?:exhausted|depleted|used\s*up|run\s*out)/i,
  /exceeded\s+(?:your\s+)?(?:current\s+)?(?:quota|balance|credit|token|usage)/i,
  /exceeded_current_quota_error/i,
  /account\s+balance/i,
  /arrears/i,
  /recharge/i,
  // Chinese wording, since MiniMax answers in its own language.
  /(?:余额|额度|配额)[^，。；;]{0,4}?(?:不足|不够|耗尽|用尽|用完|已用光)/u,
  // 请充值、需立即充值、充值后重试 — a call to action no rate limit ever issues.
  /(?:请|需|需要|立即|尽快)[^，。；;]{0,4}?(?:充值|续费|购买套餐|购买额度)/u,
  // 欠费、已欠费 — billing, never back-pressure.
  /欠费/u,
  // 超出额度 / 超过配额. Deliberately NOT 限制 or 上限 on their own: 请求超过频率限制
  // is the standard Chinese rate-limit sentence and has to stay retryable.
  /(?:超出|超过)[^，。；;]{0,6}?(?:额度|配额|余额)/u,
]

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

/**
 * Upstream codes 2056/2067 mean a spent usage window: terminal and account-scoped.
 * 2013 is generic invalid-params and must never be treated as quota.
 */
const USAGE_LIMIT_UPSTREAM_STATUS_CODES: ReadonlySet<number> = new Set([2056, 2067])

function isUsageLimitStatusCode(code: number | undefined): boolean {
  return code !== undefined && USAGE_LIMIT_UPSTREAM_STATUS_CODES.has(code)
}

/** A JSON object, or undefined for anything else (including a failed parse). */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** The whole number one field holds, or undefined when it holds anything else. */
function integerOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/**
 * Read the status code from all three envelopes (`base_resp`, `errorCode`, Messages `code`);
 * any single field would miss real refusals.
 */
function statusCodeIn(record: Record<string, unknown> | undefined): number | undefined {
  if (record === undefined) return undefined
  return integerOrUndefined(asRecord(record.base_resp)?.status_code)
    ?? integerOrUndefined(record.errorCode)
    ?? integerOrUndefined(record.code)
}

/**
 * Whether the body own code names a spent window, including the in-band `{ error }` wrapper.
 */
function namesUsageLimitStatusCode(bodyText: string): boolean {
  const text = bodyText.trim()
  if (text === '') return false
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return false
  }
  const record = asRecord(parsed)
  if (record === undefined) return false
  return isUsageLimitStatusCode(statusCodeIn(record))
    || isUsageLimitStatusCode(statusCodeIn(asRecord(record.error)))
}

/**
 * Spent window by code or wording; both feed one verdict.
 */
function namesSpentWindow(bodyText: string): boolean {
  return namesUsageLimitStatusCode(bodyText) || matchesAny(bodyText, QUOTA_EXHAUSTED_PATTERNS)
}

/**
 * 403 with a spent-window body is quota, not a refused credential; a 401 always remains a credential failure.
 */
function isSpentWindow403(status: number, bodyText: string): boolean {
  return status === 403 && namesSpentWindow(bodyText)
}

/**
 * One spent-window classification regardless of whether 403 or 429 carried it.
 */
function quotaExhaustedFailure(detail: string): MinimaxFailureClassification {
  return {
    code: 'PROVIDER_ERROR',
    retryable: false,
    accountScoped: true,
    message: PROVIDER_NAME + ' reports the account quota is exhausted: '
      + (detail === '' ? 'no remaining quota' : detail)
      + '. Top up or wait for the window to reset.',
  }
}

/**
 * Classify a non-2xx response for retry; a 401 names the sign-in remedy.
 */
export function classifyMinimaxFailure(status: number, bodyText: string): MinimaxFailureClassification {
  const detail = summarizeFailureBody(bodyText)
  if (isHttpContextOverflow(status, bodyText)) {
    return { code: CONTEXT_OVERFLOW_CODE, retryable: false, accountScoped: false, message: `${PROVIDER_NAME} context window exceeded: ${detail}` }
  }

  // Check 403 quota bodies before the credential branch, or a spent window is cooled as a bad token.
  if (isSpentWindow403(status, bodyText)) {
    return quotaExhaustedFailure(detail)
  }

  if (status === 401 || status === 403) {
    return {
      code: 'INVALID_CREDENTIAL',
      retryable: false,
      // markAuthFailed, not markCooldown, owns this one — see the pool branch in
      // the adapter. It is still this account's verdict and no other's, so the
      // flag is true even though the call that consumes it is a different one.
      accountScoped: true,
      message: PROVIDER_NAME + ' rejected the stored credential (' + status + '). Sign in again in the '
        + 'MiniMax Code app, then reopen this card.'
        + (detail === '' ? '' : ' ' + detail),
    }
  }

  if (status === 429) {
    // Same question as the 403 above and the same answer, from the same predicate:
    // the upstream usage-limit CODE first, the wording table as the fallback for the
    // envelopes that carry a sentence and no number.
    if (namesSpentWindow(bodyText)) {
      return quotaExhaustedFailure(detail)
    }
    // Back-pressure: every account behind the same plan would be refused the same
    // way, so this is NOT accountScoped and cooling it would empty the pool.
    return {
      code: 'RATE_LIMIT',
      retryable: true,
      accountScoped: false,
      message: PROVIDER_NAME + ' is rate limited or overloaded (429): '
        + (detail === '' ? 'too many requests' : detail) + '. Retrying with backoff.',
    }
  }

  if (status >= 500) {
    return {
      code: 'SERVER',
      retryable: true,
      accountScoped: false,
      message: PROVIDER_NAME + ' upstream server error (' + status + '): '
        + (detail === '' ? 'the model provider is temporarily unavailable' : detail)
        + '. Retrying with backoff.',
    }
  }

  if (status === 400) {
    return {
      code: 'PROVIDER_ERROR',
      retryable: false,
      accountScoped: false,
      message: PROVIDER_NAME + ' rejected the request (400): '
        + (detail === '' ? 'the request was not accepted' : detail),
    }
  }

  return {
    code: 'PROVIDER_ERROR',
    retryable: false,
    accountScoped: false,
    message: PROVIDER_NAME + ' API error (' + status + '): ' + (detail === '' ? 'No response' : detail),
  }
}

export interface MinimaxCodeAdapterOptions {
  fetchFn?: typeof fetch
  /** Attachment seam: verified bytes for one durable image. */
  attachments?: AttachmentImageReader
  /**
   * Attachment seam: verified bytes for one durable video; absent degrades to the
   * honest "unavailable" text, like the image seam.
   */
  videos?: AttachmentVideoReader
  /**
   * Optional account pool; without it the route keeps single-credential rotation and refresh.
   */
  accountPool?: MinimaxCodeAccountPool
  /** Optional deployment override for cache-prefix behaviour. */
  promptCache?: PromptCacheOverride
}

const minimaxPrefixRequests = new PrefixRequestCoordinator()
const minimaxStickyImages = new StickyImageBudgetStore('minimax-code')

/** The reasoning levels one model advertises, from the hardcoded directory. */
function effortsForModel(modelId: string): string[] {
  return [...(minimaxCodeModelDef(modelId)?.reasoningEfforts ?? [])]
}

/** Input modalities one model accepts, defaulting to text when it is unknown. */
function modalitiesForModel(modelId: string): Array<'text' | 'image' | 'video'> {
  return [...(minimaxCodeModelDef(modelId)?.inputModalities ?? ['text'])]
}

/**
 * Advertise a default effort the model supports; allow "off" only where thinking can be disabled.
 */
function resolveDefaultEffort(
  model: { reasoningEfforts: readonly string[]; defaultReasoningEffort: MinimaxCodeReasoningEffort | null; thinking: string },
  globalEffort: MinimaxCodeReasoningEffort | null | undefined,
): string | undefined {
  const efforts = model.reasoningEfforts
  if (globalEffort === null || globalEffort === undefined) return undefined
  if (model.thinking !== 'always-on' && isThinkingDisabledEffort(globalEffort)) return 'none'
  return efforts.includes(globalEffort) ? globalEffort : undefined
}


function isContentBlockRecord(block: unknown): block is Record<string, unknown> {
  return typeof block === 'object' && block !== null && !Array.isArray(block)
}

/** The media type one media block declares, or undefined when it is text. */
function mediaTypeForBlock(block: Record<string, unknown>): string | undefined {
  if (block.type !== 'image' && block.type !== 'video') return undefined
  const source = isContentBlockRecord(block.source) ? block.source : undefined
  const direct = typeof block.mediaType === 'string' ? block.mediaType : undefined
  const fromSource = typeof source?.media_type === 'string' ? source.media_type : undefined
  return direct ?? fromSource
}

/** Base64 length of a block's inline payload, or its stored size, or undefined. */
function encodedLengthForBlock(
  block: Record<string, unknown>,
  resolved: ResolvedRequestImages | ResolvedRequestVideos | undefined,
): number | undefined {
  const inline = typeof block.data === 'string' ? block.data : undefined
  if (inline !== undefined && inline !== '') return inline.length
  const attachment = isContentBlockRecord(block.attachment) ? block.attachment : undefined
  const bytes = typeof attachment?.bytes === 'number' ? attachment.bytes : undefined
  return bytes === undefined ? undefined : Math.ceil(bytes / 3) * 4
}

/** The base64 payload of a block, read from storage when it is not inline. */
function encodedForBlock(
  block: Record<string, unknown>,
  resolved: ResolvedRequestImages | ResolvedRequestVideos | undefined,
): string {
  const inline = typeof block.data === 'string' ? block.data : undefined
  if (inline !== undefined && inline !== '') return inline
  const attachment = isContentBlockRecord(block.attachment) ? block.attachment : undefined
  const id = typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : undefined
  if (id === undefined || resolved === undefined) return ''
  const entry = (resolved as ReadonlyMap<string, { kind: string; data?: string }>).get(id)
  return entry?.kind === 'inline' && entry.data !== undefined ? entry.data : ''
}

/**
 * Upload media that cannot fit inline after offload; a failed upload leaves it inline and does not fail the turn.
 */
async function uploadOversizedMedia(
  options: NormalizedGenerateOptions,
  images: ResolvedRequestImages,
  videos: ResolvedRequestVideos | undefined,
  credentials: MinimaxCodeCredentials,
  accountKey: string | undefined,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<NormalizedGenerateOptions> {
  if (accountKey === undefined) return options
  // The Files API hangs off the MESSAGES path, not the host, so the base must
  // be the messages URL this adapter is about to post to. Deriving it from the
  // host asks /files/upload, which answers an HTML 404 page instead of the
  // API's own error.
  const baseUrl = messagesUrl(credentials.region)
  const inlineCeiling = Math.min(maxRequestImageBytes(), MAX_REQUEST_VIDEO_BYTES)
  const uploads: Array<Promise<{ block: Record<string, unknown>; ref: string } | undefined>> = []

  const collect = (
    content: unknown,
    resolved: ResolvedRequestImages | ResolvedRequestVideos | undefined,
  ): void => {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (!isContentBlockRecord(block)) continue
      const mediaType = mediaTypeForBlock(block)
      if (mediaType === undefined) continue
      const bytes = encodedLengthForBlock(block, resolved)
      // Below the inline ceiling the media is cheaper to send as bytes than to
      // upload, so it is left alone.
      if (bytes !== undefined && bytes <= inlineCeiling) continue
      uploads.push(
        uploadMediaFile(
          {
            accessToken: credentials.accessToken,
            baseUrl,
            base64: encodedForBlock(block, resolved),
            bytes: bytes ?? 0,
            mediaType,
            ...(signal === undefined ? {} : { signal }),
          },
          accountKey,
          { fetchFn },
        ).then((fileId) =>
          fileId === undefined ? undefined : { block, ref: fileRef(fileId) },
        ).catch(() => undefined),
      )
    }
  }

  for (const message of options.messages) {
    collect(message.content, images)
    collect(message.content, videos)
  }

  const settled = (await Promise.all(uploads)).filter((entry): entry is { block: Record<string, unknown>; ref: string } => entry !== undefined)
  if (settled.length === 0) return options

  const byBlock = new Map<unknown, string>()
  for (const entry of settled) byBlock.set(entry.block, entry.ref)
  return {
    ...options,
    messages: options.messages.map((message) => {
      if (!Array.isArray(message.content)) return message
      let changed = false
      const content = message.content.map((block) => {
        const ref = byBlock.get(block)
        if (ref === undefined) return block
        changed = true
        return { ...block, uploadedRef: ref }
      })
      return changed ? { ...message, content } : message
    }),
  }
}

/**
 * Terminal MODEL_SUBSTITUTED failure; not retryable because each retry bills the substituted model.
 */
export const MODEL_SUBSTITUTED_CODE = 'MODEL_SUBSTITUTED'

/**
 * Model ids match case-insensitively; any other difference is a substitution.
 */
function sameModelId(requested: string, answered: string): boolean {
  return requested.trim().toLowerCase() === answered.trim().toLowerCase()
}

/**
 * Name both requested and answered ids, with the model change the user must make.
 */
function modelSubstitutedFailure(requested: string, answered: string): LlmError {
  return new LlmError(
    PROVIDER_NAME + ' answered with a different model than the one requested: '
    + 'the request asked for "' + requested + '", and the service answered as "' + answered + '". '
    + 'This endpoint does not reject a model id it cannot route — it silently runs another one — '
    + 'so the id "' + requested + '" is not being served and the request was billed at the '
    + 'answering model\'s rate instead. Nothing was retried, because the same request would be '
    + 'answered the same way. Pick a different model for this line, or check whether '
    + '"' + requested + '" is still offered, then send the request again.',
    MODEL_SUBSTITUTED_CODE,
    { status: 200 },
  )
}

export class MinimaxCodeAdapter extends LlmAdapter {
  // Declared and assigned explicitly rather than as constructor parameter
  // properties: Node's type-stripping loader rejects a parameter property
  // outright, and this package is imported directly by tooling that runs
  // TypeScript as-is.
  private readonly store: MinimaxCodeCredentialStore
  /**
   * File fallback for model settings when no register seam exists.
   */
  private readonly modelSettings: MinimaxCodeModelSettingsStore
  /**
   * Registered model settings when the harness offers that seam.
   */
  private readonly preferences: MinimaxCodePreferenceStore | undefined
  private readonly options: MinimaxCodeAdapterOptions
  /** Follows the session's main-turn effort onto auxiliary (compaction/timeline/review) requests. */
  private readonly effortMemory = new SessionEffortMemory()
  /** Real signed reasoning exemplars are account/model scoped and live for this adapter process only. */
  private readonly signedSeedCache = new MinimaxSignedReasoningSeedCache()

  constructor(
    store: MinimaxCodeCredentialStore = new MinimaxCodeCredentialStore(),
    options: MinimaxCodeAdapterOptions = {},
    modelSettings: MinimaxCodeModelSettingsStore = new MinimaxCodeModelSettingsStore(),
    preferences?: MinimaxCodePreferenceStore,
  ) {
    super()
    this.store = store
    this.options = options
    this.modelSettings = modelSettings
    this.preferences = preferences
  }

  /**
   * Read live settings; not memoized so a disabled model disappears without a restart.
   */
  private settings(): Promise<MinimaxCodeModelSettings> {
    return this.preferences ? Promise.resolve(this.preferences.status()) : this.modelSettings.read()
  }

  /**
   * The pool selects the account and owns refresh; without a pool read and renew the single credential.
   */
  private async acquireCredential(
    fetchFn: typeof fetch,
    signal: AbortSignal | undefined,
    /**
     * Accounts already refused during this request, excluded from rotation.
     */
    excludeAccountIds?: ReadonlySet<string>,
  ): Promise<{ credentials: MinimaxCodeCredentials; accountId: string | undefined }> {
    const pool = this.options.accountPool
    if (pool !== undefined) {
      const effective = await pool.getEffectiveCredential(excludeAccountIds, fetchFn)
      return { credentials: effective.credentials, accountId: effective.account.id }
    }
    return { credentials: await ensureAccessToken(this.store, { fetchFn, signal }), accountId: undefined }
  }

  /**
   * Renew the account that actually failed; otherwise refresh the single credential.
   */
  private async renewCredential(
    accountId: string | undefined,
    fetchFn: typeof fetch,
    signal: AbortSignal | undefined,
    refused: string,
  ): Promise<MinimaxCodeCredentials> {
    const pool = this.options.accountPool
    if (pool !== undefined) {
      if (accountId === undefined) {
        throw new Error('the refused credential does not belong to a pooled account ' + redactToken(refused))
      }
      return await pool.renewCredential(accountId, fetchFn)
    }
    return await ensureAccessToken(this.store, { fetchFn, signal, force: true })
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }

  providerRetryPolicy(): ResolvedRetryPolicy {
    return RETRY_POLICY
  }

  imageRequestPricing(): undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
  }

  /**
   * Shipped catalog filtered by the line switch and per-model selection; nothing is fetched.
   */
  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || PROVIDER_ID
    const settings = await this.settings()
    if (settings.enabled === false) return []
    const enabled = new Set(resolveMinimaxCodeEnabledModelIds(settings.enabledModelIds, true))
    return MINIMAX_CODE_MODELS
      .filter((model) => enabled.has(model.id))
      .map((model) => ({
        provider: prov,
        id: model.id,
        name: model.name,
        inputModalities: [...model.inputModalities],
      }))
  }

  /**
   * Resolve one model using the live selection and effective context window.
   */
  async resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted === true) throw new LlmError('MiniMax Code model resolution aborted', 'ABORTED')
    const settings = await this.settings()
    const entry = minimaxCodeModelDef(modelId)
    // `default` is not a strength level; it means no level, so it cannot rank above `max`.
    const efforts = orderReasoningEfforts(effortsForModel(modelId), ['low', 'medium', 'high', 'xhigh', 'max'])
    const contextWindow = contextWindowForModel(modelId, settings.contextWindowOverrides)
    const defaultEffort = entry === undefined
      ? undefined
      : resolveDefaultEffort(entry, settings.defaultReasoningEffort)
    return {
      provider,
      id: modelId,
      name: entry?.name ?? modelId,
      inputModalities: modalitiesForModel(modelId),
      toolUpdate: 'in-history',
      context: { contextWindow },
      // Let requestStream compute the dynamic cap; only floor forced-thinking requests that need it.
      ...(efforts.length === 0
        ? {}
        : {
            reasoning: {
              efforts: efforts.map((effort) => ({ id: ReasoningEffortId(effort), name: effort })),
              ...(defaultEffort === undefined ? {} : { defaultEffort: ReasoningEffortId(defaultEffort) }),
            },
          }),
    }
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  /**
   * Materialize only an explicitly configured default effort; a caller-supplied effort passes through.
   */
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const settings = await this.settings()
    const configured = settings.defaultReasoningEffort
    // Give an auxiliary request the session's main-turn effort before the default
    // is applied, so a compaction body matches the conversation it summarizes.
    const followed = this.effortMemory.follow(options)
    const effort = followed.reasoningEffort ?? (configured === null ? undefined : configured)
    const effectiveOptions: GenerateOptions = effort === undefined || effort === null
      ? followed
      : { ...followed, reasoningEffort: ReasoningEffortId(String(effort)) }

    yield* wrapStreamWithWatchdog(
      (watchdogSignal, activity) => this.requestStream(effectiveOptions, watchdogSignal, activity),
      options.signal,
      STREAM_IDLE_TIMEOUT_MS,
      STREAM_IDLE_TIMEOUT_CODE,
      PROVIDER_NAME,
    )
  }

  private async *requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch
    const requestStartedAt = Date.now()
    const settings = await this.settings()
    const entry = minimaxCodeModelDef(options.model)
    // Use the same context-window reader as the card and resolveModel, so overrides affect requests.
    const contextWindow = contextWindowForModel(options.model, settings.contextWindowOverrides)

    // The image budget is MiniMax own, not Kimi 1.5 MB: that number would drop ordinary 10 MB images.
    // The catalog attachment count describes the Files API, not inline images. Video has its own larger budget and offload pass; run it first.
    const normalized = withStaticPrefixOrdering('minimax-code', normalizeGenerateOptions(options), this.options.promptCache)
    const imageBudget = maxRequestImageBytes()
    const sticky = promptCachePolicyOf('minimax-code', this.options.promptCache).stickyImages
      ? offloadRequestImagesWithStickyBudget(
          normalized,
          imageBudget,
          Math.max(1, Math.floor(imageBudget / 2)),
          undefined,
          minimaxStickyImages.priorDroppedKeys(normalized.sessionId),
        )
      : undefined
    const requestOptions = offloadOldestRequestVideos(
      sticky?.options ?? offloadOldestRequestImages(normalized, imageBudget),
      MAX_REQUEST_VIDEO_BYTES,
    ) as NormalizedGenerateOptions
    if (sticky !== undefined && sticky.newlyDroppedKeys.length > 0) {
      minimaxStickyImages.record(normalized.sessionId, sticky.allDroppedKeys)
    }
    const [images, videos] = await Promise.all([
      resolveRequestImages(requestOptions, this.options.attachments, signal),
      resolveRequestVideos(requestOptions, this.options.videos, signal),
    ])

    // Clamp the output cap to the request window, but floor forced-thinking calls so they do not return empty text.
    // Computed once because it depends only on model, request and window.
    const flooredMax = floorForcedThinkingTokens(options.model, requestOptions.maxTokens)
    const requestedMax = flooredMax ?? maxOutputTokensFor(options.model, contextWindow)
    const effectiveMax = clampOutputToContext(requestedMax, contextWindow, estimatedInputTokens(requestOptions))

    // One rotation round per account; `tried` prevents reselecting an account this turn already refused.
    const tried = new Set<string>()
    // Hoist the serving account and auth owner so later refusals and stream state name the right account.
    let credentials: MinimaxCodeCredentials
    let authOwner: string
    // The pool account serving this request, absent for the single-credential path.
    let accountId: string | undefined
    let response: Response
    /**
     * The model id actually written to the wire, read back from the serialized body.
     * It is the comparison basis for the served-model check and turns that check off when absent.
     */
    let wireModel: string | undefined
    //
    // Hoisted beside them because BOTH account-level failure paths below need it —
    // the non-2xx response and the in-band error event — and the second is inside
    // the streaming loop, far from any request setup.
    const pool = this.options.accountPool

    while (true) {
      try {
        // Ask for a different account each round by excluding the ones this request already tried.
        const selection = await this.acquireCredential(fetchFn, signal, pool === undefined ? undefined : tried)
        credentials = selection.credentials
        accountId = selection.accountId
      } catch (error) {
        if (error instanceof MinimaxCodeUnauthorizedError) {
          throw new LlmError(error.message, 'INVALID_CREDENTIAL', { cause: error })
        }
        throw new LlmError(
          PROVIDER_NAME + ' credential could not be prepared: '
          + (error instanceof Error ? error.message : String(error)),
          'MISSING_CREDENTIAL',
          { cause: error },
        )
      }
      if (accountId !== undefined) tried.add(accountId)

      authOwner = computeMinimaxAuthOwner(credentials, accountId)

      // Uploads are repeated per account because file ids are account-scoped.
      const withUploads = await uploadOversizedMedia(
        requestOptions,
        images,
        videos,
        credentials,
        accountId,
        this.options.fetchFn ?? fetch,
        signal,
      )

      /**
       * Build the body and record the model id it carries as this round comparison basis.
       */
      const buildBodyForOwner = async (
        owner: string,
        seedMode: 'cached' | 'refresh' | 'disabled' = 'cached',
      ): Promise<{ body: string; seedKey?: string }> => {
        const seed = seedMode === 'disabled'
          ? { messages: stripSyntheticReasoningSeed(withUploads.messages), seeded: false }
          : await resolveMinimaxSignedReasoningSeed(
              withUploads.messages,
              {
                model: options.model,
                credentials,
                accountId,
                authOwner: owner,
                fetchFn,
                signal,
              },
              this.signedSeedCache,
              seedMode === 'refresh',
            )
        const built = buildMinimaxRequest(
          { ...withUploads, messages: [...seed.messages], maxTokens: effectiveMax },
          images,
          {
            cacheControl: true,
            videos,
            videoAccepted: minimaxCodeModelDef(options.model)?.inputModalities.includes('video') === true,
            authOwner: owner,
            route: PROVIDER_ID,
          },
        )
        const serialized = assertRequestBodyFits(built)
        wireModel = typeof built.model === 'string' ? built.model : undefined
        return { body: serialized, ...(seed.key === undefined ? {} : { seedKey: seed.key }) }
      }

      let builtBody = await buildBodyForOwner(authOwner)
      let body = builtBody.body
      let signedSeedKey = builtBody.seedKey

      // 401 recovery is separate from account rotation: per account, at most one forced refresh and replay,
      // never consuming a rotation attempt. The refused body is cached because a Response body can be read only once.
      const rawSessionId = (options as { sessionId?: unknown }).sessionId
      const rawAgentId = (options as { agentId?: unknown }).agentId
      const requestContext = {
        sessionId: typeof rawSessionId === 'string' && rawSessionId.trim() !== '' ? rawSessionId : undefined,
        agentId: typeof rawAgentId === 'string' && rawAgentId.trim() !== '' ? rawAgentId : undefined,
      }

      let refusedBody: string | undefined
      let signatureRetryUsed = false
      let signatureFallbackUsed = false
      let credentialAttempt = 0
      for (;;) {
        try {
          const cachePolicy = promptCachePolicyOf('minimax-code', this.options.promptCache)
          const groupKey = cachePolicy.coldStart === 'off'
            ? undefined
            : sharedPrefixGroupKey('minimax-code', requestOptions, credentials.region, accountId ?? 'legacy')
          response = await fetchWithPrefixCoordination(
            fetchWithContextBudgetRecovery(fetchFn),
            minimaxPrefixRequests,
            groupKey,
            cachePolicy.coldStart === 'warm' ? cachePolicy.ttlMs : undefined,
            messagesUrl(credentials.region),
            {
              method: 'POST',
              headers: modelRequestHeaders(credentials.accessToken, requestContext),
              body,
              signal,
            },
          )
          // Headers are transport activity: the streaming idle budget starts at
          // the hand-off, so a slow prefill is not spent from it.
          activity?.pulse()
        } catch (error) {
          if (signal.aborted) throw new LlmError('MiniMax Code request aborted', 'ABORTED', { cause: error })
          throw new LlmError(
            PROVIDER_NAME + ' request failed: ' + (error instanceof Error ? error.message : String(error)),
            'TRANSPORT',
            { cause: error },
          )
        }

        // This attempt's response is a different body from the previous attempt's,
        // so whatever the previous one said says nothing about this one.
        refusedBody = undefined

        if (response.ok) break

        // A cached exemplar can only be stale when the service explicitly names its signature.
        // Every other 400 keeps its original verdict; guessing would retry unrelated request errors.
        if (response.status === 400 && signedSeedKey !== undefined) {
          refusedBody = await response.text().catch(() => '')
          if (!isMinimaxThinkingSignatureError(refusedBody)) break
          if (!signatureRetryUsed) {
            signatureRetryUsed = true
            this.signedSeedCache.invalidate(signedSeedKey)
            builtBody = await buildBodyForOwner(authOwner, 'refresh')
          } else if (!signatureFallbackUsed) {
            // The compatibility layer must never block the real turn: a refreshed exemplar that is
            // still refused is removed, and the request continues without any reasoning example.
            signatureFallbackUsed = true
            builtBody = await buildBodyForOwner(authOwner, 'disabled')
          } else {
            break
          }
          body = builtBody.body
          signedSeedKey = builtBody.seedKey
          continue
        }

        if (credentialAttempt > 0 || (response.status !== 401 && response.status !== 403)) break

        // Drain the refused response, then renew the same account; keep the body for classification.
        refusedBody = await response.text().catch(() => '')

        // A 403 whose body names a spent window must skip renewal and fall through to cooldown and rotation.
        // Renewing would overwrite the desktop app auth.json for nothing and cannot refill the window.
        if (pool !== undefined && accountId !== undefined && isSpentWindow403(response.status, refusedBody)) break

        const refused = credentials.accessToken
        credentialAttempt += 1
        try {
          credentials = await this.renewCredential(accountId, fetchFn, signal, refused)
          authOwner = computeMinimaxAuthOwner(credentials, accountId)
          builtBody = await buildBodyForOwner(authOwner)
          body = builtBody.body
          signedSeedKey = builtBody.seedKey
        } catch (error) {
          // The refresh itself failed: that verdict is the one to report, because it
          // names why the credential can no longer be renewed.
          if (error instanceof MinimaxCodeUnauthorizedError) {
            throw new LlmError(error.message, 'INVALID_CREDENTIAL', { cause: error })
          }
          throw new LlmError(
            PROVIDER_NAME + ' credential could not be renewed after the service refused '
            + redactToken(refused) + ': ' + (error instanceof Error ? error.message : String(error)),
            'INVALID_CREDENTIAL',
            { cause: error },
          )
        }
      }

      // This account served the turn; stop rotating so the response and refusal name the same account.
      if (response.ok) break

      // Use the body already cached for classification, or read it for the first and only time.
      const detail = (refusedBody ?? await response.text().catch(() => '')).slice(0, 2_000)
      const failure = classifyMinimaxFailure(response.status, detail)
      const after = response.status === 429 ? retryAfterMs(response.headers) : undefined
      // Cool and rotate only account-scoped failures; a request error or 5xx must not empty the pool.
      if (pool !== undefined && accountId !== undefined) {
        // A spent window is account-scoped PROVIDER_ERROR; a refused credential is INVALID_CREDENTIAL.
        const spentWindow = failure.accountScoped && failure.code !== 'INVALID_CREDENTIAL'
        // The status is the OUTER test, so no 401 can reach this branch however its
        // body reads: on this route a 401 means the credential, full stop.
        if (response.status === 429 || (response.status === 403 && spentWindow)) {
          await pool.markCooldown(
            accountId,
            // A spent window is this account's own and stays spent, so it takes the
            // window's length; plain back-pressure is the Retry-After the service
            // itself stated, and the shared 15-minute default when it states none.
            failure.accountScoped ? quotaCooldownMs(detail) : after ?? POOL_COOLDOWN_MS,
            PROVIDER_NAME + (response.status === 429 ? ' 429' : ' 403'),
          ).catch(() => undefined)
          // Try the same request on another account; otherwise fall through with the last refusal.
          if (await pool.hasAnotherAvailableAccount(tried)) continue
        }
      }
      // Name a rejected credential only in redacted form, and only for INVALID_CREDENTIAL.
      const hint = failure.code === 'INVALID_CREDENTIAL'
        ? ' (credential ' + redactToken(credentials.accessToken) + ')'
        : ''
      throw new LlmError(failure.message + hint, failure.code, {
        status: response.status,
        ...(after === undefined ? {} : { providerRetryAfterMs: after }),
      })
    }

    if (response.body === null) {
      throw new LlmError(PROVIDER_NAME + ' returned an empty response body', 'PROVIDER_ERROR')
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = createStreamState({
      model: options.model,
      authOwner,
      route: PROVIDER_ID,
      provider: PROVIDER_ID,
      // The schemas the model was given, so a tool call whose arguments need
      // repairing can be repaired against the shape it was promised.
      tools: requestOptions.tools,
    })
    let buffer = ''
    /**
     * Set once any chunk reaches the caller; a retry must not duplicate anything already emitted.
     */
    let outputStarted = false
    /**
     * One served-model decision per stream, made when `message_start` carries the field.
     */
    let answeredVerified = false
    /**
     * The service silently substitutes a model for an unroutable id; the stream header is the only evidence.
     * Refusing before output prevents billing the wrong model. Missing ids on either side mean no verdict.
     */
    const verifyAnsweredModel = (): void => {
      if (answeredVerified) return
      const answered = state.answeredModel
      if (answered === undefined) return
      answeredVerified = true
      if (wireModel === undefined) return
      if (sameModelId(wireModel, answered)) return
      throw modelSubstitutedFailure(wireModel, answered)
    }

    try {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          // Bytes on the wire are the liveness signal: a heartbeat or status frame
          // that produces no displayable chunk still proves the connection is alive,
          // so the timer is reset at the transport layer, not at the parser.
          if (value !== undefined && value.byteLength > 0) activity?.pulse()
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            // Each complete frame, including a comment-only keep-alive, is liveness
            // evidence; parser output is not a reliable liveness signal.
            activity?.pulse()
            const chunks = processMinimaxStreamLine(line, state)
            // Run before yielding `message_start`, so refusal happens before any block reaches the caller.
            verifyAnsweredModel()
            for (const chunk of chunks) {
              outputStarted = true
              yield chunk
            }
            if (state.finished) return
          }
        }

        buffer += decoder.decode()
        if (buffer.trim() !== '') {
          for (const line of buffer.split('\n')) {
            const tailChunks = processMinimaxStreamLine(line, state)
            // The same check as the loop above, for the same reason: the tail holds a
            // frame the connection closed without a trailing newline, and that frame
            // is not assumed to be harmless just because it arrived last.
            verifyAnsweredModel()
            for (const chunk of tailChunks) {
              outputStarted = true
              yield chunk
            }
          }
        }
        if (state.finished) return

        // A connection that ends without a terminal event is a truncated stream, not
        // a completed answer.
        assertStreamComplete(state)
        for (const chunk of closeMinimaxStream(state)) {
          outputStarted = true
          yield chunk
        }
      } catch (error) {
        // Reclassify an in-band error only before output; after that the mapper verdict stands to avoid duplicate output.
        if (error instanceof LlmError && !outputStarted && error.code === 'PROVIDER_ERROR' && state.streamError !== undefined) {
          const reclassified = reclassifyInBandError(error, state.streamError, classifyMinimaxFailure)
          // Record the in-band error as account-scoped so cooling happens, without re-issuing the half-read request.
          if (pool !== undefined && accountId !== undefined) {
            const inBandBody = JSON.stringify({ error: state.streamError })
            const status = inBandAnthropicStatus(state.streamError)
            // A type this vocabulary does not name classifies to nothing, so there
            // is no verdict to weigh against the pool and nothing is cooled.
            if (status === 429) {
              const failure = classifyMinimaxFailure(status, inBandBody)
              await pool.markCooldown(
                accountId,
                // No Retry-After exists here: there is no 429 response left to read
                // one from, and a delay stated on the 200 belongs to a different
                // message. Same rule the HTTP branch reads, same fields.
                failure.accountScoped ? quotaCooldownMs(inBandBody) : POOL_COOLDOWN_MS,
                PROVIDER_NAME + ' in-stream 429',
              ).catch(() => undefined)
            }
          }
          throw reclassified
        }
        throw error
      }
    } finally {
      if (state.sawUsage) {
        const cachePolicy = promptCachePolicyOf('minimax-code', this.options.promptCache)
        const promptTokens = state.inputTokens + state.cacheReadTokens + state.cacheWriteTokens
        if (options.sessionId !== undefined && cachePolicy.ttlMs !== undefined) {
          promptCacheActivityStore('minimax-code').record(options.sessionId, promptTokens, requestStartedAt, cachePolicy.ttlMs)
        }
        if (options.sessionId !== undefined) recordCacheWarmupUsage({
          sessionId: options.sessionId, provider: 'minimax-code',
          inputTokens: state.inputTokens, cacheReadTokens: state.cacheReadTokens,
          outputTokens: state.outputTokens, totalTokens: promptTokens, at: requestStartedAt,
          ...(cachePolicy.ttlMs === undefined ? {} : { cacheTtlMs: cachePolicy.ttlMs }),
          blockAlignedContinuation: false,
        })
      }
      void reader.cancel().catch(() => undefined)
    }
  }
}

export { PROVIDER_ID, MinimaxCodeCredentialStore }
export { maxOutputTokensFor, clampOutputToContext }
