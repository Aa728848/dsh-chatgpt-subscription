import { readStreamLines } from '../../common/sse-reader.ts'
import { createHash, randomUUID } from 'node:crypto'
import { recordCacheWarmupUsage } from '../../runtime/cache-warmup/index.ts'
import { localizedProviderName } from '../../common/i18n/index.ts'
import {
  cooldownFromReset,
  SINGLE_REFRESH_ATTEMPT,
  type ProviderFailureClassification,
} from '../../common/failure-classification.ts'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'
import {
  LlmAdapter,
  ReasoningEffortId,
  errorChain,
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
  FALLBACK_MODELS,
  PROVIDER_ID,
  PROVIDER_NAME,
  STREAM_FIRST_OUTPUT_TIMEOUT_MS,
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  clampOutputToContext,
  codingBaseUrl,
  coerceThinkingEffort,
  effectiveContextWindow,
  maxOutputTokensFor,
  lowRequestImageBytes,
  maxRequestBodyBytesFor,
  maxRequestImageBytes,
  reasoningEffortsFor,
} from './types.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  resolveRegion,
  type KimiCodeCatalogModel,
  type KimiCodeCredentials,
  type KimiCodePreferenceStore,
} from './token-store.ts'
import { kimiCodeModelDef } from './model-catalog.ts'
import { CACHE_TTL_MS, markSessionActive } from './cache-hint.ts'
import {
  buildModelOptions,
  cachedQuotaFor,
  clearCachedCatalog,
  dynamicToolsForEntry,
  inputModalitiesForEntry,
  maxInputTokensForEntry,
  loadProviderModels,
  parseTimestamp,
  modelRequestHeaders,
  defaultReasoningEffortForEntry,
  reasoningEffortsForEntry,
  wireForCatalogEntry,
} from './client.ts'
import {
  applyCacheWriteTiers,
  assertRequestBodyFits,
  assertStreamComplete,
  buildRequest,
  classifyBootstrapUserMessage,
  closeStream,
  createStreamState,
  estimatedInputTokens,
  mapReasoningEffort,
  MAX_REQUEST_VIDEO_BYTES,
  offloadOldestRequestVideos,
  prefixFingerprints,
  promptCacheKey,
  processAnthropicStreamLine,
  processOpenAIStreamLine,
  getCacheStats,
  getLastDriftCause,
  getSessionDroppedImageKeys,
  getSessionImageBudgetStats,
  isSideChannelTitleRequest,
  isToolResultMessage,
  markPendingImageOffload,
  recordSessionImageBudget,
  recordThinkingCoercion,
  requestHasVideo,
  resolveRequestImages,
  resolveRequestVideos,
  type AttachmentImageReader,
  type AttachmentVideoReader,
  type BodyFitContext,
  type KimiCodeInBandStreamError,
  type KimiCodeStreamState,
  type RequestMediaOptions,
} from './mapper.ts'
import { isKimiToolArgumentGuardCode } from './tool-argument-guard.ts'
import { MAX_REQUEST_DIAGNOSTICS, sessionCacheState } from './session-cache-state.ts'
import type { KimiSpeedAffinity, SpeedRoute } from './speed-affinity.ts'
import { smoothKimiCodeStream, type KimiStreamSmoothingOptions } from './stream-smoother.ts'
import {
  createMediaFilesUploader,
  type KimiMediaFilesUploader,
} from './media-files.ts'
import {
  collectRemainingImageKeys,
  imagesToOffloadCount,
  offloadOldestRequestImages,
  offloadRequestImagesWithStickyBudget,
  replaceOldestRequestImages,
  requestHasSendableImage,
  requestInlineImageBytes,
  requestImagePayloadLengths,
  requestImageTargetOrOriginal,
  MAX_MESSAGE_BODY_BYTES,
  MAX_REQUEST_IMAGE_BYTES,
  MAX_VIDEO_MESSAGE_BODY_BYTES,
  type ResolvedRequestImages,
} from '../../common/request-images.ts';
// The declaring module, the same way {@link ResolvedRequestImages} comes from its
// own: mapper.ts re-exports both, but importing a type from where it is declared
// keeps the two media kinds symmetric and the dependency one hop shorter.
import type { ResolvedRequestVideos } from '../../common/video-request.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { orderReasoningEfforts } from '../../common/reasoning-efforts.ts'

/**
 * Rebuild attempts allowed while shrinking a request into its body ceiling.
 *
 * Each attempt drops at least one image, so the loop is bounded by the number of
 * images the request carries; this cap only exists so a future change that fails
 * to make progress fails fast instead of spinning.
 */
const MAX_BODY_FIT_ATTEMPTS = 64

/**
 * Drop the fewest oldest images that free at least `excessBytes`. REPORTS PROGRESS through the
 * returned count, because zero is a real outcome rather than the absence of one: when the images still
 * attached weigh less than the overflow, every one of them together cannot close the gap.
 */
function dropOldestImagesUntilFits(
  current: NormalizedGenerateOptions,
  resolved: ResolvedRequestImages,
  excessBytes: number,
  baseline: NormalizedGenerateOptions,
): { options: NormalizedGenerateOptions; dropped: number } {
  const lengths = requestImagePayloadLengths(baseline, resolved)
  const alreadyDropped = countOmitted(current, baseline, resolved)
  const remaining = lengths.slice(alreadyDropped)
  // How many more oldest occurrences free the excess, counting only what the
  // current request still carries.
  const additional = imagesToOffloadCount(remaining, excessBytes)
  if (additional === 0) return { options: current, dropped: 0 }
  // The same resolution as `lengths`: index N names the Nth occurrence that
  // actually carries bytes, which is the only reading that keeps the count and
  // the replacement addressing the same images.
  return { options: replaceOldestRequestImages(current, additional, resolved), dropped: additional }
}

/**
 * How many image occurrences `current` has already had replaced, versus `baseline`.
 *
 * Measured with the same resolution the drop loop measures with. Without it an
 * image that resolved to `unavailable` counts as payload-bearing here but not in
 * `lengths`, so `alreadyDropped` overshoots and `slice` quietly discards images
 * the request still has to give back.
 */
function countOmitted(
  current: NormalizedGenerateOptions,
  baseline: NormalizedGenerateOptions,
  resolved: ResolvedRequestImages,
): number {
  const before = requestImagePayloadLengths(baseline, resolved).length
  const after = requestImagePayloadLengths(current, resolved).length
  return Math.max(0, before - after)
}
import { normalizeGenerateOptions, type GenerateOptions as NormalizedGenerateOptions } from '../../common/llm-compat.ts'
import { wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import {
  isAuxiliaryRequest,
  PrefixRequestCoordinator,
  type PrefixRequestLease,
} from '../../common/prefix-request-coordinator.ts'
import {
  inBandAnthropicStatus,
  reclassifyInBandError,
  reclassifyInBandResponsesError,
} from '../../common/stream-error.ts'
import type { IdlePrefix, KimiIdleWarmup } from './idle-warmup.ts'
import { KimiCodeAccountPool, type KimiCodePoolAccount } from './account-pool.ts'
import type { AccountSelectionHint, PoolData } from '../../common/account-pool.ts'
import {
  orderAffinityCandidates,
  remainingQuotaShare,
  type AffinityCandidate,
} from './cache-affinity.ts'
import { ensureAccessToken, KimiCodeOAuthError, KimiCodeRetryableError, KimiCodeUnauthorizedError } from './oauth.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import type {
  KimiCodeRegion,
  KimiCodePrefixDiagnostic,
  KimiCodeRequestAttemptDiagnostic,
  KimiCodeRequestDiagnostic,
  KimiCodeWire,
} from '../../../shared/kimi-code-contracts.ts'

/**
 * Transient-failure retry policy for the `kimi-code` route.
 */
export const KIMI_CODE_RETRY_POLICY_CONFIG: {
  mode: 'normal'
  maxRetries: number
  retryableCodes: string[]
  backoff: { initialDelayMs: number; maxDelayMs: number; jitterRatio: number }
} = {
  mode: 'normal',
  maxRetries: 3,
  retryableCodes: ['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}

const RETRY_POLICY = resolveRetryPolicy(KIMI_CODE_RETRY_POLICY_CONFIG, 'dsh-chatgpt-subscription.kimi-code.retry')

/**
 * How many attempts a credential refresh gets while a MODEL REQUEST is in flight. One. The harness already retries this route's model requests (see {@link
 * KIMI_CODE_RETRY_POLICY_CONFIG}: `maxRetries: 3`), and it retries them on the verdicts a failed refresh produces — RATE_LIMIT, SERVER, TRANSPORT. A refresh that retries INSIDE the
 * request therefore multiplies the two budgets: the outer loop's four attempts each spent three refresh POSTs, so one upstream hiccup cost the service twelve requests where four were
 * intended. The refresh gets one attempt here and the harness keeps the retry budget, because that is where the budget belongs: the outer loop also backs off, reports the failure, and
 * can rotate to another account. Every other OAuth flow in this plugin keeps the provider's own default of three attempts, because nothing else retries them.
 */
const MODEL_REFRESH_MAX_ATTEMPTS = SINGLE_REFRESH_ATTEMPT

/** Configured effort when the model supports it, else the adapter's preference order. */
export function resolveDefaultReasoningEffort(
  efforts: readonly string[],
  configuredEffort?: string | null,
): ReasoningEffortId | undefined {
  if (configuredEffort && efforts.includes(configuredEffort)) {
    return ReasoningEffortId(configuredEffort)
  }
  return undefined
}

/**
 * What one failed response means for the retry policy. The service overloads a single status for
 * unrelated problems — a 401 covers both "your token is bad" and "your plan does not include k3", and
 * a 429 covers both ordinary back-pressure and a spent quota that must not be retried. The body text
 * is what separates them, so the classification reads it rather than trusting the status alone.
 */
/** What the account pool may do with one failed attempt. */
export type KimiPoolAction = 'retry-same-account' | 'cooldown-and-rotate' | 'mark-auth-failed' | 'none'

export interface KimiFailureClassification extends ProviderFailureClassification {
  /** Account-pool side effect, kept separate from the retry code. */
  poolAction: KimiPoolAction
  /** DSH error code; decides whether the route retries. */
  code: string
  /** Message shown to the user, with the provider's own text appended. */
  message: string
  /** True only when the failure is worth retrying. */
  retryable: boolean
  /**
   * 本次失败是不是上游引擎过载（正文命中 `UPSTREAM_OVERLOAD_PATTERNS`）。 单列成一个字段，是因为「过载」这条信息号池需要、而 code 本身已经不够用了：
   * 过载要可重试（harness 的退避重试正是为它准备的），所以它必须留在 retryable 集合里；但过载不是任何账号的错，所以它绝不能被当成账号级限流 写进冷却。code
   * 只有一个，说不了这两件事；`accountScoped` 也只回答「能不能 换号」，不回答「要不要冷却」——真正限流时答案是「能换号、也要冷却」，
   * 过载时是「不必换号、更不必冷却」。两条路都可重试却必须分开处理，所以这里 把归属显式带出来，而不是让调用方拿状态码去猜：同一个 429 状态码同时承载 这两种含义，而这正是本缺陷的成因。
   */
  upstreamOverload: boolean
  /**
   * True when the refusal belongs to THIS account alone, so another pooled account may still serve the
   * same request. Asking the same account again cannot help; taking it out of rotation until its window
   * resets lets the next account answer, and each account in the pool carries its own quota. False for
   * every verdict that belongs to the request or to the plan: an entitlement refusal, a malformed body,
   * ordinary overload.
   */
  accountScoped: boolean
}

/** Body text the service uses for a plan entitlement refusal (status 401). */
const ENTITLEMENT_PATTERNS = [
  /does not have access to/i,
  /supports only .* up to .* context/i,
  /model id does not exist/i,
  /recognized as other/i,
  /currently plan supports only/i,
]

/**
 * 正文里说明「上游引擎过载」的措辞，与上面两组按**归属**分界，而不是按严重程度。 `ENTITLEMENT_PATTERNS` 说的是套餐：换号、换时间都不会变，是请求/套餐的属性；
 * `QUOTA_EXHAUSTED_PATTERNS` 说的是这个账号自己的余额/额度：别人可能还好， 但这个账号在窗口重置前一定起不来；
 */
const UPSTREAM_OVERLOAD_PATTERNS = [
  /\bengine is (currently )?overloaded\b/i,
  /\bservers? (?:is|are) (?:currently )?overloaded\b/i,
  /\bservice is (?:currently )?overloaded\b/i,
  /\bupstream model provider is temporarily unavailable\b/i,
  /\bcurrently overloaded\b/i,
]

/** Body text the service uses for a 429 that must NOT be retried. */
const QUOTA_EXHAUSTED_PATTERNS = [
  /exceeded_current_quota_error/i,
  /exceeded your current (token )?quota/i,
  /check your account balance/i,
  /insufficient balance/i,
  /recharge your account/i,
  /please recharge/i,
  /account (is )?in arrears/i,
]

/** Body text the service uses for an account limit (status 403). */
const ACCOUNT_LIMIT_PATTERNS = [
  /reached your .*usage limit/i,
  /reached your concurrent request limit/i,
  /usage limit for this billing cycle/i,
]

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

/**
 * Cache scope for the single stored credential. The user id the sign-in reported is the only stable
 * identity that file has, and the constant covers a credential stored before any id was recorded — or
 * one whose sign-in never answered with one. It must stay constant for an account: a scope that
 * drifted would re-upload every clip on the next turn, while a scope shared between two accounts would
 * hand one account's file id to another.
 */
const LEGACY_ACCOUNT_SCOPE = 'legacy'

function legacyAccountScope(credentials: KimiCodeCredentials): string {
  const userId = credentials.userId?.trim()
  return userId === undefined || userId === '' ? LEGACY_ACCOUNT_SCOPE : userId
}

/** Whether one rejection is a cancellation rather than a failure to report. */
function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

/** Short, single-line excerpt of one error body, safe to show a user. */
export function summarizeFailureBody(raw: string): string {
  const text = raw.replace(/[\r\n\t]+/g, ' ').trim()
  if (text === '') return ''
  // The service nests its real message under `error`; unwrap it so the user
  // reads the sentence rather than a JSON envelope.
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>
      const error = record.error
      if (typeof error === 'string') return error.slice(0, 400)
      if (typeof error === 'object' && error !== null) {
        const nested = error as Record<string, unknown>
        const message = nested.message ?? nested.error_description ?? nested.type
        if (typeof message === 'string') return message.slice(0, 400)
      }
      if (typeof record.message === 'string') return record.message.slice(0, 400)
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return text.slice(0, 400)
}

/**
 * Whether one failure detail is the gateway refusing a body for its SIZE. It is recognized HERE rather
 * than in `common/context-overflow.ts` on purpose — that detector is shared by every route in this
 * plugin, so a Kimi-specific sentence added there would reclassify other lines' failures on wording
 * they never send.
 */
export function isKimiBodySizeRefusal(detail: string): boolean {
  return /\btotal message size\b[^;]{0,64}?\bexceed(?:s|ed)?\b[^;]{0,64}?\blimit\b/i.test(detail)
}

/**
 * The sentence the service answers with when a cited hosted file is GONE. Measured on this line: a
 * exactly this text. It is checked as a case-insensitive substring rather than as an exact body so a
 * JSON wrapper (`{"error":{"message":"The requested resource was not found"}}`) and a trailing hash
 * match too.
 */
const MISSING_RESOURCE_PATTERN = /\bthe requested resource was not found\b/i

/** Whether one 404 body is the service refusing a cited file rather than the model. */
export function isMissingResourceBody(bodyText: string): boolean {
  return MISSING_RESOURCE_PATTERN.test(bodyText)
}

/** One readable media occurrence this request intends to upload. */
export interface PlannedMediaReference {
  /**
   * How long one account stays out of rotation after it reports a spent limit. The reset instant is read from the body whenever the service states one — as a numeric field, or as an
   * instant carrying its own zone — and the length of the window the service names is used otherwise. The zone is required for that instant because an unqualified one is ambiguous, and
   * a cooldown computed from the wrong zone is either hours too long or already over; where the body is ambiguous the window length is the honest answer. Both ends of the range are
   * load-bearing. A reset instant barely in the future would otherwise read as no cooldown at all and put the account straight back into rotation to be refused again; and a reset
   * instant already in the past (a stale cache, a clock skew) falls back to the window length above rather than to no cooldown at all.
   */
  readonly attachmentId: string
  /** Which wire field cites it afterwards. */
  readonly kind: 'image' | 'video'
  /** Media type the upload states as its purpose-carrying type. */
  readonly mediaType: string
  /** Decoded bytes, ready to upload. */
  readonly data: Uint8Array
}

/**
 * Body length assumed for one reference while the request is measured.
 */
const PLANNED_MEDIA_REFERENCE = 'ms://' + '0'.repeat(64)

/**
 * Which occurrences of one request would be uploaded, if any. Nothing is uploaded here and no network
 * is touched: this only decides WHICH readable occurrences the reference path would cover, so the
 * body-fit guard can measure the body that will actually be sent instead of measuring an inline body
 * the reference path would never produce. An occurrence is eligible when all four hold, and each
 * exclusion is load bearing.
 */
export function planMediaReferences(input: {
  wire: KimiCodeWire
  imageAccepted: boolean
  videoAccepted: boolean
  images: ResolvedRequestImages
  videos: ResolvedRequestVideos
}): PlannedMediaReference[] {
  if (input.wire !== 'openai') return []
  const planned: PlannedMediaReference[] = []
  const collect = (
    resolved: ResolvedRequestImages | ResolvedRequestVideos,
    kind: 'image' | 'video',
  ): void => {
    for (const [attachmentId, occurrence] of resolved) {
      if (occurrence.kind !== 'inline') continue
      const data = Buffer.from(occurrence.data, 'base64')
      if (data.byteLength === 0) continue
      planned.push({ attachmentId, kind, mediaType: occurrence.mediaType, data })
    }
  }
  if (input.imageAccepted) collect(input.images, 'image')
  if (input.videoAccepted) collect(input.videos, 'video')
  return planned
}

/**
 * Attachment ids one built request STILL sends as media occurrences. Two stages can take an occurrence away, and both run before a reference could be cited: - the
 * image/video budget pass replaces the oldest occurrences with a text placeholder, and - the body-fit loop replaces more of them when the real serialized body is over
 * the ceiling. An occurrence either stage removed is not part of the request, so uploading it would pay for bytes nobody reads and mint a reference nothing cites. The
 * upload set is therefore read off the FINAL build rather than off what was merely readable when the request was planned. Tool results nest their own content, and a
 * `read_image` result carries its pixels there, so the traversal recurses exactly the way the budget does.
 */
export function mediaAttachmentIdsIn(options: NormalizedGenerateOptions): Set<string> {
  const ids = new Set<string>()
  const visit = (content: unknown): void => {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue
      const record = block as Record<string, unknown>
      if (record.type === 'tool-result') {
        visit(record.content)
        continue
      }
      if (record.type !== 'image' && record.type !== 'video') continue
      const attachment = typeof record.attachment === 'object' && record.attachment !== null
        ? record.attachment as Record<string, unknown>
        : undefined
      const id = attachment?.attachmentId
      if (typeof id === 'string' && id !== '') ids.add(id)
    }
  }
  for (const message of options.messages) visit(message.content)
  return ids
}

/**
 * The placeholder reference maps one planned set measures the body with.
 *
 * Returned separately for images and videos because the mapper keys them by
 * field, not by kind.
 */
export function plannedReferenceMaps(planned: readonly PlannedMediaReference[]): {
  imageReferences: Map<string, string>
  videoReferences: Map<string, string>
} {
  const imageReferences = new Map<string, string>()
  const videoReferences = new Map<string, string>()
  for (const item of planned) {
    const target = item.kind === 'image' ? imageReferences : videoReferences
    target.set(item.attachmentId, PLANNED_MEDIA_REFERENCE)
  }
  return { imageReferences, videoReferences }
}

/**
 * Classify one non-2xx response for the retry policy.
 */
export function classifyKimiFailure(status: number, bodyText: string): KimiFailureClassification {
  const detail = summarizeFailureBody(bodyText)
  if (isHttpContextOverflow(status, bodyText)) {
    return { code: CONTEXT_OVERFLOW_CODE, poolAction: 'none', retryable: false, accountScoped: false, upstreamOverload: false, message: `${PROVIDER_NAME} context window exceeded: ${detail}` }
  }

  if (status === 400 && isKimiBodySizeRefusal(detail)) {
    // The byte ceiling and the token window need the same recovery even though they quote different
    // numbers: DSH's answer to CONTEXT_WINDOW_EXCEEDED is to compact the conversation, which is exactly
    // what shrinks a body. Filed as PROVIDER_ERROR this read as a dead end, so a session that merely grew
    // too large ended its turn instead of compacting and retrying. The message says bytes, because a byte
    // refusal is what happened.
    return {
      code: CONTEXT_OVERFLOW_CODE,
      poolAction: 'none',
      retryable: false,
      accountScoped: false,
      upstreamOverload: false,
      message: `${PROVIDER_NAME} rejected the request body (400): it is larger than the number of bytes this endpoint accepts, which is a byte ceiling rather than the model's token window.${detail === '' ? '' : ` ${detail}.`} Compact the conversation or start a new session.`,
    }
  }

  if (status === 402) {
    // "We're unable to verify your membership benefits at this time." The docs
    // describe it as usually temporary and recommend waiting and retrying.
    return {
      code: 'SERVER',
      poolAction: 'retry-same-account',
      retryable: true,
      accountScoped: false,
      upstreamOverload: false,
      message: `${PROVIDER_NAME} could not verify the subscription tier (402). Retrying; if it persists, confirm the membership is active.${detail ? ` ${detail}` : ''}`,
    }
  }

  if (status === 401 || status === 403) {
    if (matchesAny(detail, ENTITLEMENT_PATTERNS)) {
      // The credential is fine; the plan is the problem. Re-authenticating
      // cannot help, and retrying cannot either.
      return {
        code: 'PROVIDER_ERROR',
        poolAction: 'none',
        retryable: false,
        // A plan refusal is the same plan on every account of the pool, and it
        // is fixed by an upgrade rather than by a different account.
        accountScoped: false,
        upstreamOverload: false,
        message: `${PROVIDER_NAME} refused this request for the current plan: ${detail || 'the requested model or context is not included'}. Switch to a model the plan includes, lower the context-window override, or upgrade the subscription.`,
      }
    }
    if (status === 403) {
      // Every 403 on this route is an account-level refusal, so the code is the same either way; the
      // matched-limit test only selects which sentence the user reads. The previous form branched to one
      // value and read as though the two cases were meant to differ. Every 403 here is an account-level
      // refusal, so the sentence shown is the only thing that varies; the code is the same either way.
      const limitReached = matchesAny(detail, ACCOUNT_LIMIT_PATTERNS)
      return {
        code: 'PROVIDER_ERROR',
        poolAction: 'cooldown-and-rotate',
        retryable: false,
        // A spent window is this account's own quota. The 403 carries neither a
        // dead credential nor a signal worth retrying against the same account,
        // which is exactly why rotation has to be told about it separately: the
        // pool's remaining accounts each carry a window of their own.
        accountScoped: true,
        upstreamOverload: false,
        message: `${PROVIDER_NAME} blocked the request on an account limit (403): ${detail || (limitReached ? 'the account limit was reached' : 'the account refused the request')}. The quota refreshes on its own schedule — check the Kimi Code card in Settings for the reset time.`,
      }
    }
    return {
      code: 'INVALID_CREDENTIAL',
      poolAction: 'mark-auth-failed',
      retryable: false,
      accountScoped: false,
      upstreamOverload: false,
      message: `${PROVIDER_NAME} rejected the stored credential (401). Sign in again from Settings > Kimi Code.${detail ? ` ${detail}` : ''}`,
    }
  }

  if (status === 429) {
    if (matchesAny(detail, QUOTA_EXHAUSTED_PATTERNS)) {
      // A spent quota is not back-pressure: the same request cannot succeed
      // until the account is topped up, so it must not be retried.
      return {
        code: 'PROVIDER_ERROR',
        poolAction: 'cooldown-and-rotate',
        retryable: false,
        // Balance, not back-pressure: this account's own, and it stays spent.
        accountScoped: true,
        upstreamOverload: false,
        message: `${PROVIDER_NAME} reports the account quota is exhausted: ${detail || 'no remaining quota'}. Top up or wait for the window to reset.`,
      }
    }
    // 正文点名上游引擎过载时，状态码仍是 429，但它描述的根本不是本账号：
    // 所有账号共用同一台引擎，本地任何动作都改变不了它。这条必须在上面那条
    // 额度判断之后、回到 RATE_LIMIT 之前，因为「余额见底」比「引擎繁忙」
    // 更具体——两句话同时出现时，账号自己的问题才是更需要被告知的那个。
    if (matchesAny(detail, UPSTREAM_OVERLOAD_PATTERNS)) {
      return {
        // 用 SERVER 而不是 RATE_LIMIT：两码都在 KIMI_CODE_RETRY_POLICY_CONFIG 的
        // retryableCodes 里，退避重试行为完全一致；但 SERVER 在全仓是「服务端故障」
        // 的规范码（5xx 分支、以及 GLM 把 OVERLOADED 映射到的都是它），RATE_LIMIT
        // 在 UI 与号池文案里的含义是「这个账号被限流了」，用过载去借它会让用户在
        // 界面上读到一个关于自己账号的错误结论。
        code: 'SERVER',
        poolAction: 'retry-same-account',
        // 过载是典型的瞬时故障，退避后重试正是为它准备的。
        retryable: true,
        // 换号也救不了：下一台引擎一样忙。所以轮转没有任何意义。
        accountScoped: false,
        upstreamOverload: true,
        message: `${PROVIDER_NAME} upstream engine is overloaded (429): ${detail || 'the engine is currently overloaded'}. This is a temporary upstream condition shared by every account, so no account is taken out of rotation; retrying with backoff.`,
      }
    }
    return {
      code: 'RATE_LIMIT',
      poolAction: 'retry-same-account',
      retryable: true,
      // Ordinary back-pressure says nothing about this account in particular.
      // retry the same account without cooling it or rotating the pool.
      accountScoped: false,
      upstreamOverload: false,
      message: `${PROVIDER_NAME} is rate limited (429): ${detail || 'too many requests'}. Retrying with backoff.`,
    }
  }

  if (status >= 500) {
    // The upstream model provider is temporarily unavailable. Neither the
    // request nor the credential is at fault, so it is retried under the
    // bounded policy above instead of failing the turn outright.
    return {
      code: 'SERVER',
      poolAction: 'retry-same-account',
      retryable: true,
      accountScoped: false,
      // A 5xx is the same upstream condition this line reports for an overloaded
      // 429, so the flag agrees with the code rather than contradicting it.
      upstreamOverload: matchesAny(detail, UPSTREAM_OVERLOAD_PATTERNS),
      message: `${PROVIDER_NAME} upstream server error (${status}): ${detail || 'the model provider is temporarily unavailable'}. Retrying with backoff.`,
    }
  }

  if (status === 400) {
    return {
      code: 'PROVIDER_ERROR',
      poolAction: 'none',
      retryable: false,
      accountScoped: false,
      upstreamOverload: false,
      message: `${PROVIDER_NAME} rejected the request (400): ${detail || 'the request was not accepted'}`,
    }
  }

  return {
    code: 'PROVIDER_ERROR',
    poolAction: 'none',
    retryable: false,
    accountScoped: false,
    upstreamOverload: false,
    message: `${PROVIDER_NAME} API error (${status}): ${detail || 'No response'}`,
  }
}

/** Numeric reset the service may ship as a field rather than in prose. */
const RESET_FIELD_PATTERN = /"?reset[A-Za-z_]*"?\s*[:=]\s*"?(\d{9,16})"?/i

/** ISO instant quoted in prose, trusted only when it names its own zone. */
const RESET_INSTANT_PATTERN = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/

/** The window a billing-cycle refusal names; nothing shorter describes it. */
const BILLING_CYCLE_PATTERN = /usage limit for this billing cycle/i

/**
 * How long one account stays out of rotation after it reports a spent limit. The reset instant is read
 * from the body whenever the service states one — as a numeric field, or as an instant carrying its
 * own zone — and the length of the window the service names is used otherwise. Both ends of the range
 * are load-bearing.
 */
export function accountLimitCooldownMs(bodyText: string, now: number = Date.now()): number {
  const field = bodyText.match(RESET_FIELD_PATTERN)
  const instant = bodyText.match(RESET_INSTANT_PATTERN)
  const resetsAt = field !== null
    ? parseTimestamp(Number(field[1]))
    : instant !== null
      ? Date.parse(instant[0].replace(' ', 'T'))
      : null
  return cooldownFromReset({
    resetAtMs: resetsAt,
    now,
    fallbackMs: BILLING_CYCLE_PATTERN.test(bodyText) ? BILLING_CYCLE_COOLDOWN_MS : ACCOUNT_LIMIT_COOLDOWN_MS,
    minimumMs: MIN_ACCOUNT_LIMIT_COOLDOWN_MS,
    maximumMs: MAX_ACCOUNT_LIMIT_COOLDOWN_MS,
  })
}

export interface KimiCodeAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  /**
   * Video reader seam.
   *
   * DSH's attachment service stores images only, so a deployment that produces
   * video references injects the reader here. Absent, video occurrences degrade
   * to an explicit text placeholder rather than silently vanishing.
   */
  videos?: AttachmentVideoReader
  /** Live catalog loader seam; defaults to the managed `/models` call. */
  loadCatalog?: () => Promise<KimiCodeCatalogModel[]>
  /**
   * Hosted-file uploader seam. Production builds one through {@link createMediaFilesUploader} with THIS
   * adapter's transport, so an upload and the chat request that cites it travel the same fetchFn — a
   * test or a deployment that swaps the transport must not be bypassed by a module-level singleton
   * holding its own. The cache is the point of the seam being shared across requests: one instance lives
   * for the adapter's lifetime, so the same clip is uploaded once per account rather than once per turn.
   */
  mediaFiles?: KimiMediaFilesUploader
  /**
   * Whether a request may state an account preference from the prefix cache.
   *
   * A live getter rather than a captured boolean: the switch is volatile in
   * settings, and a captured value would keep routing by an answer the user has
   * already changed. Absent means enabled — the behaviour the routing has when
   * nothing turns it off.
   */
  cacheAffinity?: () => boolean
  speedAffinity?: KimiSpeedAffinity
  /** Interactive sessions opt in; direct adapter users keep raw transport timing by default. */
  streamSmoothing?: KimiStreamSmoothingOptions | false
  idleWarmup?: KimiIdleWarmup
}

/** Minimum cooldown for a proven account-owned usage limit near its reset. */
const MIN_ACCOUNT_LIMIT_COOLDOWN_MS = 15 * 60_000

/**
 * The account a shared/transient failure should use on the harness's next attempt.
 *
 * DSH rebuilds GenerateOptions for a retry, but keeps the step's original abort
 * signal. Keying by that signal avoids a process-global session latch: concurrent
 * sessions cannot affect one another, and an abandoned retry chain disappears by GC.
 */
const sameAccountRetryBySignal = new WeakMap<AbortSignal, string>()

function rememberSameAccountRetry(signal: AbortSignal | undefined, accountId: string | undefined): void {
  if (signal !== undefined && accountId !== undefined && !signal.aborted) {
    sameAccountRetryBySignal.set(signal, accountId)
  }
}

function clearSameAccountRetry(signal: AbortSignal | undefined): void {
  if (signal !== undefined) sameAccountRetryBySignal.delete(signal)
}

interface KimiRequestBuild {
  body: string
  options: NormalizedGenerateOptions
  payload: Record<string, unknown>
}

/** Compare the actual wire projection, excluding newly appended summary instructions. */
function wirePrefix(
  payload: Record<string, unknown>,
  baseline?: KimiCodeRequestDiagnostic,
): KimiCodePrefixDiagnostic {
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 24)
  const items = Array.isArray(payload.messages) ? payload.messages : []
  const head = items[0]?.role === 'system' ? 1 : 0
  const previous = baseline?.prefix
  const messageCount = Math.min(items.length - head, previous?.messageCount ?? Infinity)
  const fields = {
    cacheKey: digest(payload.prompt_cache_key),
    system: digest(payload.system ?? (head ? items[0] : null)),
    tools: digest(payload.tools),
    messages: digest(items.slice(head, head + messageCount)),
  }
  const hash = digest([payload.model, fields])
  if (previous === undefined) return { ...fields, messageCount, hash }
  const difference = payload.model !== baseline?.model ? 'model'
    : (['cacheKey', 'system', 'tools', 'messages'] as const).find(key => previous[key] !== fields[key]) ?? 'stable'
  return { ...fields, hash, messageCount, difference }
}


/** Only these non-secret, bounded upstream identities may enter durable diagnostics. */
function upstreamRequestId(headers: Headers): string | undefined {
  for (const name of ['x-request-id', 'msh-request-id']) {
    const value = headers.get(name)?.trim() ?? ''
    if (/^[A-Za-z0-9._:-]{1,128}$/.test(value)) return value
  }
  return undefined
}

/**
 * Fallback cooldown for an account whose usage window is spent.
 *
 * The service states the reset time only sometimes, so the fallback is the
 * window's own length. The 15 minutes a 429 gets would put the account back
 * into rotation four times inside the very window that just refused it.
 */
const ACCOUNT_LIMIT_COOLDOWN_MS = 5 * 60 * 60_000

/**
 * A billing cycle is not a window: a 5-hour cooldown would spend a request every
 * five hours to learn an answer that changes at most once a month.
 */
const BILLING_CYCLE_COOLDOWN_MS = 30 * 24 * 60 * 60_000

/** Ceiling, so a malformed reset time cannot park an account for years. */
const MAX_ACCOUNT_LIMIT_COOLDOWN_MS = BILLING_CYCLE_COOLDOWN_MS

/**
 * Longest edge of the request version this route asks the attachment store for. Kimi's own CLI
 * downscales an oversized image to a 2000 px long edge by default, so a screenshot its client would
 * send at 2000 px must not be handed to this route at the shared 1024 px ceiling: that kept a
 * screenshot the model could read at 2000 px legible-sized only by dropping and re-reading it.
 */
export const KIMI_CODE_REQUEST_IMAGE_MAX_EDGE = 2000

/**
 * Return `in-history` only when the model accepts message-level declarations, the wire is OpenAI,
 * and no operator opted out; otherwise the route resends the complete tool list. `in-history` can
 * express removals without shrinking the top-level list and discarding the prefix cache.
*/
export function toolUpdateMode(
  modelId: string,
  catalog: readonly KimiCodeCatalogModel[],
): 'in-history' | undefined {
  if (!dynamicToolsForEntry(modelId, catalog)) return undefined
  if (wireForCatalogEntry(modelId, catalog) !== 'openai') return undefined
  const raw = (process.env.DSH_KIMI_CODE_TOOL_UPDATE ?? '').trim().toLowerCase()
  if (raw !== '' && ['0', 'false', 'no', 'off', 'none'].includes(raw)) return undefined
  return 'in-history'
}


/** How long a cold-start follower waits for the leader warming the same prefix. */
export const COLD_START_WARMUP_WAIT_MS = 2_500

const prefixRequests = new PrefixRequestCoordinator({ waitMs: COLD_START_WARMUP_WAIT_MS })

/** Forget every remembered prefix and release every waiting follower. */
export function resetColdStartSingleflightForTests(): void {
  prefixRequests.reset()
}

/** The prefix identity shared by requests on one region/model. */
export function prefixGroupKey(region: string, options: NormalizedGenerateOptions): string | undefined {
  const { systemPromptHash, toolsHash, staticPrefixHash } = prefixFingerprints(options)
  if (systemPromptHash === null) return undefined
  return `${region}:${options.model}:${systemPromptHash}:${toolsHash ?? 'none'}${staticPrefixHash ? ':' + staticPrefixHash : ''}`
}

const GROUP_ACCOUNT_SEPARATOR = '|'

/** The cache group on one account; cross-account warmth is never inferred. */
export function coldStartGroupKey(
  region: string,
  options: NormalizedGenerateOptions,
  accountScope: string,
): string | undefined {
  const prefix = prefixGroupKey(region, options)
  return prefix === undefined ? undefined : `${prefix}${GROUP_ACCOUNT_SEPARATOR}${accountScope}`
}

/** Whether this account's prefix is still warm under the measured Kimi TTL. */
export function isWarmPrefixGroup(
  region: string,
  options: NormalizedGenerateOptions,
  accountScope: string,
  now: number = Date.now(),
): boolean {
  const groupKey = coldStartGroupKey(region, options, accountScope)
  return groupKey !== undefined && prefixRequests.isWarm(groupKey, CACHE_TTL_MS, now)
}

/** Register a main request until response headers arrive. */
function registerInFlightMainSessionHeader(sessionId: string): () => void {
  const lease = prefixRequests.registerMainSession(sessionId)
  return () => lease.release()
}

/** Whether a first-turn request carries a mandate or a large dynamic payload. */
function isSubagentBurstCandidate(options: NormalizedGenerateOptions): boolean {
  let dynamicChars = 0
  for (const message of options.messages) {
    if (message.role !== 'user') continue
    const tier = classifyBootstrapUserMessage(message)
    if (tier === 1 || tier === 2 || tier === 3) continue
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text') {
        const text = typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''
        if (text.includes('dsh-mandate-v2')) return true
        dynamicChars += text.length
      }
    }
  }
  return dynamicChars >= 1_200
}

/** Serialize concurrent subagent first turns on one account/model. */
async function acquireSubagentBurstPacing(
  pacingKey: string,
  signal: AbortSignal,
): Promise<() => void> {
  const lease = await prefixRequests.acquireBurst(pacingKey, signal)
  return () => lease.release()
}

/** Join the shared cold-start coordinator with Kimi's measured warm TTL. */
async function acquireColdStartWarmup(
  groupKey: string,
  signal: AbortSignal,
): Promise<PrefixRequestLease> {
  return prefixRequests.acquire(groupKey, signal, CACHE_TTL_MS)
}

/** Sessions already told that their prefix broke, so the log stays readable. */
const driftWarned = new Set<string>()

/**
 * Say once per session when the prefix cache was rebuilt by a change we made.
 *
 * The cost of a rebuild is invisible in the transcript — it shows up as a
 * slower turn and a larger bill — so the one place it can be seen is here.
 * Deliberately not a per-request notice: a repeated warning is a warning people
 * stop reading.
 */
function reportDriftCause(sessionId: string, cause: string | undefined): void {
  if (cause !== 'tools' && cause !== 'system-prompt') return
  const key = sessionId + ':' + cause
  if (driftWarned.has(key)) return
  driftWarned.add(key)
  if (driftWarned.size > 256) driftWarned.clear()
  console.warn(
    '[kimi-code] prompt cache rebuilt for session ' + sessionId
    + ': the ' + cause + ' changed mid-conversation, so the whole prompt was reprocessed once.',
  )
}

function noteSessionCacheState(
  sessionId: string | undefined,
  state: KimiCodeStreamState,
  successful: boolean,
  requestDiagnostic?: KimiCodeRequestDiagnostic,
): void {
  if (sessionId === undefined || sessionId.trim() === '') return
  const stats = getCacheStats(sessionId)
  if (stats.requests === 0 && requestDiagnostic === undefined) return
  const lastDrift = getLastDriftCause(sessionId)
  reportDriftCause(sessionId, lastDrift)
  const now = Date.now()
  // The image budget state travels with the record: the omissions are sticky,
  // so a restart that forgot them would send a picture again and rebuild the
  // cached prefix on the very next turn. The durable record is read as well,
  // because it is the only source for a session this process has not served.
  const imageBudget = getSessionImageBudgetStats(sessionId)
  const priorRecord = sessionCacheState.read(sessionId)
  const previousRequestPromptTokens = priorRecord?.totalTokens
  const budgetDropped = imageBudget !== undefined && imageBudget.droppedKeys.length > 0
    ? imageBudget.droppedKeys
    : priorRecord?.budgetDropped
  // A turn that carried no image leaves no image budget state behind: the
  // record of a text-only conversation stays byte-identical to what it always
  // was, and the value a later turn writes is the one that says something.
  const liveBytes = imageBudget?.requestImageBytes ?? 0
  const liveDropped = imageBudget?.droppedImages ?? 0
  const lastRequestImageBytes = liveBytes > 0 ? liveBytes : priorRecord?.lastRequestImageBytes
  const lastDroppedImages = liveDropped > 0 ? liveDropped : priorRecord?.lastDroppedImages
  // The opening inheritance is measured exactly once, on the turn whose request
  // was the conversation's first: it answers "did this conversation start warm",
  // and a later turn copying its own numbers over it would erase the only answer.
  const recentRequests = requestDiagnostic === undefined
    ? priorRecord?.recentRequests
    : [...priorRecord?.recentRequests ?? [], requestDiagnostic].slice(-MAX_REQUEST_DIAGNOSTICS)
  const accountObservation = successful && state.accountId !== undefined
    ? { lastAccountId: state.accountId, lastAccountAt: now }
    : {
        ...(priorRecord?.lastAccountId === undefined ? {} : { lastAccountId: priorRecord.lastAccountId }),
        ...(priorRecord?.lastAccountAt === undefined ? {} : { lastAccountAt: priorRecord.lastAccountAt }),
      }
  const firstRequest = stats.requests === 1
    ? {
        firstRequestCachedTokens: state.cacheReadTokens,
        firstRequestPromptTokens: state.cacheReadTokens + state.inputTokens + state.cacheWriteTokens,
      }
    : {
        ...(priorRecord?.firstRequestCachedTokens === undefined
          ? {}
          : { firstRequestCachedTokens: priorRecord.firstRequestCachedTokens }),
        ...(priorRecord?.firstRequestPromptTokens === undefined
          ? {}
          : { firstRequestPromptTokens: priorRecord.firstRequestPromptTokens }),
      }
  // Sticky across turns and restarts: once any request of this conversation
  // stated a write, the totals it left behind stay measurements, so a later
  // silent turn must not erase that. Written as an optional field so a record
  // that never saw a reported write keeps the shape it has always had.
  const cacheWriteReported = stats.cacheWriteReported || priorRecord?.cacheWriteReported === true
  sessionCacheState.write(sessionId, {
    lastActiveAt: now,
    totalTokens: state.cacheReadTokens + state.inputTokens + state.cacheWriteTokens,
    requests: stats.requests,
    cachedTokens: stats.cachedTokens,
    freshTokens: stats.freshTokens,
    outputTokens: stats.outputTokens,
    cacheWriteTokens: stats.cacheWriteTokens,
    cacheWrite5mTokens: stats.cacheWrite5mTokens,
    cacheWrite1hTokens: stats.cacheWrite1hTokens,
    ...(cacheWriteReported ? { cacheWriteReported: true } : {}),
    lastRequestCachedTokens: state.cacheReadTokens,
    lastRequestFreshTokens: state.inputTokens,
    ...accountObservation,
    ...(recentRequests === undefined ? {} : { recentRequests }),
    ...(priorRecord?.auxiliaryRequests === undefined ? {} : { auxiliaryRequests: priorRecord.auxiliaryRequests }),
    ...(previousRequestPromptTokens === undefined ? {} : { previousRequestPromptTokens }),
    ...(lastDrift === undefined ? {} : { lastDrift }),
    ...(budgetDropped === undefined ? {} : { budgetDropped }),
    ...(lastRequestImageBytes === undefined ? {} : { lastRequestImageBytes }),
    ...(lastDroppedImages === undefined ? {} : { lastDroppedImages }),
    ...firstRequest,
    updatedAt: now,
  })
  // Observation only: hand the cache-warmup registry the same numbers this
  // record just took. No request is written, no state owned here changes, and
  // the drift cause passes through unclassified rather than being re-derived.
  const warmupState = recordCacheWarmupUsage({
    sessionId,
    provider: PROVIDER_ID,
    ...(requestDiagnostic?.model ? { model: requestDiagnostic.model } : {}),
    inputTokens: state.inputTokens,
    cacheReadTokens: state.cacheReadTokens,
    outputTokens: state.outputTokens,
    totalTokens: state.cacheReadTokens + state.inputTokens + state.cacheWriteTokens,
    at: now,
    ...(lastDrift === undefined ? {} : { driftCause: lastDrift }),
  })
  sessionCacheState.noteWarmupStreak(sessionId, warmupState.consecutiveHits)
}

export class KimiCodeAdapter extends LlmAdapter {
  /**
   * Rotation pool, or null for the single stored credential.
   *
   * Only the plugin entry installs one, because it owns the pool's storage; an
   * adapter built without one must keep working off the one credential file and
   * must not create pool state of its own.
   */
  private readonly accountPool: KimiCodeAccountPool | null

  /**
   * An unnamed compaction would otherwise take the settings default and differ
   * from the session's level, turning a fully cached ~900K-token prompt cold; the
   * service refuses that as an overloaded engine (429) instead of summarizing it.
   */
  private readonly effortMemory = new SessionEffortMemory()

  constructor(
    private readonly store = new FileCredentialStore(),
    private readonly modelSettings = new FileModelSettingsStore(),
    private readonly preferences?: KimiCodePreferenceStore,
    private readonly options: KimiCodeAdapterOptions = {},
    accountPool?: KimiCodeAccountPool,
  ) {
    super()
    this.accountPool = accountPool ?? null
  }

  /**
   * The uploader this adapter cites files through, built on first use. Built lazily for two reasons: a turn with no media pays nothing, and a test that
   * stubs the global transport before the first request still reaches the default uploader, because the transport is read at construction rather than at
   * module load. Deliberately NOT {@link kimiMediaFiles}, the module-level singleton: that one captured the global `fetch` when this module was
   * imported, so an adapter given its own transport would upload through a different one than it chats through — the one thing this route must not do,
   * since the reference it gets back is only meaningful to the endpoint the chat request goes to.
   */
  private mediaUploader: KimiMediaFilesUploader | undefined

  /** The shared uploader, created on first use with THIS adapter's transport. */
  private mediaFiles(): KimiMediaFilesUploader {
    if (this.mediaUploader === undefined) {
      this.mediaUploader = this.options.mediaFiles
        ?? createMediaFilesUploader(this.options.fetchFn === undefined ? {} : { fetchFn: this.options.fetchFn })
    }
    return this.mediaUploader
  }

  /**
   * Upload every planned occurrence under ONE account and collect its references. A failure is contained
   * per occurrence. What is never contained is a cancellation: `signal` aborted, or an AbortError out of
   * the transport, is a turn the caller deliberately cancels, and continuing to send the chat request
   * would answer it anyway. The chat request's own classification owns that decision.
   */
  private async uploadPlannedReferences(input: {
    planned: readonly PlannedMediaReference[]
    accessToken: string
    baseUrl: string
    accountScope: string
    signal: AbortSignal
  }): Promise<{
    imageReferences: Map<string, string>
    videoReferences: Map<string, string>
    cited: PlannedMediaReference[]
  }> {
    const uploader = this.mediaFiles()
    const imageReferences = new Map<string, string>()
    const videoReferences = new Map<string, string>()
    const cited: PlannedMediaReference[] = []
    await Promise.all(input.planned.map(async (item) => {
      try {
        const reference = await uploader.upload({
          accessToken: input.accessToken,
          baseUrl: input.baseUrl,
          accountScope: input.accountScope,
          data: item.data,
          mediaType: item.mediaType,
          signal: input.signal,
        })
        const target = item.kind === 'image' ? imageReferences : videoReferences
        target.set(item.attachmentId, reference)
        cited.push(item)
      } catch (error) {
        if (input.signal.aborted || isAbortError(error)) {
          throw new LlmError('Kimi Code media upload aborted', 'ABORTED', { cause: error })
        }
        // Any other failure leaves this media inline; the mapper sends it the
        // way it always did and the turn proceeds.
      }
    }))
    return { imageReferences, videoReferences, cited }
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
    // `edge` is the reuse seam: the shared helper already takes the ceiling, so
    // this route passes its own instead of moving the shared constant every
    // other provider is calibrated against.
    return requestImageTargetOrOriginal(image, KIMI_CODE_REQUEST_IMAGE_MAX_EDGE)
  }

  private settings() {
    return this.preferences ? Promise.resolve(this.preferences.status()) : this.modelSettings.read()
  }

  /** Whether this deployment routes by warm prefix cache; on unless switched off. */
  private cacheAffinityEnabled(): boolean {
    try {
      return this.options.cacheAffinity?.() !== false
    } catch {
      return true
    }
  }

  /**
   * Which accounts this request would rather be served by, when the prefix cache can say something useful about it. The service keeps one prefix cache per account, so rotation — which knows
   * cooldowns, tokens and last use, never prompt content — can spend a request on an account that has never seen this prompt while another one has it hot. Both facts needed to do better are already
   * in this process: the cold-start gate records which (prefix, account) pairs are warm, and the quota cache says how much each account has left. Returns undefined — no preference at all — wherever
   * a preference would be a guess: the switch is off, there is only one account, a region cannot be resolved, or no account has this prefix warm. The caller supplies scopes from the same pool
   * snapshot it selected from; a failed pool read is handled before this method. The pool then applies its rotation strategy exactly as it would have without this method. Static bootstrap and
   * the durable session hint still decide the prefix identity.
   */
  private async cacheAffinityHint(
    scopes: ReadonlyArray<{ id: string; region: KimiCodeRegion | null }>,
    options: NormalizedGenerateOptions,
  ): Promise<AccountSelectionHint | undefined> {
    if (!this.cacheAffinityEnabled()) return undefined
    // One account has nothing to prefer, and the check would resolve a region
    // only to compare a set against itself.
    if (scopes.length < 2) return undefined
    // Accounts issued in different regions are answered by different services,
    // each with its own cache, so the fallback is resolved at most once and only
    // when some account did not state a region of its own.
    let fallbackRegion: KimiCodeRegion | null = null
    if (scopes.some((scope) => scope.region === null)) {
      try {
        fallbackRegion = await resolveRegion()
      } catch {
        fallbackRegion = null
      }
    }
    const candidates: AffinityCandidate[] = []
    for (const scope of scopes) {
      const region = scope.region ?? fallbackRegion
      if (region === null) continue
      if (!isWarmPrefixGroup(region, options, scope.id)) continue
      candidates.push({ id: scope.id, warm: true })
    }
    // Quota is read only for candidates that are actually warm: a cold account
    // cannot be preferred whatever its window says.
    const remainingShareById: Record<string, number | null> = {}
    for (const candidate of candidates) {
      remainingShareById[candidate.id] = remainingQuotaShare(cachedQuotaFor(candidate.id))
    }
    const warmAccountIds = orderAffinityCandidates({ candidates, remainingShareById })
    // A successful request on THIS conversation is stronger evidence than a
    // shared static head warmed by another conversation: only that account has
    // observed the dynamic history. The pool still applies pin/eligibility rules.
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
    const durable = sessionId === '' ? undefined : sessionCacheState.read(sessionId)
    const previousAccountId = durable?.lastAccountId
    const previousAge = durable?.lastAccountAt === undefined ? Infinity : Date.now() - durable.lastAccountAt
    const previousIsWarm = previousAccountId !== undefined
      && scopes.some((scope) => scope.id === previousAccountId)
      && previousAge >= 0 && previousAge < CACHE_TTL_MS
    const preferAccountIds = [...new Set([
      ...(previousIsWarm ? [previousAccountId] : []),
      ...warmAccountIds,
    ])]
    return preferAccountIds.length === 0 ? undefined : { preferAccountIds }
  }

  /**
   * Catalog for the picker: the live managed listing when reachable, the
   * shipped fallback otherwise, narrowed by the user's enabled selection.
   */
  private async catalog(): Promise<KimiCodeCatalogModel[]> {
    const pool = this.accountPool
    const load = this.options.loadCatalog
      ?? (() => loadProviderModels({
        fetchFn: this.options.fetchFn,
        store: this.store,
        // With a pool the single-credential file is only a mirror of one pooled
        // account, and a refresh rotates the refresh token. Reading the mirror
        // here would spend the token the pool is about to present, so the pool
        // is asked instead.
        ...(pool === null
          ? {}
          : { credentialProvider: (_region: KimiCodeRegion) => pool.getFreshCredential(undefined, this.options.fetchFn ?? fetch).then((c) => c.accessToken) }),
      }))
    const live = await load().catch(() => [])
    if (live.length > 0) return live
    return FALLBACK_MODELS.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      inputModalities: [...(kimiCodeModelDef(model.id)?.inputModalities ?? ['text'])],
      supportsVideo: kimiCodeModelDef(model.id)?.inputModalities.includes('video') ?? false,
      supportsDynamicTools: kimiCodeModelDef(model.id)?.supportsDynamicTools === true,
    }))
  }

  /**
   * The single window this line reports AND budgets against. The resolution lives here, in the one place both readers go through, rather than at each call site: `resolveModel` publishes this number to DSH
   * (which computes its compaction threshold from it) and `requestStream` sizes the completion budget with it, so two independent resolutions would let the promise and the budget drift apart. By default the
   * window is published exactly as declared, and a user override is an ordinary declared window: an explicit 1M is the model's advertised capacity as this user chose it, and silently shrinking it would take
   * away the context they asked for. A session that outgrows the byte ceiling is recovered at the wall (CONTEXT_OVERFLOW_CODE), not pre-emptively summarized. A deployment that would rather compact BEFORE
   * the wall sets DSH_KIMI_CODE_BYTES_PER_TOKEN, and then the override is bounded like every other window — see {@link effectiveContextWindow}.
   */
  private contextWindowFor(
    modelId: string,
    entry: KimiCodeCatalogModel | undefined,
    overrides: Record<string, number>,
  ): number {
    const override = overrides[modelId]
    const declared = typeof override === 'number' && Number.isFinite(override) && override > 0
      ? override
      : entry?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
    return effectiveContextWindow(declared)
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || PROVIDER_ID
    const settings = await this.settings()
    if (settings.enabled === false) return []
    const catalog = await this.catalog()
    const enabled = new Set(settings.enabledModelIds)
    const available = catalog.filter((model) => enabled.has(model.id))

    return available.map((model) => ({
      provider: prov,
      id: model.id,
      name: model.name ?? model.id,
      // Video rides through the real modality channel, so DSH's own capability
      // gates (image admission, read_image, subagent delegation) see exactly
      // what this model accepts instead of a hardcoded guess.
      inputModalities: inputModalitiesForEntry(model.id, catalog),
    }))
  }

  async resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError('Kimi Code model resolution aborted', 'ABORTED')
    const settings = await this.settings()
    const catalog = await this.catalog()
    const entry = catalog.find((model) => model.id === modelId)
    const efforts = orderReasoningEfforts(reasoningEffortsForEntry(modelId, catalog), ['none', 'low', 'high', 'max'])
    // Resolved through the shared helper rather than reading the entry directly,
    // so a declared default that the three-state thinking rule removed cannot

    const entryDefault = defaultReasoningEffortForEntry(modelId, catalog)
    const defaultEffortId = resolveDefaultReasoningEffort(efforts, settings.defaultReasoningEffort)
      ?? (entryDefault === undefined ? undefined : resolveDefaultReasoningEffort(efforts, entryDefault))

    return {
      provider,
      id: modelId,
      name: entry?.name ?? modelId,
      inputModalities: inputModalitiesForEntry(modelId, catalog),
      // Mid-conversation tool changes travel as message-level declarations instead of a rewritten top-level
      // list. The service matches prefixes, so rewriting `tools` reprocesses the whole conversation.
      // replaying the change at its history position reprocesses nothing before it.
      ...(toolUpdateMode(modelId, catalog) === undefined
        ? {}
        : { toolUpdate: toolUpdateMode(modelId, catalog) }),
      context: { contextWindow: this.contextWindowFor(modelId, entry, settings.contextWindowOverrides) },
      // Deliberately omit defaultMaxTokens: DSH materializes it into requests
      // and reserves it in compaction. Our window-sized cap is dynamic, not a
      // fixed reservation. requestStream computes it after measuring the prompt.
      // explicit caller caps still win there (including compaction summaries).
      ...(efforts.length === 0
        ? {}
        : {
            reasoning: {
              efforts: efforts.map((effort) => ({ id: ReasoningEffortId(effort), name: effort })),
              ...(defaultEffortId === undefined ? {} : { defaultEffort: defaultEffortId }),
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

  async sendIdleWarmup(prefix: IdlePrefix, signal: AbortSignal, valid: () => boolean):
    Promise<'warmed' | 'account' | 'failed'> {
    const settings = await this.settings()
    if (settings.enabled === false || !settings.enabledModelIds.includes(prefix.model)) return 'failed'
    const credentials = await this.accountPool?.idleCredential(prefix.accountId)
    if (!credentials || !credentials.accessToken) return 'account'
    const base = credentials.baseUrl ?? codingBaseUrl(credentials.region ?? await resolveRegion())
    if (prefix.endpoint !== `${base.replace(/\/+$/, '')}/v1/chat/completions`) return 'account'
    const headers = await modelRequestHeaders(credentials.accessToken, 'openai')
    if (!valid() || signal.aborted) return 'failed'
    if (prefix.sharedSpeedKey && !this.options.speedAffinity?.isEnabled()) return 'failed'
    const response = await (this.options.fetchFn ?? fetch)(prefix.endpoint, {
      method: 'POST', headers, body: prefix.body, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      return 'failed'
    }
    const state = createStreamState('openai', undefined, true)
    for await (const line of readStreamLines(response.body, { cancelOnEarlyReturn: true })) {
      processLine(line, state, 'openai')
      if (state.finished) break
    }
    return state.sawUsage && state.cacheReadTokens > 0 ? 'warmed' : 'failed'
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const settings = await this.settings()
    const normalized = normalizeGenerateOptions(options)
    const titleSideChannel = isSideChannelTitleRequest(normalized)
    // A title request on a harness that states no purpose is recognised by shape.
    const followed = this.effortMemory.follow(options, titleSideChannel)
    const effort = followed.reasoningEffort ?? settings.defaultReasoningEffort ?? undefined
    const effectiveOptions: GenerateOptions = effort === undefined
      ? followed
      : { ...followed, reasoningEffort: ReasoningEffortId(String(effort)) }

    const upstream = wrapStreamWithWatchdog(
      (watchdogSignal, activity) => this.requestStream(effectiveOptions, watchdogSignal, activity),
      options.signal,
      STREAM_IDLE_TIMEOUT_MS,
      STREAM_IDLE_TIMEOUT_CODE,
      PROVIDER_NAME,
      STREAM_FIRST_OUTPUT_TIMEOUT_MS,
    )
    const smoothing = titleSideChannel || isAuxiliaryRequest(normalized) ? undefined : this.options.streamSmoothing
    if (smoothing === undefined || smoothing === false) {
      yield* upstream
      return
    }
    try {
      yield* smoothKimiCodeStream(upstream, { ...smoothing, signal: options.signal })
    } catch (error) {
      if (options.signal?.aborted) throw streamFailure(error, options.signal)
      throw error
    }
  }

  private async *requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch
    const normalized = normalizeGenerateOptions(options)
    // Two auxiliary request kinds share this route but not its cache policy. A
    // title request is a different conversation (empty history, own system prompt,
    // no tools) and has no prefix worth keeping. A prefixed auxiliary request
    // carries this conversation's system prompt and history, so it needs the warm
    // account. Treating both as one boolean once routed a report away from cache.
    const titleSideChannel = isSideChannelTitleRequest(normalized)
    // Everything that files state under the session keeps using this combined
    // flag: neither kind is the session's own turn, and neither may move its
    // hit-rate counters, activity clock, or image budget.
    const sideChannel = titleSideChannel || isAuxiliaryRequest(normalized)
    const sessionKey = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
    const idle = sideChannel ? undefined : this.options.idleWarmup?.begin(sessionKey)
    let idlePrefix: IdlePrefix | undefined
    const retrySignal = options.signal
    const sameAccountRetryId = sideChannel || retrySignal === undefined
      ? undefined
      : sameAccountRetryBySignal.get(retrySignal)
    const previous = sessionKey === '' ? undefined : sessionCacheState.read(sessionKey)
    const previousAccountId = previous?.lastAccountId
    const baseline = sideChannel ? previous?.recentRequests?.findLast(entry => entry.outcome === 'success') : undefined
    const requestDiagnostic: KimiCodeRequestDiagnostic = {
      id: randomUUID(),
      startedAt: Date.now(),
      endedAt: Date.now(),
      model: options.model,
      wire: 'openai',
      ...(previousAccountId === undefined ? {} : { previousAccountId }),
      accountChanged: false,
      outcome: 'error',
      attempts: [],
    }
    let diagnosticState: KimiCodeStreamState | undefined
    let speedRoute: SpeedRoute | undefined
    let firstDeltaAt: number | undefined
    let usageAt: number | undefined
    let requestError: unknown
    const mainHeaderRelease = !sideChannel && sessionKey !== ''
      ? registerInFlightMainSessionHeader(sessionKey)
      : () => undefined

    try {
      const catalog = await this.catalog().catch(() => [])
      const wire: KimiCodeWire = wireForCatalogEntry(options.model, catalog)
      requestDiagnostic.wire = wire

      const entry = catalog.find((model) => model.id === options.model)

      // DSH delivers pasted images as durable references because this route declares image input; both wires
      // need bytes, so resolve them once up front and reuse the result for the single request below. Video
      // travels the same path and is dropped oldest-first against its own, far larger budget, because one
      // clip dwarfs the whole image allowance.
      const images = await resolveRequestImages(
        normalized,
        this.options.attachments,
        signal,
        KIMI_CODE_REQUEST_IMAGE_MAX_EDGE,
      )
    const settings = await this.settings()
    const modalities = inputModalitiesForEntry(options.model, catalog)
    /**
     * Which readable image occurrences the reference path would cover. Planned BEFORE the image budget: a
     * durable image this OpenAI request will cite as `ms://` carries no inline base64 bytes, exactly as in
     * Kimi's own media resolver. Nothing is uploaded here; the actual references are still checked after
     * upload so a failed upload cannot escape the inline budget.
     */
    const plannedImages = planMediaReferences({
      wire,
      imageAccepted: modalities.includes('image'),
      videoAccepted: false,
      images,
      videos: new Map(),
    })
    const plannedInlineImageKeys = new Set(
      plannedImages.map((item) => `attachment:${item.attachmentId}`),
    )
    // The image budget is STICKY: a picture the budget gave back stays given
    // back for the rest of the conversation, so the retained prefix the service
    // cached stops changing. The identities of the pictures dropped by earlier
    // turns come from the process memory first and from the durable record
    // after a restart, because the session outlives the process.
    const priorDroppedKeys = getSessionDroppedImageKeys(
      options.sessionId,
      options.sessionId === undefined ? undefined : sessionCacheState.read(options.sessionId)?.budgetDropped,
    )
    const stickyOffload = offloadRequestImagesWithStickyBudget(
      normalized,
      maxRequestImageBytes(),
      lowRequestImageBytes(),
      images,
      priorDroppedKeys,
      plannedInlineImageKeys,
    )
    const imageTrimmed = stickyOffload.options
    // Recorded BEFORE the body is built, so the prefix attribution names the
    // offload whether the build happens before or after this line. A title
    // request must not clear a main turn's pending marker while the two run
    // concurrently under the same session id.
    if (!sideChannel) markPendingImageOffload(options.sessionId, stickyOffload.newlyDroppedKeys.length)
    // A model that cannot stop reasoning rejects `none` with 400. Lift to its lowest supported non-`none`
    // level from the live catalog and record the coercion instead of failing the request.
    const gatedEffort = coerceThinkingEffort(
      options.model,
      mapReasoningEffort(options.reasoningEffort === undefined || options.reasoningEffort === null
        ? undefined
        : String(options.reasoningEffort)),
      catalog,
    )
    if (gatedEffort.coercedFrom !== null) {
      recordThinkingCoercion(
        { model: options.model, wire, from: gatedEffort.coercedFrom, to: gatedEffort.effort },
        options.sessionId,
      )
    }
    const videoTrimmed = offloadOldestRequestVideos(imageTrimmed, MAX_REQUEST_VIDEO_BYTES)
    const requestOptions: NormalizedGenerateOptions = gatedEffort.effort === undefined
      ? videoTrimmed
      : { ...videoTrimmed, reasoningEffort: ReasoningEffortId(gatedEffort.effort) }
    const videos = await resolveRequestVideos(requestOptions, this.options.videos, signal)
    /**
     * Everything every attempt shares: the media reads and the capability gates.
     *
     * Account-specific references are merged on top of this per attempt, so the
     * gate is applied once and a reference can never be cited for a modality the
     * model does not declare.
     */
    const baseMedia: RequestMediaOptions = {
      videos,
      videoAccepted: modalities.includes('video'),
      // Same resolver the settings card uses, so UI and wire cannot disagree.
      messageTools: dynamicToolsForEntry(options.model, catalog),
    }
    /**
     * Which readable occurrences the reference path would cover.
     *
     * Decided here so the body-fit guard can measure the body that will actually
     * be sent; nothing is uploaded, and no network is touched, until that guard
     * has accepted the request (see the rotation loop).
     */
    const plannedVideos = planMediaReferences({
      wire,
      imageAccepted: false,
      videoAccepted: baseMedia.videoAccepted === true,
      images: new Map(),
      videos,
    })
    const planned = [...plannedImages, ...plannedVideos]

    const contextWindow = this.contextWindowFor(
      options.model,
      entry,
      settings.contextWindowOverrides,
    )
    // A hand-built request states its own cap; an unstated one tracks the window so long reasoning is not
    // cut off at a fixed ceiling, and either way the cap is reduced when the caller already knows the
    // prompt will not fit. A request carrying video is measured against the larger ceiling, so the caller
    // is told about an oversized body rather than about a limit sized for text alone.
    const requestedMax = options.maxTokens ?? maxOutputTokensFor(options.model, contextWindow)
    // A service-declared input cap is what actually bounds the PROMPT, and the
    // window is what bounds the completion. Clamping only against the window
    // lets a prompt grow past the endpoint's input limit and come back as a
    // rejection rather than as the compaction that would have avoided it, so
    // the two are separated here and the smaller one guards the prompt.
    const inputCap = maxInputTokensForEntry(options.model, catalog)
    const promptLimit = inputCap === undefined ? contextWindow : Math.min(contextWindow, inputCap)
    const boundedOptions: NormalizedGenerateOptions = {
      ...requestOptions,
      maxTokens: clampOutputToContext(requestedMax, promptLimit, estimatedInputTokens(requestOptions)),
    }
    // Greedy body fit. The image budget above is a heuristic that assumes room for the conversation; when
    // a long session leaves none, this measures the REAL body and drops only as many oldest images as it
    // takes to fit, rather than refusing a request the upstream would have accepted after one more
    // omission. It stops as soon as the body fits, so a request that already fit is serialized exactly
    // once and unchanged.
    const carriesVideo = requestHasVideo(requestOptions)
    // The text/image tier is graded by model, and the tier lives on the STATIC
    // registry row: the live /v1/models entry reports capabilities and never this
    // deployment's byte headroom, and a row the listing omits would otherwise
    // fall back to the 2 MB floor for a 1M model. Resolving by id keeps the
    // ceiling right on the live path, the fallback path and an unknown id alike.
    const bodyLimit = carriesVideo
      ? MAX_VIDEO_MESSAGE_BODY_BYTES
      : maxRequestBodyBytesFor(kimiCodeModelDef(entry?.id ?? options.model), process.env)
    /**
     * Run the greedy body-fit loop for ONE set of media references. Calls normally restart from
     * `boundedOptions`; the post-upload pass may supply the same options after budgeting the images that
     * really stayed inline.
     */
    const buildBodyWithinLimit = (
      media: RequestMediaOptions,
      baseline: NormalizedGenerateOptions = boundedOptions,
    ): KimiRequestBuild => {
      let buildOptions = baseline
      for (let attempt = 0; ; attempt++) {
        const built = buildRequest(buildOptions, wire, images, undefined, media, speedRoute?.key)
        // The guard returns the serialized body it measured, so the multi-megabyte
        // string is built once instead of twice.
        const body = JSON.stringify(built)
        const bytes = Buffer.byteLength(body, 'utf8')
        // The options come back WITH the body because they are what the upload set

        // must not be uploaded either.
        if (bytes <= bodyLimit) return { body, options: buildOptions, payload: built }
        // Nothing left to give back: the remainder is conversation text, tool schemas or video, none of which
        // this route may silently discard. The guard then reports the composition so the remedy names the real
        // cause. What the loop DID, which is not what the byte composition suggests. A guard answering from
        // the composition alone promises an omission a stalled loop never performed.
        const context = (): BodyFitContext => ({
          droppedImages: countOmitted(buildOptions, baseline, images),
          sendableImagesRemaining: requestImagePayloadLengths(buildOptions, images).length,
          excessBytes: bytes - bodyLimit,
        })
        if (attempt > MAX_BODY_FIT_ATTEMPTS || !requestHasSendableImage(buildOptions, images)) {
          assertRequestBodyFits(built, carriesVideo, context(), bodyLimit)
          throw new Error('unreachable: assertRequestBodyFits returns or throws')
        }
        const drop = dropOldestImagesUntilFits(buildOptions, images, bytes - bodyLimit, baseline)
        // Nothing was droppable even though an image is still attached: the images
        // left weigh less than the overflow, so another turn would rebuild the
        // identical body. Stop here instead of spending the attempt budget
        // re-serializing a multi-megabyte request that cannot change.
        if (drop.dropped === 0) {
          assertRequestBodyFits(built, carriesVideo, context(), bodyLimit)
          throw new Error('unreachable: assertRequestBodyFits returns or throws')
        }
        buildOptions = drop.options
      }
    }

    // Reuse the measured body while the wire key is unchanged. Its options identify surviving media.
    let measured: KimiRequestBuild | undefined
    let sentBuild: KimiRequestBuild | undefined
    // Actual hosted image references in the build that reached the service.
    // Planned references are not enough: an upload failure makes those bytes
    // inline again, and the usage card must describe the build that was sent.
    let sentImageReferenceKeys: ReadonlySet<string> | undefined

    const pool = this.accountPool
    const tried = new Set<string>()
    // This request's account preference, computed once instead of per rotation attempt: a warm prefix only
    // ever narrows as `tried` grows, and the pool skips tried ids itself, so recomputing would spend quota
    // reads to learn the same answer. Only the TITLE request has no account preference worth computing.
    // The hint is derived from the same snapshot the first selection uses, so the affinity path does not
    // pay a second pool read; later attempts still read a fresh snapshot.
    let cacheAffinity: AccountSelectionHint | undefined
    let affinityComputed = false
    const deriveAffinity = async (data: PoolData<KimiCodePoolAccount>): Promise<AccountSelectionHint | undefined> => {
      if (!affinityComputed) {
        affinityComputed = true
        if (!titleSideChannel) {
          cacheAffinity = await this.cacheAffinityHint(data.accounts.map((account) => ({
            id: account.id,
            region: account.region ?? account.credentials.region ?? null,
          })), requestOptions)
        }
      }
      return sameAccountRetryId === undefined
        ? cacheAffinity
        : { preferAccountIds: [...new Set([sameAccountRetryId, ...cacheAffinity?.preferAccountIds ?? []])] }
    }
    // Hoisted out of the rotation loop so the account that actually served the
    // response is still in scope when the stream closes and files its usage, and
    // when a failure reported inside the stream takes that account out of
    // rotation below.
    let servedByAccountId: string | undefined
    let response: Response | undefined

    // Account rotation. Without a pool this runs exactly once and keeps the
    // original credential preparation and error mapping; with one, an account

    // of the rotation while another account serves the same payload.
    while (true) {
      let apiCredentials: KimiCodeCredentials
      let accountId: string | undefined
      if (pool === null) {
        try {
          // A token near expiry is rotated here; a rejected refresh token
          // surfaces as an unauthorized error, which is not retried.
          // One refresh attempt: the harness owns the retry budget for this
          // request, so the two must not multiply.
          apiCredentials = await ensureAccessToken(this.store, {
            fetchFn,
            signal,
            maxAttempts: MODEL_REFRESH_MAX_ATTEMPTS,
          })
        } catch (error) {
          throw credentialFailure(error, signal)
        }
      } else {
        let effective: { account: { id: string }; credentials: KimiCodeCredentials }
        try {
          // One refresh attempt for the same reason as the single-credential
          // path above: the harness owns this request's retry budget.
          effective = await pool.getEffectiveCredentialWithHint(tried, fetchFn, {
            maxAttempts: MODEL_REFRESH_MAX_ATTEMPTS,
          }, deriveAffinity)
        } catch (error) {
          throw credentialFailure(error, signal)
        }
        accountId = effective.account.id
        servedByAccountId = accountId
        tried.add(accountId)
        apiCredentials = effective.credentials
      }

      const attemptDiagnostic: KimiCodeRequestAttemptDiagnostic = {
        startedAt: Date.now(),
        ...(accountId === undefined ? {} : { accountId }),
      }
      requestDiagnostic.attempts.push(attemptDiagnostic)

      // Every attempt uses the credential's own region and hosts: one pool may
      // legitimately hold accounts issued in different regions.
      const region = apiCredentials.region ?? await resolveRegion()
      const base = (apiCredentials.baseUrl ?? codingBaseUrl(region)).replace(/\/+$/, '')
      const endpoint = wire === 'anthropic'
        ? `${base}/v1/messages?beta=true`
        : `${base}/v1/chat/completions`
      const headers = await modelRequestHeaders(apiCredentials.accessToken, wire)
      /**
       * Which account's file store this attempt writes to and cites from.
       *
       * A pooled account's own id, because that is the only identity a reference
       * may be cached under; a single stored credential uses the user id its
       * sign-in reported, or a constant when it reported none. The access token is
       * never used, here or anywhere a cache key is built.
       */
      const accountScope = accountId ?? legacyAccountScope(apiCredentials)
      const route = wire === 'openai' && options.model === 'k3.1-pro' && !titleSideChannel && sessionKey
        && this.options.speedAffinity?.isEnabled()
        ? this.options.speedAffinity.select({
            accountId, region, endpoint, model: options.model, original: promptCacheKey(normalized),
            auxiliary: sideChannel,
            fresh: !previous && !normalized.messages.some(m => m.role === 'assistant' || isToolResultMessage(m)),
          })
        : undefined
      // Rotation or disabling the feature can invalidate the measured key and its byte length.
      if (route?.key !== speedRoute?.key) measured = undefined
      speedRoute = route

      // Measure the reference body with placeholders before uploading: it has the real shape and length
      // without network access, and avoids paying for media a body that can never fit would cite.
      if (measured === undefined) {
        measured = buildBodyWithinLimit(planned.length === 0
          ? baseMedia
          : { ...baseMedia, ...plannedReferenceMaps(planned) })
      }

      // Only the media the MEASURED build still sends are uploaded.

      // Planning reads every readable occurrence, which is strictly more than the request will carry: the
      // budget passes and the body-fit loop both replace occurrences with a text placeholder when they have
      // to free bytes. Uploading those would buy a reference nothing cites and, for a clip, a real upload of
      // a file the service is never asked to read.
      const stillSent = mediaAttachmentIdsIn(measured.options)
      const uploadable = planned.filter((item) => stillSent.has(item.attachmentId))

      // Uploads run under THIS account's credential, base URL and scope, so the
      // reference the chat body cites belongs to the account that will read it.
      const uploads = uploadable.length === 0
        ? undefined
        : await this.uploadPlannedReferences({
            planned: uploadable,
            accessToken: apiCredentials.accessToken,
            baseUrl: base,
            accountScope,
            signal,
          })
      // Rebuilt from the references that really exist, not from the plan: an occurrence whose upload failed
      // is sent inline while its siblings are cited, so one refused clip does not cost the request its
      // images. Those failed or unuploaded occurrences re-enter the sticky byte budget here; successful
      // `ms://` references have zero inline weight.
      const imageReferenceKeys = new Set<string>()
      if (uploads !== undefined) {
        for (const id of uploads.imageReferences.keys()) imageReferenceKeys.add(`attachment:${id}`)
      }
      const postUploadOffload = offloadRequestImagesWithStickyBudget(
        boundedOptions,
        maxRequestImageBytes(),
        lowRequestImageBytes(),
        images,
        stickyOffload.allDroppedKeys,
        imageReferenceKeys,
      )
      const finalBaseline: NormalizedGenerateOptions = postUploadOffload.options
      if (!sideChannel) {
        markPendingImageOffload(
          options.sessionId,
          stickyOffload.newlyDroppedKeys.length + postUploadOffload.newlyDroppedKeys.length,
        )
      }
      // When every planned upload was dropped by the budget pass (uploadable is
      // empty while planned was not), or when uploads are absent, the body must
      // not keep the placeholder references from `measured`.
      let finalBuild = uploads === undefined
        ? (planned.length === 0 ? measured : buildBodyWithinLimit(baseMedia, finalBaseline))
        : buildBodyWithinLimit({
            ...baseMedia,
            imageReferences: uploads.imageReferences,
            videoReferences: uploads.videoReferences,
          }, finalBaseline)
      sentBuild = finalBuild
      sentImageReferenceKeys = uploads === undefined ? undefined : imageReferenceKeys
      let body = finalBuild.body

      const post = async (payload: string): Promise<Response> => {
        if (sessionKey !== '' && !titleSideChannel) requestDiagnostic.prefix = wirePrefix(finalBuild.payload, baseline)
        try {
          const response = await fetchWithContextBudgetRecovery(fetchFn)(endpoint, { method: 'POST', headers, body: payload, signal })
          // Response headers are transport activity: the connection is up and the
          // service has taken the prefix. Pulsing here starts the streaming idle
          // window at the hand-off, so a slow prefill (measured up to 65 s on a
          // 210k-token prompt) is not spent from the in-stream silence budget, and
          // a stream that opens and then goes quiet is still caught by it.
          activity?.pulse()
          return response
        } catch (error) {
          if (signal.aborted) throw new LlmError('Kimi Code request aborted', 'ABORTED', { cause: error })
          // A connection that never produced a response is a transport failure, not
          // a verdict from the provider: the same request is eligible for the
          // bounded backoff above instead of failing the turn outright.
          throw new LlmError(
            `Kimi Code request failed: ${error instanceof Error ? error.message : String(error)}`,
            'TRANSPORT',
            { cause: error },
          )
        }
      }

      // One request warms a cold prefix while concurrent requests wait, turning shared misses into one
      // miss and one hit. Group by prefix, not session. A side-channel title yields to the main turn's
      // response headers instead of competing for the same account.
      if (sideChannel && sessionKey !== '') {
        await prefixRequests.waitForMainSession(sessionKey, signal)
        if (signal.aborted) throw new LlmError('Kimi Code request aborted', 'ABORTED')
      }
      const coldGroupKey = sideChannel ? undefined : coldStartGroupKey(region, requestOptions, accountScope)
      const coldGate = coldGroupKey === undefined
        ? undefined
        : await acquireColdStartWarmup(coldGroupKey, signal)
      const isFirstSessionTurn = !sideChannel && sessionKey !== '' && getCacheStats(sessionKey).requests === 0
      const burstPacingRelease = isFirstSessionTurn && isSubagentBurstCandidate(requestOptions)
        ? await acquireSubagentBurstPacing(`${accountScope}:${options.model}`, signal)
        : () => undefined
      let coldGateSettled = false
      const settleColdGate = (warm: boolean): void => {
        if (coldGateSettled) return
        coldGateSettled = true
        coldGate?.release()
        burstPacingRelease()
        mainHeaderRelease()
        if (warm) coldGate?.markWarm()
      }
      // The response headers are the hand-off point: the service is already
      // processing the prefix, so the followers may start. A 2xx answer also
      // means the prefix is warm from now on, and a failure releases the
      // followers instead of leaving them to wait out the whole budget.
      const attemptResponse = await post(body).then(
        (value) => {
          settleColdGate(value.ok)
          return value
        },
        (error: unknown) => {
          settleColdGate(false)
          throw error
        },
      )
      response = attemptResponse
      let detail = response.ok ? '' : (await response.text().catch(() => '')).slice(0, 2_000)



      // Retry once inline only for a 404 that names a cited reference. Forget dead references first,
      // retry on the same account, then fall through to ordinary classification instead of looping.
      if (response.status === 404 && uploads !== undefined && uploads.cited.length > 0
        && isMissingResourceBody(detail)) {
        const uploader = this.mediaFiles()
        for (const item of uploads.cited) {
          uploader.forget({ baseUrl: base, accountScope, mediaType: item.mediaType, data: item.data })
        }
        let inlineBuild: KimiRequestBuild | undefined

        // references that were forgotten above may remain budget-exempt.
        const inlineOffload = offloadRequestImagesWithStickyBudget(
          boundedOptions,
          maxRequestImageBytes(),
          lowRequestImageBytes(),
          images,
          stickyOffload.allDroppedKeys,
        )
        if (!sideChannel) {
          markPendingImageOffload(
            options.sessionId,
            stickyOffload.newlyDroppedKeys.length + inlineOffload.newlyDroppedKeys.length,
          )
        }
        try {
          inlineBuild = buildBodyWithinLimit(baseMedia, inlineOffload.options)
        } catch {
          // The inline body cannot fit this ceiling, so the reference path was the
          // only one that could send this request; the 404 is reported as it stands
          // rather than replaced by an overflow the caller cannot act on.
          inlineBuild = undefined
        }
        if (inlineBuild !== undefined) {
          finalBuild = inlineBuild
          sentBuild = inlineBuild
          sentImageReferenceKeys = undefined
          body = inlineBuild.body
          response = await post(body)
          detail = response.ok ? '' : (await response.text().catch(() => '')).slice(0, 2_000)
        }
      }

      attemptDiagnostic.status = response.status
      const providerRequestId = upstreamRequestId(response.headers)
      if (providerRequestId !== undefined) attemptDiagnostic.providerRequestId = providerRequestId
      if (response.ok) {
        attemptDiagnostic.endedAt = Date.now()
        if (accountId !== undefined) requestDiagnostic.accountId = accountId
        if (idle && wire === 'openai' && accountId && body.length <= 4 * 1024 * 1024) {
          idlePrefix = {
            model: options.model, accountId, endpoint, cached: 0,
            ...(speedRoute && speedRoute.key !== promptCacheKey(requestOptions) ? { sharedSpeedKey: true } : {}),
            body: JSON.stringify({ ...finalBuild.payload, max_completion_tokens: 1 }),
          }
        }
        clearSameAccountRetry(retrySignal)
        break
      }

      const failure = classifyKimiFailure(response.status, detail)
      attemptDiagnostic.code = failure.code
      attemptDiagnostic.poolAction = failure.poolAction
      attemptDiagnostic.endedAt = Date.now()
      const after = response.status === 429 ? retryAfterMs(response.headers) : undefined
      if (after !== undefined) attemptDiagnostic.retryAfterMs = after

      if (failure.poolAction === 'retry-same-account') {
        // The retry policy belongs to DSH; this carries only the account choice
        // into the next attempt, including when the pool strategy is round-robin.
        rememberSameAccountRetry(retrySignal, accountId)
      } else {
        clearSameAccountRetry(retrySignal)
      }

      if (pool !== null && accountId !== undefined) {
        if (failure.poolAction === 'cooldown-and-rotate') {
          // Only a body that proves an account-owned limit may take it out of
          // rotation. Ordinary back-pressure and shared overload never do so.
          await pool.markCooldown(
            accountId,
            accountLimitCooldownMs(detail),
            `${PROVIDER_NAME} ${response.status}`,
          ).catch(() => undefined)
          if (await pool.hasAnotherAvailableAccount(tried)) continue
        } else if (failure.poolAction === 'mark-auth-failed') {
          await pool.markAuthFailed(accountId, failure.message).catch(() => undefined)
          if (await pool.hasAnotherAvailableAccount(tried)) continue
        }
      }

      throw new LlmError(failure.message, failure.code, {
        status: response.status,
        ...(after === undefined ? {} : { providerRetryAfterMs: after }),
      })
    }

    // Record budget and body-fit drops together so status can name them and later turns keep omitted
    // images sticky; otherwise a body-fit drop could return and rebuild the prefix it broke.
    if (sentBuild !== undefined && !sideChannel) {
      const requestImageBytes = requestInlineImageBytes(sentBuild.options, images, sentImageReferenceKeys)
      const trimmedKeys = new Set(collectRemainingImageKeys(imageTrimmed, images))
      const sentKeys = new Set(collectRemainingImageKeys(sentBuild.options, images))
      const bodyFitDroppedKeys = [...trimmedKeys].filter((key) => !sentKeys.has(key))
      const allDroppedKeys = new Set<string>([
        ...stickyOffload.allDroppedKeys,
        ...bodyFitDroppedKeys,
      ])
      recordSessionImageBudget(options.sessionId, {
        allDroppedKeys,
        newlyDroppedCount: stickyOffload.newlyDroppedKeys.length + bodyFitDroppedKeys.length,
        requestImageBytes,
        droppedImages: stickyOffload.droppedCount + bodyFitDroppedKeys.length,
      }, requestOptions)
    }

    if (response.body === null) throw new LlmError('Kimi Code returned an empty response body', 'PROVIDER_ERROR')

    // The session travels with the turn so usage is filed under the right
    // conversation when the stream closes; the account is passed separately
    // below, once rotation has settled on one.
    const state = createStreamState(wire, requestOptions.sessionId, sideChannel)
    state.accountId = servedByAccountId
    diagnosticState = state
    // The per-tier split of the cache write exists ONLY in the response headers
    // (the body states the total), so it is read here — the one place the
    // Response is in hand — and filed with the rest of the usage at close time.
    applyCacheWriteTiers(state, response.headers)
    // Recorded after the turn is built and sent, so the timestamp answers when this conversation last ran
    // — the input the cache-expiry hint needs. A side-channel title request is not this conversation, so
    // it must not refresh the session's timestamp.
    if (!sideChannel) markSessionActive(requestOptions.sessionId)
    /**
     * Set the moment ANY chunk reaches the caller, and never cleared.
     *
     * Deliberately broader than "text arrived": a block-start the caller has
     * already seen repeats just as badly as text it has already read, so the
     * conservative reading is the one that cannot be wrong. It is what keeps the
     * in-band reclassification below pre-output only.
     */
    let outputStarted = false

    try {
      try {
        for await (const line of readStreamLines(response.body, { activity, cancelOnEarlyReturn: true })) {
          for (const chunk of processLine(line, state, wire)) {
            if (speedRoute?.record) {
              if (firstDeltaAt === undefined && (chunk.type === 'reasoning-delta' || chunk.type === 'text-delta' || chunk.type === 'tool-call-delta')) {
                firstDeltaAt = Date.now()
              }
              if (chunk.type === 'usage') usageAt = Date.now()
            }
            outputStarted = true
            yield chunk
          }
          if (state.finished) return
        }
        if (state.finished) return

        // A connection that ends without a terminal event is a truncated stream,
        // not a completed answer; the watchdog turns a stalled one into an abort.
        assertStreamComplete(state)
        for (const chunk of closeStream(state, servedByAccountId)) {
          if (speedRoute?.record && chunk.type === 'usage') usageAt = Date.now()
          outputStarted = true
          yield chunk
        }
      } catch (error) {
        // A verdict the mapper already typed (a truncated stream, an in-band error event) is passed through —
        // except an in-band error event that arrived before anything reached the caller, which is classified
        // the way this line classifies the response body it is equivalent to: an Anthropic type through {@link
        // classifyKimiFailure} at the status that type stands for, an OpenAI one through the Responses
        // vocabulary the sibling lines read.
        const inBand = state.streamError
        if (error instanceof LlmError && !outputStarted && error.code === 'PROVIDER_ERROR'
          && inBand !== undefined) {
          throw await this.inBandStreamFailure(error, inBand, servedByAccountId, retrySignal, requestDiagnostic.attempts.at(-1))
        }
        // Everything else that escaped the read loop came from the transport, not
        // from the provider: see streamFailure.
        throw streamFailure(error, signal)
      }
      } finally {
        }
    } catch (error) {
      if (error instanceof LlmError && isKimiToolArgumentGuardCode(error.code)) {
        rememberSameAccountRetry(retrySignal, diagnosticState?.accountId)
      }
      requestError = error
      throw error
    } finally {
      const endedAt = Date.now()
      const finalAccountId = diagnosticState?.accountId
        ?? requestDiagnostic.accountId
        ?? requestDiagnostic.attempts.at(-1)?.accountId
      const errorCode = requestError instanceof LlmError
        ? requestError.code
        : requestError === undefined ? undefined : 'UNKNOWN'
      const lastAttempt = requestDiagnostic.attempts.at(-1)
      if (lastAttempt !== undefined && errorCode !== undefined) {
        lastAttempt.code = errorCode
        lastAttempt.endedAt ??= endedAt
      }
      requestDiagnostic.endedAt = endedAt
      if (finalAccountId !== undefined) requestDiagnostic.accountId = finalAccountId
      requestDiagnostic.accountChanged = previousAccountId !== undefined
        && finalAccountId !== undefined && previousAccountId !== finalAccountId
      requestDiagnostic.outcome = retrySignal?.aborted === true || errorCode === 'ABORTED'
        ? 'aborted'
        : requestError === undefined && diagnosticState?.finished === true ? 'success' : 'error'
      if (errorCode !== undefined) requestDiagnostic.code = errorCode
      else if (requestDiagnostic.outcome === 'error') requestDiagnostic.code = 'INCOMPLETE_STREAM'
      if (diagnosticState?.finishReason !== null && diagnosticState?.finishReason !== undefined) {
        requestDiagnostic.finishReason = diagnosticState.finishReason
      }
      if (diagnosticState?.sawUsage === true) {
        requestDiagnostic.usage = {
          freshTokens: diagnosticState.inputTokens,
          cacheReadTokens: diagnosticState.cacheReadReported ? diagnosticState.cacheReadTokens : null,
          cacheWriteTokens: diagnosticState.cacheWriteReported ? diagnosticState.cacheWriteTokens : null,
          outputTokens: diagnosticState.outputTokens,
          reasoningTokens: diagnosticState.reasoningReported ? diagnosticState.reasoningTokens : null,
        }
      }
      if (requestDiagnostic.outcome === 'success' && firstDeltaAt !== undefined && usageAt !== undefined
        && diagnosticState?.sawUsage && !diagnosticState.toolGuard) {
        speedRoute?.record?.(diagnosticState.outputTokens, usageAt - firstDeltaAt)
      }
      if (diagnosticState?.toolGuard !== undefined) requestDiagnostic.toolGuard = diagnosticState.toolGuard
      if (!sideChannel && sessionKey !== '') {
        if (diagnosticState?.sawUsage === true) {
          // One atomic record: complete request evidence lands before the
          // cache-warmup observer reads it, never in a second trailing write.
          noteSessionCacheState(
            diagnosticState.sessionId,
            diagnosticState,
            requestError === undefined && diagnosticState.finished,
            requestDiagnostic,
          )
        } else {
          sessionCacheState.noteRequest(sessionKey, requestDiagnostic)
        }
      } else if (sessionKey !== '' && normalized.purpose !== undefined && !titleSideChannel) {
        sessionCacheState.noteRequest(sessionKey, requestDiagnostic, normalized.purpose)
      }
      idle?.(requestDiagnostic.outcome === 'success' && diagnosticState?.sawUsage && idlePrefix
        ? { ...idlePrefix, cached: diagnosticState.cacheReadTokens } : undefined)
      mainHeaderRelease()
    }
  }

  /**
   * What one in-band failure becomes once the pool has been told what the verdict means for it.
   * Reclassification and the pool reaction are separate because they answer different questions about
   * the same classification: the code decides whether the harness retries, `accountScoped` decides
   * whether a retry could land somewhere that can answer.
   */
  private async inBandStreamFailure(
    thrown: LlmError,
    inBand: KimiCodeInBandStreamError,
    accountId: string | undefined,
    retrySignal?: AbortSignal,
    attemptDiagnostic?: KimiCodeRequestAttemptDiagnostic,
  ): Promise<LlmError> {
    const bodyText = JSON.stringify({ error: inBand.error })
    const reclassified = inBand.vocabulary === 'anthropic'
      ? reclassifyInBandError(thrown, inBand.error, classifyKimiFailure)
      : reclassifyInBandResponsesError(thrown, inBand.error, inBand.message, classifyKimiFailure)
    const pool = this.accountPool
    if (pool === null || accountId === undefined) return reclassified

    let action: KimiPoolAction = 'none'
    if (inBand.vocabulary === 'anthropic') {
      const status = inBandAnthropicStatus(inBand.error)
      // A type this vocabulary does not name classifies to nothing, so there is
      // no verdict to weigh against the pool and the mapper's own stands.
      if (status === null) return reclassified
      action = classifyKimiFailure(status, bodyText).poolAction
    } else if (reclassified.code === 'RATE_LIMIT' || matchesAny(bodyText, QUOTA_EXHAUSTED_PATTERNS)) {
      // A spent balance is deliberately reclassified as PROVIDER_ERROR; the
      // body still proves that the account, rather than the shared engine, owns it.
      action = classifyKimiFailure(429, bodyText).poolAction
    } else if (reclassified.code === 'SERVER') {
      action = 'retry-same-account'
    }

    if (attemptDiagnostic !== undefined) {
      attemptDiagnostic.code = reclassified.code
      attemptDiagnostic.poolAction = action
      attemptDiagnostic.endedAt = Date.now()
    }
    if (action === 'retry-same-account') {
      rememberSameAccountRetry(retrySignal, accountId)
      return reclassified
    }
    clearSameAccountRetry(retrySignal)
    if (action === 'cooldown-and-rotate') {
      await pool.markCooldown(accountId, accountLimitCooldownMs(bodyText), `${PROVIDER_NAME} in-stream limit`).catch(() => undefined)
    } else if (action === 'mark-auth-failed') {
      await pool.markAuthFailed(accountId, reclassified.message).catch(() => undefined)
    }
    return reclassified
  }
}

function isRefreshTimeout(error: unknown): boolean {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error)
    const code = (error as Error & { code?: unknown }).code
    if (error.name === 'TimeoutError' || code === 'ETIMEDOUT'
      || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT'
      || code === 'UND_ERR_BODY_TIMEOUT') return true
    error = error.cause
  }
  return false
}

/** Preserve OAuth failure semantics before the first model request. */
function credentialFailure(error: unknown, signal: AbortSignal): LlmError {
  if (signal.aborted) return new LlmError('Kimi Code credential preparation aborted', 'ABORTED', { cause: error })
  if (error instanceof LlmError) return error
  if (error instanceof KimiCodeUnauthorizedError) {
    return new LlmError(error.message, 'INVALID_CREDENTIAL', { cause: error })
  }
  if (error instanceof KimiCodeOAuthError) {
    return new LlmError(error.message, 'INVALID_REQUEST', { cause: error, status: error.status })
  }
  if (error instanceof KimiCodeRetryableError) {
    // Credential preparation runs inside the adapter stream. Keep its transient
    // verdict eligible for the same bounded native retry as a model request.
    const detail = errorChain(error).trim().slice(0, 500)
    const code = error.status === 429 ? 'RATE_LIMIT'
      : error.status !== undefined ? 'SERVER'
        : isRefreshTimeout(error) ? 'TIMEOUT'
          : 'TRANSPORT'
    return new LlmError(`Kimi Code credential refresh failed: ${detail}`, code, {
      cause: error,
      ...(error.status === undefined ? {} : { status: error.status }),
    })
  }
  return new LlmError(
    `Kimi Code credential could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
    'MISSING_CREDENTIAL',
    { cause: error },
  )
}

/**
 * Classify a stream failure that arrives after the response body starts. undici raises a bare
 * `TypeError: terminated` with the real reason on `.cause`; the harness would otherwise normalize it
 * to UNKNOWN, which this route does not retry. Name it TRANSPORT and keep the cause chain. Typed
 * `LlmError`s and caller aborts pass through unchanged.
 */

function streamFailure(error: unknown, signal: AbortSignal): LlmError {
  if (error instanceof LlmError) return error
  if (signal.aborted) return new LlmError('Kimi Code stream aborted', 'ABORTED', { cause: error })
  const chain = errorChain(error).trim()
  const detail = chain === '' ? 'the response stream ended unexpectedly' : chain.slice(0, 500)
  return new LlmError(`Kimi Code stream failed: ${detail}`, 'TRANSPORT', { cause: error })
}

function processLine(line: string, state: KimiCodeStreamState, wire: KimiCodeWire): StreamChunk[] {
  return wire === 'anthropic'
    ? processAnthropicStreamLine(line, state)
    : processOpenAIStreamLine(line, state)
}

export { clearCachedCatalog, buildModelOptions, reasoningEffortsFor, PROVIDER_ID }
