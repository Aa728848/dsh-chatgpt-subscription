
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertPublicFetchTarget, lookupHostAddresses } from '../../infra/network/fetch-address-policy.ts'
import { MINIMAX_CODE_PROVIDER_ID } from '../../../shared/minimax-code-contracts.ts'
import {
  MATRIX_TOOL_GET_UPLOAD_URL,
  MATRIX_TOOL_QUERY_VIDEO,
  MATRIX_TOOL_SUBMIT_VIDEO,
  MATRIX_TOOL_VIDEOS_UNDERSTAND,
  MatrixToolError,
  callMatrixTool,
  matrixPayloadField,
} from './matrix-client.ts'
import { IsoBmffDurationError, readIsoBmffDurationSeconds } from './iso-bmff-duration.ts'
import {
  attemptedVideoSubmissionFor,
  assertGenerationMediaLimits,
  isPreciseSubmissionKey,
  recordVideoSubmissionAttempt,
  videoSubmissionKey,
} from './video-submit-rules.ts'
import {
  MediaStoreError,
  MAX_GENERATED_VIDEO_BYTES,
  resolveMediaStoreTarget,
  writeGeneratedVideo,
  type MediaStoreExec,
} from './media-store.ts'
import { recordMinimaxVideoGeneration } from './video-history.ts'
import { PROVIDER_NAME, maxMessageBodyBytes } from './types.ts'

export const MINIMAX_UNDERSTAND_VIDEO_TOOL_NAME = 'minimax_understand_video'
export const MINIMAX_GENERATE_VIDEO_TOOL_NAME = 'minimax_generate_video'

/** Default prompt used when the caller asks no specific question. */
export const DEFAULT_UNDERSTAND_PROMPT = '描述这个视频的内容'

/**
 * Inline base64 ceiling: 40 MB encodes to about 53 MB and still fits the 64 MB body cap.
 */
export const MAX_INLINE_VIDEO_BYTES = 40 * 1024 * 1024

/**
 * Apply the smaller of the fixed inline cap and the deployment body budget, converting base64 4/3 growth
 * and reserving 1/8 for the JSON envelope.
 */
export function inlineVideoByteBudget(bodyLimit: number = maxMessageBodyBytes()): number {
  const encoded = Math.floor((bodyLimit / 4) * 3 * (7 / 8))
  return Math.max(0, Math.min(MAX_INLINE_VIDEO_BYTES, encoded))
}

/**
 * Upload ceiling, shared with generated-video download so clips move both ways.
 * The whole file is held in memory here; upstream allows 500 MiB, so memory is the binding limit.
 */
export const MAX_UPLOAD_VIDEO_BYTES = 200 * 1024 * 1024

/**
 * Inline needs no upload; upload exists because base64 growth stops scaling at the inline cap.
 */
export const MINIMAX_VIDEO_TRANSPORTS = ['inline', 'upload'] as const
export type MinimaxVideoTransport = (typeof MINIMAX_VIDEO_TRANSPORTS)[number]

/**
 * Three measured generation models, in picker order.
 */
export const MINIMAX_VIDEO_MODELS = ['MiniMax-H3', 'MiniMax-H3-Max', 'MiniMax-Hailuo-2.3'] as const

export type MinimaxVideoModel = (typeof MINIMAX_VIDEO_MODELS)[number]
/** Model used when the caller names none. */
export const DEFAULT_MINIMAX_VIDEO_MODEL: MinimaxVideoModel = 'MiniMax-H3'

/**
 * Union for the one schema enum, never a per-model legal set:
 * H3: 768P/2K; H3-Max: 480P/768P; Hailuo-2.3: 768P/1080P.
 */
export const MINIMAX_VIDEO_RESOLUTION_UNION = ['480P', '768P', '1080P', '2K'] as const
export type MinimaxVideoResolution = (typeof MINIMAX_VIDEO_RESOLUTION_UNION)[number]

/**
 * Shortest duration any model accepts; enforcement uses the per-model rule below.
 */
export const MINIMAX_VIDEO_MIN_DURATION_SECONDS = 4
/** Longest clip ANY model accepts, in seconds. See {@link MINIMAX_VIDEO_MIN_DURATION_SECONDS}. */
export const MINIMAX_VIDEO_MAX_DURATION_SECONDS = 15

/** How one model bounds `duration`: an inclusive interval, or a closed set. */
export type MinimaxVideoDurationRule =
  | { readonly kind: 'range'; readonly min: number; readonly max: number }
  | { readonly kind: 'values'; readonly values: readonly number[] }

/** One model's accepted `duration` and `resolution`, with where each came from. */
export interface MinimaxVideoModelRule {
  readonly model: MinimaxVideoModel
  /** The `duration` window. MEASURED for all three (sections 2.1, 2.2 and 3). */
  readonly duration: MinimaxVideoDurationRule
  /** The spellings this model accepts, exactly as they must be sent (case-sensitive). */
  readonly resolutions: readonly MinimaxVideoResolution[]
  /**
   * Provenance per resolution set: measured, documented, or inferred.
   */
  readonly resolutionSource: 'measured' | 'documented' | 'inferred'
}

/**
 * Per-model duration and resolution table, the only source of the real rules.
 */
export const MINIMAX_VIDEO_MODEL_RULES: readonly MinimaxVideoModelRule[] = [
  {
    model: 'MiniMax-H3',
    // MEASURED, verbatim: "duration MiniMax-H3 requires duration from 4 through
    // 15 seconds" (section 2.1).
    duration: { kind: 'range', min: 4, max: 15 },
    // MEASURED, verbatim: "model resolution for MiniMax-H3 must be 768P or 2K"
    // (section 2.3). `720p` and `4K` were refused with that same sentence, so
    // the match is CASE-SENSITIVE and 1080P is not in this model's set.
    resolutions: ['768P', '2K'],
    resolutionSource: 'measured',
  },
  {
    model: 'MiniMax-H3-Max',
    // MEASURED, verbatim: "5-15 seconds for MiniMax-H3-Max" (section 2.1), and
    // re-confirmed from the other direction by "duration MiniMax-H3-Max requires
    // duration from 5 through 15 seconds" when 4 was sent (section 2.2).
    duration: { kind: 'range', min: 5, max: 15 },
    // Measured: H3-Max accepts 480P/768P, not 2K.
    resolutions: ['480P', '768P'],
    resolutionSource: 'measured',
  },
  {
    model: 'MiniMax-Hailuo-2.3',
    // MEASURED, verbatim: "duration MiniMax-Hailuo-2.3 requires duration 6 or
    // 10" (section 3). A CLOSED SET rather than a window: 7 s is refused.
    duration: { kind: 'values', values: [6, 10] },
    // Measured: Hailuo-2.3 accepts 768P/1080P.
    resolutions: ['768P', '1080P'],
    resolutionSource: 'measured',
  },
]

/** The rule for one model id, or undefined when this build has none. */
export function videoModelRule(model: string): MinimaxVideoModelRule | undefined {
  return MINIMAX_VIDEO_MODEL_RULES.find(rule => rule.model === model)
}

/**
 * Narrow the model to a measured id; a model without rules cannot validate duration or resolution,
 * and the service bills a submit before refusing them.
 */
export function assertVideoModel(value: string): MinimaxVideoModel {
  const match = MINIMAX_VIDEO_MODELS.find(known => known === value)
  if (match === undefined) {
    throw new HarnessError(
      'model must be one of ' + MINIMAX_VIDEO_MODELS.map(known => '"' + known + '"').join(', ')
      + ', got ' + JSON.stringify(value) + '. Only these models have measured duration and resolution rules on '
      + 'this route, and an unchecked submit is billed before the service refuses it.',
      'MINIMAX_VIDEO_MODEL_INVALID',
    )
  }
  return match
}

/** Render one duration rule the way the error messages need it. */
function describeDurationRule(rule: MinimaxVideoDurationRule): string {
  return rule.kind === 'range'
    ? rule.min + ' to ' + rule.max + ' seconds'
    : rule.values.join(' or ') + ' seconds'
}

/** Render the provenance warning for a non-measured resolution set. */
function resolutionProvenanceNote(rule: MinimaxVideoModelRule): string {
  if (rule.resolutionSource === 'measured') return ''
  return rule.resolutionSource === 'inferred'
    ? ' NOTE: this model resolution set is INFERRED from the neighbouring model rather than measured, so it may be stricter upstream.'
    : ' NOTE: this model resolution set comes from upstream documentation, not from a probe.'
}

/**
 * Meta field names are a wire contract with the card; a rename silently blanks it.
 */
export interface MinimaxVideoPresentationMeta {
  /** Workspace-relative path; the client resolves it against `cwd`. */
  readonly videoPath: string
  readonly mediaType: string
  readonly bytes: number
  readonly model: string
  readonly durationSeconds?: number
  /** Upstream task id, for diagnosis and follow-up. */
  readonly taskId: string
}

/** Base backoff for a transient Matrix failure, matching the adapter's policy. */
export const DEFAULT_RETRY_BACKOFF_MS = 1_500

/** How often the generation task is polled. */
export const VIDEO_POLL_INTERVAL_MS = 4_000
/**
 * Generation wall-clock budget, matching upstream submit timeout; a stuck task should end the call.
 */
export const VIDEO_GENERATION_BUDGET_MS = 600_000

/** The slice of the account pool these tools use. */
export interface MinimaxVideoCredentialSource {
  getFreshCredential(accountId?: string, fetchFn?: typeof fetch): Promise<{ accessToken: string; region: 'cn' | 'global' }>
}

/** A partial Matrix credential, as the tools need it. */
export interface MinimaxVideoCredential {
  readonly accessToken: string
  readonly region: 'cn' | 'global'
}

/** Options for both video tools. */
export interface MinimaxVideoToolOptions {
  /** Injected fetch; tests supply a mock so no request ever leaves the process. */
  readonly fetchFn?: typeof fetch
  /** Credential source (the line's account pool). */
  readonly pool: MinimaxVideoCredentialSource
  /** Poll interval, injected so a test does not sleep for real. */
  readonly pollIntervalMs?: number
  /** Generation budget, injected for the same reason. */
  readonly generationBudgetMs?: number
  /**
   * Injected transient retry backoff; production uses DEFAULT_RETRY_BACKOFF_MS.
   */
  readonly retryBackoffMs?: number
  /** Clock, injected so a test can pin the generated file name. */
  readonly now?: () => number
}

type FetchLike = typeof fetch

function humanBytes(bytes: number): string {
  return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

/** Sleep that settles immediately when the caller cancels. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new HarnessError('the video operation was cancelled', 'MINIMAX_VIDEO_ABORTED'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new HarnessError('the video operation was cancelled', 'MINIMAX_VIDEO_ABORTED'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Session route and model, read defensively from the request header or agent options.
 */
export function routedProvider(exec: { readonly agent?: unknown }): { provider?: string; model?: string } {
  const agent = exec.agent as {
    session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined }
    options?: { provider?: string; model?: string }
  } | undefined
  const header = agent?.session?.requestHeader?.()?.config
  return {
    provider: header?.provider ?? agent?.options?.provider,
    model: header?.model ?? agent?.options?.model,
  }
}

/**
 * Refuse unless the session is routed to MiniMax Code; the error names the model to switch to.
 */
export function assertMinimaxRoute(exec: { readonly agent?: unknown }, what: string): void {
  const { provider } = routedProvider(exec)
  if (provider === undefined) {
    throw new HarnessError(
      'cannot ' + what + ': the current model route could not be resolved, and this tool only runs on the '
      + MINIMAX_CODE_PROVIDER_ID + ' provider because it presents that subscription credential. '
      + 'Select a ' + MINIMAX_CODE_PROVIDER_ID + ' model (for example MiniMax-M3) and retry.',
      'MINIMAX_VIDEO_ROUTE_UNRESOLVED',
    )
  }
  if (provider !== MINIMAX_CODE_PROVIDER_ID) {
    throw new HarnessError(
      'cannot ' + what + ': it is only wired for the ' + MINIMAX_CODE_PROVIDER_ID + ' provider, and this '
      + 'session is routed to "' + provider + '". Switch this session to a ' + MINIMAX_CODE_PROVIDER_ID
      + ' model (for example MiniMax-M3, or MiniMax-M3.1-Flash) and retry.',
      'MINIMAX_VIDEO_WRONG_PROVIDER',
    )
  }
}

/**
 * Duration limits are per model: H3 4-15, H3-Max 5-15, Hailuo 6 or 10.
 * The service treats 0 as missing. Rejecting here avoids a billed refusal.
 */
export function assertVideoDuration(value: unknown, model: MinimaxVideoModel): number {
  const rule = videoModelRule(model)?.duration ?? { kind: 'range', min: MINIMAX_VIDEO_MIN_DURATION_SECONDS, max: MINIMAX_VIDEO_MAX_DURATION_SECONDS }
  const allowed = describeDurationRule(rule)
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new HarnessError(
      'durationSeconds must be a whole number of seconds, got ' + JSON.stringify(value) + '. '
      + model + ' accepts ' + allowed + '.',
      'MINIMAX_VIDEO_DURATION_INVALID',
    )
  }
  if (value === 0) {
    // MEASURED equivalence: the service reports 0 as a MISSING duration, not as
    // an out-of-range one, so the two get the same treatment here.
    throw new HarnessError(
      'durationSeconds must be specified: ' + model + ' requires a duration, and 0 is treated as absent '
      + 'by the service (it answers "duration is required"). ' + model + ' accepts ' + allowed + '.',
      'MINIMAX_VIDEO_DURATION_REQUIRED',
    )
  }
  const legal = rule.kind === 'range'
    ? value >= rule.min && value <= rule.max
    : rule.values.includes(value)
  if (!legal) {
    throw new HarnessError(
      'durationSeconds must be ' + allowed + ' for ' + model + ', got ' + String(value) + '.',
      'MINIMAX_VIDEO_DURATION_OUT_OF_RANGE',
    )
  }
  return value
}

/**
 * Resolution sets are per model, pairwise different and case-sensitive;
 * never accept a spelling from another model or the union.
 */
export function assertVideoResolution(value: unknown, model: MinimaxVideoModel): MinimaxVideoResolution {
  const rule = videoModelRule(model)
  // Fallback only for an unknown model, which assertVideoModel has already refused; keep the validator total.
  const allowed: readonly MinimaxVideoResolution[] = rule?.resolutions ?? MINIMAX_VIDEO_RESOLUTION_UNION
  const listed = allowed.map(entry => '"' + entry + '"').join(', ')
  const note = rule === undefined ? '' : resolutionProvenanceNote(rule)
  const candidate = typeof value === 'string' ? value.trim() : ''
  // Exact, case-sensitive comparison: '768p' is not '768P'.
  const match = allowed.find(entry => entry === candidate)
  if (match === undefined) {
    throw new HarnessError(
      'resolution must be one of ' + listed + ' for ' + model + ', got ' + JSON.stringify(value) + '.'
      + ' The match is case-sensitive, so "' + candidate + '" is not accepted unless it is spelled exactly'
      + ' as one of those values.' + note,
      'MINIMAX_VIDEO_RESOLUTION_INVALID',
    )
  }
  return match
}



/**
 * Ratio spellings, including `adaptive` because the H3 linkage produces it for keyframes and references.
 */
export const MINIMAX_VIDEO_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'] as const
export type MinimaxVideoRatio = (typeof MINIMAX_VIDEO_RATIOS)[number]

/** The ratio the H3 linkage sends for a text-only submit (upstream: `ratio ?? '16:9'`). */
export const MINIMAX_H3_TEXT_DEFAULT_RATIO: MinimaxVideoRatio = '16:9'

/** The ratio the H3 linkage FORCES when a first and/or last frame is present. */
export const MINIMAX_KEYFRAME_RATIO: MinimaxVideoRatio = 'adaptive'

/** The ratio the H3 linkage falls back to when reference media is present. */
export const MINIMAX_REFERENCE_DEFAULT_RATIO: MinimaxVideoRatio = 'adaptive'

/**
 * Upstream H3 resolution default, applied only where it is legal for that model.
 */
export const MINIMAX_H3_DEFAULT_RESOLUTION: MinimaxVideoResolution = '2K'

/**
 * Whether the model is in the H3 family, which receives ratio/resolution defaults and reference media.
 */
export function isH3VideoModel(model: string): boolean {
  return model === 'MiniMax-H3' || model === 'MiniMax-H3-Max'
}

/**
 * Validate only the ratio spelling; resolveVideoSubmissionRatio decides which ratio is sent.
 */
export function assertVideoRatio(value: unknown): MinimaxVideoRatio {
  const candidate = typeof value === 'string' ? value.trim() : ''
  const match = MINIMAX_VIDEO_RATIOS.find(entry => entry === candidate)
  if (match === undefined) {
    throw new HarnessError(
      'ratio must be one of ' + MINIMAX_VIDEO_RATIOS.map(entry => '"' + entry + '"').join(', ')
      + ', got ' + JSON.stringify(value) + '. The match is case-sensitive. '
      + 'On MiniMax-H3 and MiniMax-H3-Max it is usually better to omit it: a first/last frame is forced to '
      + '"adaptive", reference media defaults to "adaptive", and a text-only submit defaults to "16:9".',
      'MINIMAX_VIDEO_RATIO_INVALID',
    )
  }
  return match
}

/** Everything the ratio rule branches on. */
export interface MinimaxVideoRatioDecision {
  /** The model the submit names; only the H3 family gets a default. */
  readonly model: MinimaxVideoModel
  /** The caller's ratio, already proven to be a known spelling. */
  readonly ratio?: MinimaxVideoRatio
  /** True when `inputImagePath` and/or `lastFrameImagePath` is present. */
  readonly hasKeyframes: boolean
  /** True when at least one reference image, video or audio is present. */
  readonly hasReferences: boolean
}

/**
 * H3 linkage: keyframes force adaptive, references default adaptive, text-only defaults 16:9.
 * A text-only adaptive request is refused because it has no input frame to adapt to.
 */
export function resolveVideoSubmissionRatio(input: MinimaxVideoRatioDecision): MinimaxVideoRatio | undefined {
  const { model, ratio, hasKeyframes, hasReferences } = input
  if (!hasKeyframes && !hasReferences && ratio === 'adaptive') {
    throw new HarnessError(
      'ratio "adaptive" cannot be used for a text-only submit: there is no first frame, last frame or '
      + 'reference media for the service to adapt the aspect ratio to. Nothing was submitted. Give a concrete '
      + 'ratio instead (' + MINIMAX_VIDEO_RATIOS.filter(entry => entry !== 'adaptive')
        .map(entry => '"' + entry + '"').join(', ')
      + '), or omit ratio entirely - a text-only H3 submit then defaults to "16:9".',
      'MINIMAX_VIDEO_RATIO_ADAPTIVE_UNSUPPORTED',
    )
  }
  if (!isH3VideoModel(model)) return ratio
  if (hasKeyframes) return MINIMAX_KEYFRAME_RATIO
  if (hasReferences) return ratio ?? MINIMAX_REFERENCE_DEFAULT_RATIO
  return ratio ?? MINIMAX_H3_TEXT_DEFAULT_RATIO
}

/**
 * Apply upstream H3 default 2K only when it is legal for that model; H3-Max excludes it,
 * so omitting resolution there must leave the service default in place.
 */
export function resolveVideoSubmissionResolution(
  model: MinimaxVideoModel,
  resolution: MinimaxVideoResolution | undefined,
): MinimaxVideoResolution | undefined {
  if (!isH3VideoModel(model)) return resolution
  if (resolution !== undefined) return resolution
  const legal = videoModelRule(model)?.resolutions ?? MINIMAX_VIDEO_RESOLUTION_UNION
  return legal.includes(MINIMAX_H3_DEFAULT_RESOLUTION) ? MINIMAX_H3_DEFAULT_RESOLUTION : undefined
}
/** Resolve the bearer these tools present, from the line's own pool. */
async function acquireCredential(
  pool: MinimaxVideoCredentialSource,
  fetchFn: FetchLike,
): Promise<MinimaxVideoCredential> {
  // The pool is the only source with a live session on this machine: the native
  // ~/.minimax directory no longer exists, so reading the bare credential store
  // would come back empty and every call would fail to authenticate.
  const credentials = await pool.getFreshCredential(undefined, fetchFn)
  return { accessToken: credentials.accessToken, region: credentials.region }
}

/**
 * Retry a transient Matrix failure a bounded number of times; never retry a terminal refusal.
 */
async function callWithRetry(
  options: Parameters<typeof callMatrixTool>[0] & { readonly attempts?: number },
  sleepFn: (ms: number) => Promise<void>,
  backoffMs: number,
): Promise<Awaited<ReturnType<typeof callMatrixTool>>> {
  const attempts = options.attempts ?? 3
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await callMatrixTool(options)
    } catch (error) {
      lastError = error
      if (options.signal?.aborted === true) throw error
      const retryable = error instanceof MatrixToolError ? error.classification.retryable : false
      if (!retryable || attempt === attempts - 1) throw error
      await sleepFn(backoffMs * (attempt + 1))
    }
  }
  throw lastError
}

/**
 * Submit exactly once because a failed submit is terminal and generation is billed;
 * a retry would create a second charge, not resume the first task.
 */
async function submitVideoOnce(
  options: Parameters<typeof callMatrixTool>[0],
): Promise<Awaited<ReturnType<typeof callMatrixTool>>> {
  return callMatrixTool(options)
}

/** The agent host for one region, for resolving a relative upload URL. */
function agentHostFor(region: 'cn' | 'global'): string {
  return region === 'cn' ? 'https://agent.minimax.cn' : 'https://agent.minimax.io'
}

/** First of the candidate keys that holds a non-empty string. */
function firstStringField(body: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = matrixPayloadField(body, key)
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/**
 * Reject non-public URLs before connecting, so a compromised upstream response cannot become an SSRF reader.
 */
export async function assertPublicUrl(url: URL, what: string): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HarnessError(
      what + ' must be an http or https URL, got "' + url.protocol + '"',
      'MINIMAX_VIDEO_URL_INVALID',
    )
  }
  const addresses = await lookupHostAddresses(url.hostname).catch(() => [] as readonly string[])
  try {
    assertPublicFetchTarget(url.hostname, addresses)
  } catch (error) {
    throw new HarnessError(
      'refusing to fetch ' + what + ': ' + (error instanceof Error ? error.message : String(error)),
      'MINIMAX_VIDEO_BLOCKED_URL',
    )
  }
}

/** The one CDN host measured to work through the `url` key (upload probe section 4). */
export const MINIMAX_CDN_HOST = 'cdn.hailuoai.com'

/**
 * Additional MiniMax-owned host accepted for CDN URLs; only cdn.hailuoai.com was probe-confirmed.
 */
export const MINIMAX_CDN_HOST_SUFFIXES: readonly string[] = ['agent.minimax.']

/**
 * Third-party URLs are refused locally: the service would not fetch them even when reachable.
 * The refusal names the media argument, because one submit can carry thirteen of them.
 */
export function assertMinimaxCdnUrl(url: URL, what: string = 'the video URL'): void {
  const host = url.hostname.toLowerCase()
  const allowed = host === MINIMAX_CDN_HOST || MINIMAX_CDN_HOST_SUFFIXES.some(suffix => host.startsWith(suffix))
  if (allowed) return
  throw new HarnessError(
    'refusing ' + what + ': the URL ' + JSON.stringify(url.origin) + ' is not a MiniMax CDN address, because "'
    + host + '" is not one. '
    + 'The url field only works for MiniMax\'s own media: ' + MINIMAX_CDN_HOST + ' (what this route\'s upload '
    + 'path cites) or an ' + MINIMAX_CDN_HOST_SUFFIXES[0] + ' host. A third-party public URL is refused by the '
    + 'service itself - MEASURED, verbatim: "video_info.url could not be used as a media source" - and two of '
    + 'the three addresses that produced that sentence were confirmed fetchable by ordinary clients, so this is '
    + 'not a network problem on this side. Nothing was sent. Pass the absolute local path of the file '
    + 'instead: this route uploads a local file through get_upload_url and cites the cdn_url it gets back, '
    + 'which is exactly the host shape this check exempts - that is the supported way to have the service '
    + 'read media it does not already host.',
    'MINIMAX_VIDEO_URL_NOT_MINIMAX_CDN',
  )
}

/** One downloaded media file. */
interface DownloadedMedia {
  readonly data: Uint8Array
  readonly mediaType: string
}

/**
 * Download one video, behind the deployment's proxy-aware fetch AND the
 * address policy.
 */
async function downloadVideo(
  url: string,
  fetchFn: FetchLike,
  signal: AbortSignal | undefined,
  what: string,
): Promise<DownloadedMedia> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new HarnessError(what + ' is not a valid URL: ' + url, 'MINIMAX_VIDEO_URL_INVALID')
  }
  await assertPublicUrl(parsed, what)
  const response = await fetchFn(parsed.toString(), {
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new HarnessError(what + ' download failed (HTTP ' + response.status + ')', 'MINIMAX_VIDEO_DOWNLOAD_FAILED')
  }
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_GENERATED_VIDEO_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new HarnessError(
      what + ' is ' + humanBytes(declared) + ', above the ' + humanBytes(MAX_GENERATED_VIDEO_BYTES) + ' limit this route stores',
      'MINIMAX_VIDEO_TOO_LARGE',
    )
  }
  const data = new Uint8Array(await response.arrayBuffer())
  const headerType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  const mediaType = headerType.startsWith('video/') ? headerType : 'video/mp4'
  return { data, mediaType }
}

/** Media type for one path, or undefined when the container is not one this route sends. */
function mediaTypeForExtension(filePath: string): string | undefined {
  const map: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.avi': 'video/x-msvideo',
    '.mpeg': 'video/mpeg',
    '.mpg': 'video/mpg',
  }
  return map[path.extname(filePath).toLowerCase()]
}

/** How many leading bytes the container sniff reads. Enough for every magic below. */
export const VIDEO_CONTAINER_SNIFF_BYTES = 32

/** The video container one file's first bytes declare. */
export type VideoContainerKind = 'iso-bmff' | 'matroska' | 'avi' | 'mpeg-ps'

/**
 * Identify the container from leading bytes. The service has returned confident descriptions for
 * non-video filler, so this check must happen before bytes leave the machine.
 */
export function sniffVideoContainer(head: Uint8Array): VideoContainerKind | undefined {
  const ascii = (offset: number, length: number): string =>
    String.fromCharCode(...Array.from(head.subarray(offset, offset + length)))
  const startsWith = (signature: readonly number[]): boolean =>
    signature.every((byte, index) => head[index] === byte)

  if (head.length >= 8 && ascii(4, 4) === 'ftyp') return 'iso-bmff'
  if (startsWith([0x1a, 0x45, 0xdf, 0xa3])) return 'matroska'
  if (head.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'AVI ') return 'avi'
  if (startsWith([0x00, 0x00, 0x01, 0xba]) || startsWith([0x00, 0x00, 0x01, 0xb3])) return 'mpeg-ps'
  return undefined
}

/**
 * Peek only the leading bytes; reading the whole file just to reject it would defeat the size guard.
 */
async function readVideoHead(filePath: string): Promise<Uint8Array> {
  const handle = await fs.open(filePath, 'r')
  try {
    const buffer = new Uint8Array(VIDEO_CONTAINER_SNIFF_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, VIDEO_CONTAINER_SNIFF_BYTES, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/**
 * Check regular file, size and container before reading bytes into memory.
 * An oversized or non-video file is refused without uploading anything.
 */
async function readLocalVideo(
  input: string,
  limit: number,
  transport: MinimaxVideoTransport,
): Promise<{ data: Uint8Array; name: string; mediaType: string }> {
  if (!path.isAbsolute(input)) {
    throw new HarnessError(
      'video path must be absolute: ' + input + '. Pass an absolute path, or an http(s) URL.',
      'MINIMAX_VIDEO_PATH_NOT_ABSOLUTE',
    )
  }
  const stats = await fs.stat(input).catch(() => undefined)
  if (stats === undefined) {
    throw new HarnessError('video file not found: ' + input, 'MINIMAX_VIDEO_NOT_FOUND')
  }
  if (!stats.isFile()) {
    throw new HarnessError('video path is not a regular file: ' + input, 'MINIMAX_VIDEO_NOT_A_FILE')
  }
  if (stats.size > limit) {
    // Both sentences state the same three facts the caller needs - the size,
    // the cap, and that nothing left this process - because "too large" with no
    // number reads as an arbitrary refusal.
    throw new HarnessError(
      transport === 'upload'
        ? 'video is ' + humanBytes(stats.size) + ', above the ' + humanBytes(limit) + ' this route can upload. '
          + 'Nothing was uploaded and no request was made. The upload path reads the whole file into memory '
          + 'before it PUTs it, so this ceiling protects this process rather than the service (which accepts '
          + 'more), and it is the same number the download side applies. Send a shorter clip, or pass an '
          + 'http(s) URL the service can fetch itself.'
        : 'video is ' + humanBytes(stats.size) + ', above the ' + humanBytes(limit) + ' this route can send '
          + 'inline. Nothing was uploaded and no request was made. Inline base64 grows the bytes by 4/3 and this '
          + 'line caps a request body at ' + humanBytes(maxMessageBodyBytes()) + '. For a clip this size pass '
          + 'transport: "upload" — that path asks get_upload_url for a presigned PUT target and cites the '
          + 'cdn_url it returns instead of inlining the bytes.',
      'MINIMAX_VIDEO_TOO_LARGE',
    )
  }
  const mediaType = mediaTypeForExtension(input)
  if (mediaType === undefined) {
    throw new HarnessError(
      'unsupported video extension "' + path.extname(input) + '"; supported: .mp4 .m4v .webm .mov .avi .mpeg .mpg',
      'MINIMAX_VIDEO_TYPE_UNSUPPORTED',
    )
  }
  // Sniff the bytes, not the extension: the service has described 0x11 filler as a real video.
  const container = sniffVideoContainer(await readVideoHead(input))
  if (container === undefined) {
    throw new HarnessError(
      'refusing to send ' + input + ': its first ' + VIDEO_CONTAINER_SNIFF_BYTES + ' bytes are not the header of '
      + 'any known video container (an ISO BMFF "ftyp" box, a Matroska/WebM 1A 45 DF A3 signature, a RIFF "AVI " '
      + 'header, or an MPEG program stream 00 00 01 BA/B3), so this does not look like a video file at all. '
      + 'NOTHING WAS SENT and no request was made, so no description was produced. That matters: upstream answers '
      + 'success with an invented description for bytes it cannot decode, so sending this file would have returned '
      + 'a confident analysis of a video that does not exist. Check the path, or convert the file to mp4/webm/avi/mpeg.',
      'MINIMAX_VIDEO_NOT_A_CONTAINER',
    )
  }
  return { data: await fs.readFile(input), name: path.basename(input), mediaType }
}

/**
 * Temporary upload bucket required by the measured upload body; shared by video and image paths.
 */
export const MINIMAX_UPLOAD_CATEGORY = 'user_file_upload_tmp'

/**
 * One presigned upload: ask the broker, PUT the bytes, return the URL to cite.
 * @returns the `cdn_url` to cite in `video_info[0].url`.
 */
async function uploadLocalVideo(
  credential: MinimaxVideoCredential,
  options: {
    data: Uint8Array
    name: string
    mediaType: string
    fetchFn: FetchLike
    signal?: AbortSignal
    sleepFn: (ms: number) => Promise<void>
    backoffMs: number
  },
): Promise<string> {
  // Retried: reserving a URL is free and re-asking costs one request, unlike a
  // generation submit. See {@link callWithRetry}.
  const granted = await callWithRetry({
    region: credential.region,
    accessToken: credential.accessToken,
    tool: MATRIX_TOOL_GET_UPLOAD_URL,
    body: {
      filename: options.name,
      mime_type: options.mediaType,
      size_bytes: options.data.byteLength,
      // The fourth measured upload field; without it the body was a near miss.
      category: MINIMAX_UPLOAD_CATEGORY,
    },
    fetchFn: options.fetchFn,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }, options.sleepFn, options.backoffMs)

  const putTarget = firstStringField(granted.body, ['put_url'])
  const cdnUrl = firstStringField(granted.body, ['cdn_url'])
  if (putTarget === undefined || cdnUrl === undefined) {
    throw new HarnessError(
      'cannot upload ' + options.name + ': the media gateway answered ' + MATRIX_TOOL_GET_UPLOAD_URL
      + ' without a presigned PUT target and a citable URL. This route reads put_url and cdn_url, and the '
      + 'answer carried [' + Object.keys(granted.body).join(', ') + ']. Nothing was uploaded, so there is '
      + 'nothing to cite and no request that uses the media was made.',
      'MINIMAX_VIDEO_UPLOAD_FAILED',
    )
  }

  // The PUT target is upstream data, so it goes through the same public-address
  // gate as a download: a broker - or anything that has compromised its answer -
  // naming http://127.0.0.1/... must not turn this into a writer to this machine.
  const putUrl = new URL(putTarget, agentHostFor(credential.region))
  await assertPublicUrl(putUrl, 'the upload URL')
  const put = await options.fetchFn(putUrl.toString(), {
    method: 'PUT',
    // The broker echoes the content type it expects back in its own answer;
    // the local file's container is the fallback when it does not.
    headers: { 'content-type': firstStringField(granted.body, ['content_type']) ?? options.mediaType },
    body: options.data,
    redirect: 'error',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!put.ok) {
    await put.body?.cancel().catch(() => undefined)
    throw new HarnessError(
      'cannot upload ' + options.name + ': the presigned PUT to the address ' + MATRIX_TOOL_GET_UPLOAD_URL
      + ' returned was refused with HTTP ' + put.status + '. Nothing was stored, so there is no cdn_url to '
      + 'cite and no request that uses the media was made.',
      'MINIMAX_VIDEO_UPLOAD_FAILED',
    )
  }
  await put.body?.cancel().catch(() => undefined)
  return cdnUrl
}


/**
 * Service field names differ from argument names; prepareGenerationMedia already keys its
 * result by this column: inputImagePath -> input_image, last_frame,
 * reference_images/videos/audios respectively.
 */

/** One prepared media argument: the shape the service reads. */
export interface MinimaxMediaPayload {
  /** A cdn.hailuoai.com address - measured to be the only url shape read. */
  readonly url: string
  readonly mime_type: string
}

/** A prepared reference video: a media payload plus the length the service needs. */
export interface MinimaxVideoMediaPayload extends MinimaxMediaPayload {
  /** Seconds, from the container or from the caller. */
  readonly duration_seconds: number
}

/**
 * Maximum total reference media across images, videos and audios; per-set ceilings apply as well.
 */
export const MAX_REFERENCE_MEDIA_TOTAL = 12
/** Most reference images one submit may carry. */
export const MAX_REFERENCE_IMAGES = 9
/** Most reference videos one submit may carry. */
export const MAX_REFERENCE_VIDEOS = 3
/** Most reference audios one submit may carry. */
export const MAX_REFERENCE_AUDIOS = 3

/**
 * One second of slack between caller-stated and container-read duration; beyond that they describe different clips.
 */
export const MINIMAX_REFERENCE_DURATION_TOLERANCE_SECONDS = 1

/** One media kind's extensions, media types and byte ceiling. */
interface MediaKindRule {
  /** image, video or audio; used in the messages. */
  readonly kind: 'image' | 'video' | 'audio'
  /** Every extension this kind accepts (lower-case, leading dot). */
  readonly extensions: readonly string[]
  /** Extension -> media type, for the same set. */
  readonly mimeTypes: Readonly<Record<string, string>>
  /** Largest local file of this kind, in bytes. */
  readonly maxBytes: number
  /**
   * Narrower extension set for a specific model, notably Hailuo images.
   */
  readonly modelExtensions?: Readonly<Record<string, readonly string[]>>
}

/** Image rule: .jpg .jpeg .png .webp .heic .heif, at most 30 MiB. */
const IMAGE_RULE: MediaKindRule = {
  kind: 'image',
  extensions: ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'],
  mimeTypes: {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
  },
  maxBytes: 30 * 1024 * 1024,
  modelExtensions: { 'MiniMax-Hailuo-2.3': ['.jpg', '.png', '.webp'] },
}

/** Video rule: .mp4 .mov, at most 50 MiB. */
const VIDEO_RULE: MediaKindRule = {
  kind: 'video',
  extensions: ['.mp4', '.mov'],
  mimeTypes: { '.mp4': 'video/mp4', '.mov': 'video/quicktime' },
  maxBytes: 50 * 1024 * 1024,
}

/** Audio rule: .wav .mp3, at most 15 MiB. */
const AUDIO_RULE: MediaKindRule = {
  kind: 'audio',
  extensions: ['.wav', '.mp3'],
  mimeTypes: { '.wav': 'audio/wav', '.mp3': 'audio/mpeg' },
  maxBytes: 15 * 1024 * 1024,
}

/**
 * Everything one media preparation needs; clocks and backoff are injected so tests do not sleep.
 */
export interface MinimaxMediaPrepareContext {
  readonly credential: MinimaxVideoCredential
  readonly fetchFn: FetchLike
  readonly sleepFn: (ms: number) => Promise<void>
  readonly backoffMs: number
  readonly signal?: AbortSignal
  /** The model the submit names, which can narrow the legal extension set. */
  readonly model?: MinimaxVideoModel
}

/** The media arguments one generation call may carry, as the caller typed them. */
export interface MinimaxGenerationMediaInput {
  readonly inputImagePath?: string
  readonly lastFrameImagePath?: string
  readonly referenceImagePaths?: readonly string[]
  readonly referenceVideoPaths?: readonly string[]
  readonly referenceVideoDurationSeconds?: readonly number[]
  readonly referenceAudioPaths?: readonly string[]
}

/**
 * Prepared media keyed by service field names, plus the booleans the ratio rule branches on.
 */
export interface MinimaxGenerationMedia {
  readonly input_image?: MinimaxMediaPayload
  readonly last_frame_image?: MinimaxMediaPayload
  readonly reference_images?: readonly MinimaxMediaPayload[]
  readonly reference_videos?: readonly MinimaxVideoMediaPayload[]
  readonly reference_audios?: readonly MinimaxMediaPayload[]
  /** True when a first and/or last frame image was prepared. */
  readonly hasKeyframes: boolean
  /** True when at least one reference image, video or audio was prepared. */
  readonly hasReferences: boolean
}

/**
 * Hailuo-2.3 accepts no reference sets or last frame; both H3 models do.
 */
export function minimaxModelSupportsReferenceMedia(model: string): boolean {
  return model === 'MiniMax-H3' || model === 'MiniMax-H3-Max'
}

/** The extensions one model accepts for one media kind. */
function extensionsFor(rule: MediaKindRule, model: string | undefined): readonly string[] {
  const narrowed = model === undefined ? undefined : rule.modelExtensions?.[model]
  return narrowed ?? rule.extensions
}

/**
 * Path portion of a URL (not the whole string, whose query would corrupt `extname`).
 */
function extensionSourceOf(pathOrUrl: string): string {
  return /^https?:\/\//i.test(pathOrUrl) ? new URL(pathOrUrl).pathname : pathOrUrl
}

/** The media type for one path or URL, or undefined when its extension is not accepted. */
function mediaTypeForMedia(
  pathOrUrl: string,
  rule: MediaKindRule,
  model: string | undefined,
): string | undefined {
  const extension = path.extname(extensionSourceOf(pathOrUrl)).toLowerCase()
  if (!extensionsFor(rule, model).includes(extension)) return undefined
  return rule.mimeTypes[extension]
}

/** A length rounded the way seconds are reported, without float noise. */
export function normalizeDurationSeconds(seconds: number): number {
  return Math.round(seconds * 1000) / 1000
}

/**
 * Reject an unsupported extension or oversized local file, naming the media argument.
 */
function assertMediaFileAcceptable(
  filePath: string,
  fieldName: string,
  rule: MediaKindRule,
  stats: { readonly size: number },
  model: string | undefined,
): string {
  const accepted = extensionsFor(rule, model)
  const extension = path.extname(filePath).toLowerCase()
  if (!accepted.includes(extension)) {
    throw new HarnessError(
      fieldName + ' must be a ' + rule.kind + ' file with one of these extensions: ' + accepted.join(' ')
      + ', got ' + JSON.stringify(extension === '' ? path.basename(filePath) : extension) + ' for '
      + JSON.stringify(filePath) + '.'
      + (accepted.length < rule.extensions.length
        ? ' This model accepts a NARROWER set than the route does (' + rule.extensions.join(' ') + '), so the '
          + 'extension was refused for the model rather than for the tool.'
        : '')
      + ' Nothing was uploaded and no request was made.',
      'MINIMAX_VIDEO_MEDIA_TYPE_UNSUPPORTED',
    )
  }
  if (stats.size > rule.maxBytes) {
    throw new HarnessError(
      fieldName + ' (' + path.basename(filePath) + ') is ' + humanBytes(stats.size) + ', above the '
      + humanBytes(rule.maxBytes) + ' this route can upload for a ' + rule.kind + '. Nothing was uploaded and no '
      + 'request was made. Send a smaller file, or, where the service accepts one, a MiniMax CDN URL it can '
      + 'fetch itself.',
      'MINIMAX_VIDEO_MEDIA_TOO_LARGE',
    )
  }
  return rule.mimeTypes[extension] as string
}

/**
 * Prepare one generation media argument: upload a local file, pass a MiniMax CDN URL,
 * or refuse any other remote URL. These inputs are never inlined.
 */
async function prepareMediaInput(
  pathOrUrl: string,
  fieldName: string,
  rule: MediaKindRule,
  context: MinimaxMediaPrepareContext,
  options: {
    /**
     * Validate the container before upload, so a bad reference costs no request.
     */
    readonly beforeUpload?: (filePath: string) => Promise<void>
  } = {},
): Promise<MinimaxMediaPayload> {
  const source = pathOrUrl.trim()
  if (source === '') {
    throw new HarnessError(
      fieldName + ' is empty. Give an absolute path to a local ' + rule.kind + ' file, or an http(s) URL on '
      + MINIMAX_CDN_HOST + '.',
      'MINIMAX_VIDEO_MEDIA_EMPTY',
    )
  }

  if (/^https?:\/\//i.test(source)) {
    let parsed: URL
    try {
      parsed = new URL(source)
    } catch {
      throw new HarnessError(
        fieldName + ' is not a valid URL: ' + JSON.stringify(source),
        'MINIMAX_VIDEO_URL_INVALID',
      )
    }
    // Named argument, because there may be thirteen of them.
    assertMinimaxCdnUrl(parsed, fieldName)
    await assertPublicUrl(parsed, fieldName)
    const declared = mediaTypeForMedia(parsed.toString(), rule, context.model)
    if (declared === undefined) {
      const accepted = extensionsFor(rule, context.model)
      throw new HarnessError(
        fieldName + ' must point at a file with one of these extensions: ' + accepted.join(' ') + ', got '
        + JSON.stringify(path.extname(parsed.pathname)) + ' for ' + JSON.stringify(source) + '.'
        + (accepted.length < rule.extensions.length
          ? ' This model accepts a NARROWER set than the route does (' + rule.extensions.join(' ') + '), so the '
            + 'extension was refused for the model rather than for the tool.'
          : '')
        + ' The extension is read from the URL path, before any query string. Nothing was sent.',
        'MINIMAX_VIDEO_MEDIA_TYPE_UNSUPPORTED',
      )
    }
    return { url: parsed.toString(), mime_type: declared }
  }

  if (!path.isAbsolute(source)) {
    throw new HarnessError(
      fieldName + ' must be an absolute path or an http(s) URL: ' + JSON.stringify(source) + '. A relative '
      + 'path is resolved against whatever directory the tool happened to run in, which is not necessarily the '
      + 'file the caller meant.',
      'MINIMAX_VIDEO_PATH_NOT_ABSOLUTE',
    )
  }
  const stats = await fs.stat(source).catch(() => undefined)
  if (stats === undefined || !stats.isFile()) {
    throw new HarnessError(
      fieldName + ' is not a file: ' + JSON.stringify(source) + '. Nothing was uploaded and no request was made.',
      'MINIMAX_VIDEO_MEDIA_NOT_FOUND',
    )
  }
  // Extension and size first: both are refusals that must cost no request.
  const mimeType = assertMediaFileAcceptable(source, fieldName, rule, stats, context.model)
  // Then anything else the caller must prove, still before a byte is read.
  if (options.beforeUpload !== undefined) await options.beforeUpload(source)
  const data = await fs.readFile(source)
  const url = await uploadLocalVideo(context.credential, {
    data,
    name: path.basename(source),
    mediaType: mimeType,
    fetchFn: context.fetchFn,
    sleepFn: context.sleepFn,
    backoffMs: context.backoffMs,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  })
  return { url, mime_type: mimeType }
}

/**
 * Prepare an image argument and return its URL and media type.
 */
export async function prepareImageInput(
  pathOrUrl: string,
  fieldName: string,
  context: MinimaxMediaPrepareContext,
): Promise<MinimaxMediaPayload> {
  return prepareMediaInput(pathOrUrl, fieldName, IMAGE_RULE, context)
}

/**
 * Prepare an audio argument and return its URL and media type.
 */
export async function prepareAudioInput(
  pathOrUrl: string,
  fieldName: string,
  context: MinimaxMediaPrepareContext,
): Promise<MinimaxMediaPayload> {
  return prepareMediaInput(pathOrUrl, fieldName, AUDIO_RULE, context)
}

/**
 * The caller duration wins over the container duration, but a difference beyond tolerance is refused
 * instead of silently sending a length the user did not expect.
 */
export function reconcileReferenceVideoDurationSeconds(
  fieldName: string,
  measured: number,
  given: number | undefined,
): number {
  const fromContainer = normalizeDurationSeconds(measured)
  if (given === undefined) return fromContainer
  if (typeof given !== 'number' || !Number.isFinite(given) || given <= 0) {
    throw new HarnessError(
      fieldName + ' must be a positive number of seconds, got ' + JSON.stringify(given)
      + '. Omit it for a local file - the length is read from the container - and give it only for a URL.',
      'MINIMAX_VIDEO_REFERENCE_DURATION_INVALID',
    )
  }
  if (Math.abs(given - fromContainer) > MINIMAX_REFERENCE_DURATION_TOLERANCE_SECONDS) {
    throw new HarnessError(
      fieldName + ' was given as ' + given + ' s, but the file itself says ' + fromContainer + ' s (an ISO BMFF '
      + 'mvhd duration). Those describe different clips, so neither was sent. Give the length that matches the '
      + 'file, or pass the trimmed file so the two agree. A difference of up to '
      + MINIMAX_REFERENCE_DURATION_TOLERANCE_SECONDS + ' s is treated as rounding and allowed.',
      'MINIMAX_VIDEO_REFERENCE_DURATION_MISMATCH',
    )
  }
  return given
}

/**
 * Local reference videos get duration from the container; remote URLs require the caller to state it.
 */
export async function prepareVideoInput(
  pathOrUrl: string,
  fieldName: string,
  durationSeconds: number | undefined,
  context: MinimaxMediaPrepareContext,
): Promise<MinimaxVideoMediaPayload> {
  const source = pathOrUrl.trim()
  const remote = /^https?:\/\//i.test(source)

  /** Read the length out of the container, with this argument named in the refusal. */
  const measure = async (filePath: string): Promise<number> => {
    try {
      return await readIsoBmffDurationSeconds(filePath)
    } catch (error) {
      // The reader's own code travels: it is already the specific one
      // (not ISO BMFF, no mvhd, unreadable mvhd) a caller can act on.
      if (error instanceof IsoBmffDurationError) {
        throw new HarnessError('cannot prepare ' + fieldName + ' (' + filePath + '): ' + error.message, error.code)
      }
      throw error
    }
  }

  if (remote) {
    if (durationSeconds === undefined || durationSeconds === null) {
      throw new HarnessError(
        fieldName + ' is a public URL, so its length cannot be read here: this route does not download a '
        + 'reference clip to measure it, and the service does not either. Add the clip length in seconds beside '
        + 'it, in referenceVideoDurationSeconds, in the same order as referenceVideoPaths. Nothing was submitted.',
        'MINIMAX_VIDEO_REFERENCE_DURATION_REQUIRED',
      )
    }
    return {
      ...await prepareMediaInput(source, fieldName, VIDEO_RULE, context),
      duration_seconds: durationSeconds,
    }
  }

  // MEASURED BEFORE THE UPLOAD, not after: a file whose container states no
  // length is refused here, so it never costs a byte read or an upload request,
  // and the failure names the container instead of whatever the broker said.
  let measured = 0
  const payload = await prepareMediaInput(source, fieldName, VIDEO_RULE, context, {
    beforeUpload: async (filePath) => {
      measured = await measure(filePath)
    },
  })
  return {
    ...payload,
    duration_seconds: reconcileReferenceVideoDurationSeconds(fieldName, measured, durationSeconds),
  }
}

/** Trim a caller's list, dropping blank entries. */
function cleanList(values: readonly string[] | undefined): string[] {
  if (values === undefined) return []
  return values.map(value => value.trim()).filter(value => value !== '')
}

/**
 * Reject an over-limit media collection with the set name, count and limit.
 */
function assertCollectionSize(fieldName: string, label: string, count: number, limit: number): void {
  if (count <= limit) return
  throw new HarnessError(
    fieldName + ' carries ' + count + ' ' + label + ', which is ' + (count - limit) + ' over the limit of '
    + limit + '. Nothing was submitted. Remove ' + (count - limit) + ' and retry.',
    'MINIMAX_VIDEO_REFERENCE_LIMIT',
  )
}

/**
 * Prepare all generation media, running free checks (model support, counts) before any upload.
 */
export async function prepareGenerationMedia(
  input: MinimaxGenerationMediaInput,
  model: MinimaxVideoModel,
  context: MinimaxMediaPrepareContext,
): Promise<MinimaxGenerationMedia> {
  const images = cleanList(input.referenceImagePaths)
  const videos = cleanList(input.referenceVideoPaths)
  const audios = cleanList(input.referenceAudioPaths)
  const firstFrame = input.inputImagePath?.trim() ?? ''
  const lastFrame = input.lastFrameImagePath?.trim() ?? ''
  const durations = input.referenceVideoDurationSeconds ?? []
  const hasReferences = images.length > 0 || videos.length > 0 || audios.length > 0

  // Reject unsupported reference media before reading or uploading anything.
  if (!minimaxModelSupportsReferenceMedia(model)) {
    if (hasReferences) {
      const carried = [
        images.length === 0 ? '' : images.length + ' reference image(s)',
        videos.length === 0 ? '' : videos.length + ' reference video(s)',
        audios.length === 0 ? '' : audios.length + ' reference audio(s)',
      ].filter(part => part !== '').join(', ')
      throw new HarnessError(
        model + ' does not accept reference media, and this call carries ' + carried
        + '. It takes a first frame, or the legacy subject reference type, and nothing else. Nothing was '
        + 'submitted. Remove referenceImagePaths / referenceVideoPaths / referenceAudioPaths, or switch to '
        + 'MiniMax-H3, which accepts them.',
        'MINIMAX_VIDEO_REFERENCES_UNSUPPORTED',
      )
    }
    if (lastFrame !== '') {
      throw new HarnessError(
        model + ' does not accept lastFrameImagePath: it supports first_frame (or the legacy subject reference '
        + 'type) and nothing else, so a last frame cannot be honoured. Nothing was submitted. Drop '
        + 'lastFrameImagePath, or switch to MiniMax-H3 and pass both frames there.',
        'MINIMAX_VIDEO_LAST_FRAME_UNSUPPORTED',
      )
    }
  }

  // THE COUNTS, also before anything is read or uploaded.
  assertCollectionSize('referenceImagePaths', 'reference image(s)', images.length, MAX_REFERENCE_IMAGES)
  assertCollectionSize('referenceVideoPaths', 'reference video(s)', videos.length, MAX_REFERENCE_VIDEOS)
  assertCollectionSize('referenceAudioPaths', 'reference audio(s)', audios.length, MAX_REFERENCE_AUDIOS)
  const total = images.length + videos.length + audios.length
  if (total > MAX_REFERENCE_MEDIA_TOTAL) {
    throw new HarnessError(
      'this call carries ' + total + ' reference media item(s) (' + images.length + ' image(s), ' + videos.length
      + ' video(s), ' + audios.length + ' audio(s)), which is ' + (total - MAX_REFERENCE_MEDIA_TOTAL)
      + ' over the combined limit of ' + MAX_REFERENCE_MEDIA_TOTAL + '. Nothing was submitted. The per-set limits '
      + 'are also enforced (' + MAX_REFERENCE_IMAGES + ' images, ' + MAX_REFERENCE_VIDEOS + ' videos, '
      + MAX_REFERENCE_AUDIOS + ' audios), so a call can pass those and still be over this one.',
      'MINIMAX_VIDEO_REFERENCE_LIMIT',
    )
  }
  // The duration array is POSITIONAL beside the video list (spec section 1), so a
  // length disagreement would pair every item after the first mismatch with the
  // wrong clip.
  if (durations.length !== 0 && durations.length !== videos.length) {
    throw new HarnessError(
      'referenceVideoDurationSeconds has ' + durations.length + ' entr'
      + (durations.length === 1 ? 'y' : 'ies') + ' but referenceVideoPaths has ' + videos.length + ', and the two '
      + 'are matched by POSITION. Nothing was submitted. Give one length per video, in the same order, or omit '
      + 'the array entirely when every video is a local file, whose length is then read from the container.',
      'MINIMAX_VIDEO_REFERENCE_DURATION_INVALID',
    )
  }

  const prepared: {
    input_image?: MinimaxMediaPayload
    last_frame_image?: MinimaxMediaPayload
    reference_images?: MinimaxMediaPayload[]
    reference_videos?: MinimaxVideoMediaPayload[]
    reference_audios?: MinimaxMediaPayload[]
  } = {}

  // The first frame is input_image on the wire, never input_image_path.
  if (firstFrame !== '') {
    prepared.input_image = await prepareImageInput(firstFrame, 'inputImagePath', context)
  }
  if (lastFrame !== '') {
    prepared.last_frame_image = await prepareImageInput(lastFrame, 'lastFrameImagePath', context)
  }
  if (images.length > 0) {
    const list: MinimaxMediaPayload[] = []
    for (const [index, item] of images.entries()) {
      list.push(await prepareImageInput(item, 'referenceImagePaths[' + index + ']', context))
    }
    prepared.reference_images = list
  }
  if (videos.length > 0) {
    const list: MinimaxVideoMediaPayload[] = []
    for (const [index, item] of videos.entries()) {
      list.push(await prepareVideoInput(item, 'referenceVideoPaths[' + index + ']', durations[index], context))
    }
    prepared.reference_videos = list
  }
  if (audios.length > 0) {
    const list: MinimaxMediaPayload[] = []
    for (const [index, item] of audios.entries()) {
      list.push(await prepareAudioInput(item, 'referenceAudioPaths[' + index + ']', context))
    }
    prepared.reference_audios = list
  }

  return {
    ...prepared,
    hasKeyframes: prepared.input_image !== undefined || prepared.last_frame_image !== undefined,
    hasReferences,
  }
}

/**
 * Task status is top-level: `status`, `video_url` and `duration` in seconds.
 * `video_url` appears only after the task settles.
 */
function taskStatusOf(body: Record<string, unknown>): { status: string; videoUrl?: string; duration?: number } {
  const status = matrixPayloadField(body, 'status')
  const videoUrl = matrixPayloadField(body, 'video_url')
  const duration = matrixPayloadField(body, 'duration')
  return {
    status: typeof status === 'string' ? status.trim().toLowerCase() : '',
    ...(typeof videoUrl === 'string' && videoUrl.trim() !== '' ? { videoUrl: videoUrl.trim() } : {}),
    ...(typeof duration === 'number' && Number.isFinite(duration) ? { duration } : {}),
  }
}

/** One `results[]` entry of a videos_understand answer, as measured. */
interface UnderstandResult {
  /** Whether the model actually read the clip. NOT the whole verdict, see below. */
  readonly success: boolean | undefined
  /** The answer; empty when the entry failed. */
  readonly description: string
  /** Why it failed; empty when it did not. */
  readonly error: string
  /**
   * Service byte receipt (`inline:<N>B` or a URL); a mismatched inline count proves truncated bytes.
   */
  readonly source: string
}

/**
 * Extract the byte count from an `inline:<N>B` source; URLs carry none.
 */
export function inlineSourceBytes(source: string): number | undefined {
  const match = /^inline:(\d+)B$/i.exec(source.trim())
  return match === null ? undefined : Number(match[1])
}

/**
 * Sentences that mean the model saw no video; bilingual because answers follow the prompt language.
 * Covers both contracted and uncontracted “did not”.
 */
const NO_VIDEO_VIEWED = /没有上传|上传视频|无法看到|没有附上|no video|didn'?t (see|upload|attach)|did not (see|upload|attach)|not (able to|saw)|no (video|content) (was )?(attached|provided)/i

/**
 * Whether this text says the video was never seen.
 */
export function declaresNoVideoViewed(text: string): boolean {
  return text !== '' && NO_VIDEO_VIEWED.test(text)
}

/**
 * The verdict is `results[0].success`, text is `description`, error is `error`; HTTP 200 and base_resp can both lie.
 * A missing success is not false, and `source` carries the byte receipt.
 */
function understandResultOf(body: Record<string, unknown>): UnderstandResult | undefined {
  const results = matrixPayloadField(body, 'results')
  if (!Array.isArray(results) || results.length === 0) return undefined
  const first: unknown = results[0]
  if (typeof first !== 'object' || first === null) return undefined
  const entry = first as Record<string, unknown>
  const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  return {
    success: typeof entry.success === 'boolean' ? entry.success : undefined,
    description: textOf(entry.description),
    error: textOf(entry.error),
    source: textOf(entry.source),
  }
}

/**
 * Build the video-understanding tool.
 */
export function createMinimaxUnderstandVideoTool(ctx: Context, options: MinimaxVideoToolOptions) {
  const fetchFn = options.fetchFn ?? fetch
  const backoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS
  const sleepFn = (ms: number): Promise<void> => sleep(ms)
  void ctx
  return defineTool({
    name: MINIMAX_UNDERSTAND_VIDEO_TOOL_NAME,
    description:
      "Describe or answer questions about a video using MiniMax Code's videos_understand tool. A video "
      + 'dropped into the composer is already sent to a video-capable model; use this tool for a path or URL '
      + 'that is not attached, or when the selected model cannot accept video. Pass an '
      + 'absolute local path, or an http(s) URL on MiniMax\'s own CDN (cdn.hailuoai.com, as returned by this '
      + "route's upload path); a third-party public URL is refused locally because the service will not fetch "
      + 'it. A local file is READ HERE and sent to the service as base64 inside the request - the one form a '
      + 'live probe proved this endpoint accepts - so nothing is uploaded by default and files up to '
      + Math.round(MAX_INLINE_VIDEO_BYTES / (1024 * 1024)) + ' MB work. The file must really be a video: its '
      + 'first bytes are checked against the mp4/mov, webm, avi and mpeg container headers before anything is '
      + 'sent, and a file that is none of them is refused rather than described. The model reads the clip on '
      + 'the server rather than in this conversation. The answer is text; no file is produced. '
      + 'WHAT A SUCCESS MEANS: only that the video was fetched and consumed - NOT that the description is '
      + 'accurate. MEASURED: bytes no decoder could read (1 MiB of 0x11 filler) came back with success and a '
      + 'confident, invented description, so treat the text as a model answer about the clip, not as a '
      + 'verified account of its contents. This route fails loudly on the two cases it can detect instead: the '
      + "service's own byte count disagreeing with what was sent, and the model saying it never saw a video. "
      + 'Only available on the minimax-code provider.',
    parameters: {
      source: {
        type: 'string',
        required: true,
        description: 'Absolute local file path of the video, or an http(s) URL on MiniMax\'s own CDN '
          + '(cdn.hailuoai.com). A third-party public URL is refused by the service itself - measured sentence: '
          + '"video_info.url could not be used as a media source" - so it is refused here too; download the clip '
          + 'and pass its local path instead.',
      },
      prompt: {
        type: 'string',
        description: 'What to ask about the video. Defaults to a general description request.',
      },
      transport: {
        type: 'string',
        enum: [...MINIMAX_VIDEO_TRANSPORTS],
        description: 'How a LOCAL file reaches the service. "inline" (default) sends the bytes as base64 '
          + 'inside the request itself. "upload" reserves a presigned URL, PUTs the file to it, and cites the '
          + 'cdn_url it returns; that path is measured end to end and is needed above the inline size limit, '
          + 'up to ' + Math.round(MAX_UPLOAD_VIDEO_BYTES / (1024 * 1024)) + ' MB. Both forms are read by the '
          + 'server-side model, and on either one the description it returns can disagree with what the clip '
          + 'actually shows: a successful call means the video was fetched and consumed, NOT that the account '
          + 'of it is accurate. A http(s) URL source ignores this argument.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          source: { type: 'string', required: true },
          mediaType: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          analysis: { type: 'string', required: true },
        },
      },
      render: (_args, value): ContentBlock[] => {
        const output = value as unknown as { source: string; mediaType: string; bytes: number; analysis: string }
        return [{
          type: 'text',
          text: 'Video ' + output.source + ' (' + output.mediaType + ', ' + humanBytes(output.bytes) + '):'
            + String.fromCharCode(10, 10) + output.analysis,
        }]
      },
    },
    timeoutMs: 5 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({
      card: 'generic',
      kind: 'other',
      title: 'Understand video',
      rawInput: args,
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result.isError ? 'Video understanding failed' : 'Video understood',
      content: result.content,
    }),
    async execute(args, exec) {
      const source = args.source.trim()
      if (source === '') {
        throw new HarnessError('video source cannot be empty', 'MINIMAX_VIDEO_SOURCE_EMPTY')
      }
      // Refused before any byte is read or any request is spent.
      assertMinimaxRoute(exec, 'understand ' + JSON.stringify(source))
      const credential = await acquireCredential(options.pool, fetchFn)
      const prompt = typeof args.prompt === 'string' && args.prompt.trim() !== ''
        ? args.prompt.trim()
        : DEFAULT_UNDERSTAND_PROMPT

      const isUrl = /^https?:\/\//i.test(source)
      /**
       * Local files are sent as base64 `data`, the only measured working form; the service cannot read local paths.
       */
      let media: Record<string, unknown>
      let mediaType: string
      let bytes: number
      if (isUrl) {
        /**
         * Only MiniMax CDN URLs pass through; three reachable third-party URLs were refused by the service.
         */
        const parsed = new URL(source)
        assertMinimaxCdnUrl(parsed)
        await assertPublicUrl(parsed, 'the video URL')
        media = { url: parsed.toString(), prompt }
        mediaType = mediaTypeForExtension(parsed.pathname) ?? 'video/mp4'
        bytes = 0
      } else {
        const transport: MinimaxVideoTransport = args.transport === 'upload' ? 'upload' : 'inline'
        // One cap per transport: inline is limited by base64 body growth, upload by whole-file memory.
        const limit = transport === 'inline' ? inlineVideoByteBudget() : MAX_UPLOAD_VIDEO_BYTES
        const local = await readLocalVideo(source, limit, transport)
        mediaType = local.mediaType
        bytes = local.data.byteLength
        if (transport === 'upload') {
          const cdnUrl = await uploadLocalVideo(credential, {
            data: local.data,
            name: local.name,
            mediaType: local.mediaType,
            fetchFn,
            sleepFn,
            backoffMs,
            ...(exec.signal === undefined ? {} : { signal: exec.signal }),
          })
          media = { url: cdnUrl, prompt }
        } else {
          media = { data: Buffer.from(local.data).toString('base64'), prompt }
        }
      }

      const response = await callWithRetry({
        region: credential.region,
        accessToken: credential.accessToken,
        tool: MATRIX_TOOL_VIDEOS_UNDERSTAND,
        // Measured request envelope; mime_type is not part of the successful call.
        body: { video_info: [media] },
        fetchFn,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      }, sleepFn, backoffMs)

      const result = understandResultOf(response.body)
      // Cross-check the inline byte receipt; a mismatch means the clip arrived truncated, whatever success says.
      const receivedBytes = result === undefined ? undefined : inlineSourceBytes(result.source)
      if (result !== undefined && result.success !== false && receivedBytes !== undefined && receivedBytes !== bytes) {
        throw new HarnessError(
          PROVIDER_NAME + ' received ' + receivedBytes + ' byte(s) of the video but this route sent ' + bytes
          + ' byte(s) (' + JSON.stringify(source) + '). The service reports what it kept in results[0].source '
          + '("' + result.source + '"), so the clip did not arrive whole and any description beside it would '
          + 'describe the truncated bytes, not the file. Nothing was retried.',
          'MINIMAX_VIDEO_BYTES_MISMATCH',
        )
      }
      // FAILURE IS `results[0].success`, and nothing else. An entry that says
      // false read nothing, whatever its description holds, so the service's
      // own sentence travels into the error instead of being rendered as an
      // analysis.
      if (result !== undefined && result.success === false) {
        // Both fields travel into the message: the probe's failing calls put
        // their reason in `error` and left `description` empty, but a body
        // that fills `description` with the complaint instead must not be
        // reported as "no reason given".
        const reason = [result.description, result.error].filter(part => part !== '').join(' ')
        throw new HarnessError(
          PROVIDER_NAME + ' could not read the video ' + JSON.stringify(source) + ' via '
          + MATRIX_TOOL_VIDEOS_UNDERSTAND + ': ' + (reason === '' ? 'no reason given' : reason),
          'MINIMAX_VIDEO_UNDERSTAND_FAILED',
        )
      }
      // The model saying it saw no video is a failure even when success is true.
      const seenText = [result?.description ?? '', result?.error ?? ''].filter(part => part !== '').join(' ')
      if (declaresNoVideoViewed(seenText)) {
        throw new HarnessError(
          PROVIDER_NAME + ' did not see a video in ' + JSON.stringify(source) + '. The service said so itself, in '
          + 'the description it returned: ' + JSON.stringify(seenText.slice(0, 500)) + '. This is reported as a '
          + 'failure rather than as an answer because it is the model stating that no video reached it - upstream '
          + 'returns exactly this sentence when the bytes it was handed could not be read as a video. Check that '
          + 'the file plays, or convert it to mp4/webm/avi/mpeg and retry.',
          'MINIMAX_VIDEO_NOT_DECODED',
        )
      }
      const analysis = result?.description ?? ''
      if (analysis === '') {
        throw new HarnessError(
          PROVIDER_NAME + ' answered ' + MATRIX_TOOL_VIDEOS_UNDERSTAND + ' without a description. Keys present: ['
          + Object.keys(response.body).join(', ') + '].',
          'MINIMAX_VIDEO_EMPTY_ANALYSIS',
        )
      }
      return { source, mediaType, bytes, analysis }
    },
  })
}

/**
 * Build the video-generation tool.
 */

/**
 * Session id participates in the submission guard: identical arguments in different sessions are different requests.
 */
function submissionSessionId(exec: { readonly agent?: unknown }): string | undefined {
  const agent = exec.agent as {
    id?: unknown
    session?: { id?: unknown }
  } | undefined
  if (agent === undefined) return undefined
  if (typeof agent.id === 'string' && agent.id !== '') return agent.id
  if (typeof agent.session?.id === 'string' && agent.session.id !== '') return agent.session.id
  return undefined
}

/**
 * Turn id keys the guard; without one, the call id stands in to prevent duplicates at the cost of over-refusing repeats.
 */
function submissionTurnId(exec: { readonly agent?: unknown; readonly rootCallId?: unknown; readonly callId?: unknown }): string | undefined {
  const agent = exec.agent as { turn?: unknown } | undefined
  if (agent !== undefined && typeof agent.turn === 'number') return String(agent.turn)
  if (typeof exec.rootCallId === 'string' && exec.rootCallId !== '') return exec.rootCallId
  if (typeof exec.callId === 'string' && exec.callId !== '') return exec.callId
  return undefined
}

export function createMinimaxGenerateVideoTool(ctx: Context, options: MinimaxVideoToolOptions) {
  const fetchFn = options.fetchFn ?? fetch
  const pollIntervalMs = options.pollIntervalMs ?? VIDEO_POLL_INTERVAL_MS
  const budgetMs = options.generationBudgetMs ?? VIDEO_GENERATION_BUDGET_MS
  const now = options.now ?? ((): number => Date.now())
  const backoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS
  const sleepFn = (ms: number): Promise<void> => sleep(ms)
  return defineTool({
    name: MINIMAX_GENERATE_VIDEO_TOOL_NAME,
    description:
      'Generate a video from a text prompt with MiniMax Code (MiniMax-H3, MiniMax-H3-Max or '
      + 'MiniMax-Hailuo-2.3). The task is submitted, polled until it succeeds, and the finished clip is '
      + "downloaded into this session's workspace so the preview panel can play it. Generation is billed and "
      + 'takes minutes; the call returns once the file exists. A failed submit is NOT re-sent: the attempt is '
      + 'terminal for that request, and generation is billed, so report the error instead of retrying. Only '
      + 'available on the minimax-code provider.'
      // Per-model limits: H3 4-15 s / 768P-2K; H3-Max 5-15 s / 480P-768P; Hailuo 6 or 10 s / 768P-1080P.
      + ' Supported parameters: prompt, model (MiniMax-H3, MiniMax-H3-Max or MiniMax-Hailuo-2.3), '
      + 'resolution and durationSeconds. durationSeconds must be 4-15 for MiniMax-H3, 5-15 for '
      + 'MiniMax-H3-Max, and exactly 6 or 10 for MiniMax-Hailuo-2.3. resolution must be 768P or 2K for '
      + 'MiniMax-H3, 480P or 768P for MiniMax-H3-Max, and 768P or 1080P for MiniMax-Hailuo-2.3 - each '
      + 'model has its OWN set and the three differ; the spelling is case-sensitive, so "768p" is refused. '
      + 'A generation may also carry INPUT MEDIA, which is what makes it more than a text-to-video call: '
      + 'inputImagePath is the first frame (or the last frame when referenceType says so), '
      + 'lastFrameImagePath adds an ending frame, referenceImagePaths adds up to 9 reference images, '
      + 'referenceVideoPaths up to 3 reference videos and referenceAudioPaths up to 3 reference audio '
      + 'files. Those reference collections exist for MiniMax-H3 only; MiniMax-Hailuo-2.3 takes a first '
      + 'frame but no reference set and no last frame. ratio picks the shape of the clip and is REWRITTEN '
      + 'before it is sent: a frame forces adaptive, reference media default to adaptive, and a text-only '
      + 'generation defaults to 16:9 - so adaptive is not allowed for a text-only generation. '
      + 'aigcWatermark asks for the AIGC watermark (MiniMax-H3). Media paths are local files or URLs on '
      + 'MiniMax own CDN; local files are uploaded before the submit, and a third-party public URL is refused '
      + 'because the service refuses it too. A reference video given as a public URL needs its length in '
      + 'referenceVideoDurationSeconds, in the same order as the videos.',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'Text description of the video to generate.',
      },
      model: {
        type: 'string',
        // ALL THREE models the service recognises. MiniMax-H3-Max is not a
        // guess: the service's own duration rule names it (docs/
        // minimax-video-free-checks.md section 2.1).
        enum: [...MINIMAX_VIDEO_MODELS],
        description: 'Video model: MiniMax-H3 (default), MiniMax-H3-Max, or MiniMax-Hailuo-2.3. '
          + 'The model decides which durations and resolutions are legal.',
      },
      resolution: {
        type: 'string',
        // The schema can expose only one enum, so this is a union, not a legal set; per-model checks enforce the real rule.
        enum: [...MINIMAX_VIDEO_RESOLUTION_UNION],
        description: 'Output resolution. EACH MODEL HAS ITS OWN LEGAL SET, and the three differ: '
          + 'MiniMax-H3: 768P or 2K; MiniMax-H3-Max: 480P or 768P; MiniMax-Hailuo-2.3: 768P or 1080P. '
          + 'This enum is the UNION of those sets, so a spelling listed here can still be refused for '
          + 'the model you picked (2K is MiniMax-H3 only, 480P is MiniMax-H3-Max only, 1080P is '
          + 'MiniMax-Hailuo-2.3 only). Case-sensitive: "768p" is refused. Omit to let the service choose.',
      },
      durationSeconds: {
        type: 'integer',
        // The schema DSL rejects numeric bounds, and one window would be wrong for three models; enforce per model instead.
        description: 'Clip length in whole seconds: 4-15 for MiniMax-H3, 5-15 for MiniMax-H3-Max, and '
          + 'exactly 6 or 10 for MiniMax-Hailuo-2.3. Must be given when a duration is wanted: 0 is treated '
          + 'as absent by the service. Omit to let the service choose.',
      },
      ratio: {
        type: 'string',
        enum: [...MINIMAX_VIDEO_RATIOS],
        // The seven upstream values, including adaptive. The LINKAGE below decides
        // the value that goes on the wire: a first or last frame forces adaptive,
        // reference media defaults to adaptive, a text-only generation defaults to 16:9.
        description: 'Aspect ratio of the generated clip: 21:9, 16:9, 4:3, 1:1, 3:4, 9:16, or adaptive.'
          + ' The value is REWRITTEN before it is sent: a first or last frame forces adaptive, reference'
          + ' media defaults to adaptive, and a text-only generation defaults to 16:9. adaptive is NOT'
          + ' allowed for a text-only generation.',
      },
      aigcWatermark: {
        type: 'boolean',
        description: 'Ask for the AIGC watermark. MiniMax-H3 only. Leave it out for the default, which is no watermark.',
      },
      inputImagePath: {
        type: 'string',
        description: 'First frame image, or the last frame when referenceType says so. A local file path, or a'
          + ' URL on MiniMax own CDN (cdn.hailuoai.com) - a third-party public URL is refused by the'
          + ' service itself. Local images are uploaded before the submit.',
      },
      lastFrameImagePath: {
        type: 'string',
        description: 'Ending frame image, for the first+last frame mode. MiniMax-H3 only; the service forces'
          + ' the aspect ratio to adaptive when a frame is given.',
      },
      referenceType: {
        type: 'string',
        enum: ['first_frame', 'last_frame', 'subject'],
        description: 'How inputImagePath is read: as the first frame, as the last frame, or as a subject'
          + ' reference. Defaults to first_frame when an image is given.',
      },
      referenceImagePaths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Up to 9 reference images for MiniMax-H3. Local paths are uploaded before the submit.',
      },
      referenceVideoPaths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Up to 3 reference videos for MiniMax-H3 (.mp4 or .mov). A local path has its length read'
          + ' from the file; a public URL needs referenceVideoDurationSeconds, because the service does not'
          + ' download it and cannot know how long it is.',
      },
      referenceVideoDurationSeconds: {
        type: 'array',
        items: { type: 'number' },
        description: 'The length of each reference video in seconds, in the same order as referenceVideoPaths.'
          + ' Needed for a public URL, optional for a local file - a difference of more than one second'
          + ' between your value and the file own length is refused, because a clip sent at the wrong'
          + ' length is not the clip you meant.',
      },
      referenceAudioPaths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Up to 3 reference audio files for MiniMax-H3 (.wav or .mp3). This is guidance for the'
          + ' sound, not a requirement: MiniMax-H3 generates synchronized audio from the prompt on its own.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          videoPath: { type: 'string', required: true },
          mediaType: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          model: { type: 'string', required: true },
          taskId: { type: 'string', required: true },
          durationSeconds: { type: 'number' },
        },
      },
      render: (_args, value): ContentBlock[] => {
        const output = value as unknown as MinimaxVideoPresentationMeta
        return [{
          type: 'text',
          text: 'Generated video written to ' + output.videoPath + ' (' + output.mediaType + ', '
            + humanBytes(output.bytes) + ', ' + output.model + ').',
        }]
      },
      // Presentation meta is the only channel the client can read; field names are a wire contract.
      presentationMeta: (_args, value): JsonValue => {
        const output = value as unknown as MinimaxVideoPresentationMeta
        const meta: MinimaxVideoPresentationMeta = {
          videoPath: output.videoPath,
          mediaType: output.mediaType,
          bytes: output.bytes,
          model: output.model,
          taskId: output.taskId,
          ...(output.durationSeconds === undefined ? {} : { durationSeconds: output.durationSeconds }),
        }
        return meta as unknown as JsonValue
      },
    },
    // The budget plus the download and the write, with headroom.
    timeoutMs: VIDEO_GENERATION_BUDGET_MS + 120_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({
      card: 'generic',
      kind: 'other',
      title: 'Generate video',
      rawInput: args,
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result.isError ? 'Video generation failed' : 'Video generated',
      content: result.content,
    }),
    async execute(args, exec) {
      const prompt = args.prompt.trim()
      if (prompt === '') {
        throw new HarnessError('video prompt cannot be empty', 'MINIMAX_VIDEO_PROMPT_EMPTY')
      }
      assertMinimaxRoute(exec, 'generate a video')
      // Narrowed, not merely defaulted: the duration and resolution checks below
      // are per-model, so an id this build has no rule for cannot be validated -
      // and an unvalidated submit is billed before the service refuses it.
      const model = typeof args.model === 'string' && args.model.trim() !== ''
        ? assertVideoModel(args.model.trim())
        : DEFAULT_MINIMAX_VIDEO_MODEL
      const credential = await acquireCredential(options.pool, fetchFn)

      // Resolved BEFORE the submit: a generation that cannot be stored is a
      // billed generation whose result the user never gets, so a missing
      // workspace is refused while it is still free to refuse.
      let target
      try {
        target = await resolveMediaStoreTarget(
          ctx as unknown as { get(name: string): unknown },
          exec as unknown as MediaStoreExec,
        )
      } catch (error) {
        if (error instanceof MediaStoreError) throw new HarnessError(error.message, error.code)
        throw error
      }

      // Validate duration and resolution before submit, since the service bills before refusing them.
      const mediaInput: MinimaxGenerationMediaInput = {
        inputImagePath: typeof args.inputImagePath === 'string' ? args.inputImagePath : undefined,
        lastFrameImagePath: typeof args.lastFrameImagePath === 'string' ? args.lastFrameImagePath : undefined,
        referenceImagePaths: Array.isArray(args.referenceImagePaths) ? args.referenceImagePaths : undefined,
        referenceVideoPaths: Array.isArray(args.referenceVideoPaths) ? args.referenceVideoPaths : undefined,
        referenceVideoDurationSeconds: Array.isArray(args.referenceVideoDurationSeconds)
          ? args.referenceVideoDurationSeconds
          : undefined,
        referenceAudioPaths: Array.isArray(args.referenceAudioPaths) ? args.referenceAudioPaths : undefined,
      }
      // The collection limits and the per-model support are checked HERE, before
      // any byte is read and before any request is spent: a submit is billed, and
      // the service answers its refusal AFTER accepting the request.
      assertGenerationMediaLimits(mediaInput, model)
      const media = await prepareGenerationMedia(mediaInput, model, {
        credential,
        fetchFn,
        sleepFn,
        backoffMs,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        model,
      })

      // Resolve ratio and resolution from what the media is; validate duration before resolution, matching service order.
      // Zero duration is treated as missing, as the service does.
      const submittedDuration = args.durationSeconds === undefined || args.durationSeconds === null
        ? undefined
        : assertVideoDuration(args.durationSeconds, model)
      const submittedResolution = args.resolution === undefined || args.resolution === null
        ? undefined
        : assertVideoResolution(args.resolution, model)

      const requestedRatio = args.ratio === undefined || args.ratio === null
        ? undefined
        : assertVideoRatio(args.ratio)
      const effectiveRatio = resolveVideoSubmissionRatio({
        model,
        ...(requestedRatio === undefined ? {} : { ratio: requestedRatio }),
        hasKeyframes: media.hasKeyframes,
        hasReferences: media.hasReferences,
      })
      const effectiveResolution = resolveVideoSubmissionResolution(model, submittedResolution)

      // Assemble the final body last: the guard keys on it, and media uses service field names.
      const submitBody: Record<string, unknown> = { model, prompt }
      if (submittedDuration !== undefined) submitBody.duration = submittedDuration
      if (effectiveResolution !== undefined) submitBody.resolution = effectiveResolution
      if (effectiveRatio !== undefined) submitBody.ratio = effectiveRatio
      if (media.input_image !== undefined) submitBody.input_image = media.input_image
      if (media.last_frame_image !== undefined) submitBody.last_frame_image = media.last_frame_image
      if (media.reference_images !== undefined) submitBody.reference_images = media.reference_images
      if (media.reference_videos !== undefined) submitBody.reference_videos = media.reference_videos
      if (media.reference_audios !== undefined) submitBody.reference_audios = media.reference_audios
      if (args.referenceType !== undefined && args.referenceType !== null) {
        submitBody.reference_type = args.referenceType
      } else if (media.input_image !== undefined) {
        submitBody.reference_type = 'first_frame'
      }
      if (args.aigcWatermark !== undefined && args.aigcWatermark !== null) {
        submitBody.aigc_watermark = args.aigcWatermark
      }

      // One submit per request: generation is billed and a repeated call is a new charge,
      // so remember the attempt before sending, keyed by the final body.
      const submissionSession = submissionSessionId(exec)
      const submissionTurn = submissionTurnId(exec)
      // Only guard when the key identifies one request in one session turn; otherwise leave it inactive.
      if (isPreciseSubmissionKey(submissionSession, submissionTurn)) {
        const submissionKey = videoSubmissionKey(submissionSession, submissionTurn, submitBody)
        const alreadyAttempted = attemptedVideoSubmissionFor(submissionKey)
        if (alreadyAttempted !== undefined) {
          throw new HarnessError(
            'this generation was already submitted in this turn, and a second attempt would be billed again'
              + (alreadyAttempted === '' ? '.' : ' (task ' + alreadyAttempted + ').'),
            'MINIMAX_VIDEO_ALREADY_SUBMITTED',
          )
        }
        recordVideoSubmissionAttempt(submissionKey)
      }

      // No retry: a failed submit is terminal and billed; polls below do retry.
      const submitted = await submitVideoOnce({
        region: credential.region,
        accessToken: credential.accessToken,
        tool: MATRIX_TOOL_SUBMIT_VIDEO,
        body: submitBody,
        fetchFn,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })

      const taskId = firstStringField(submitted.body, ['task_id', 'taskId'])
      if (taskId === undefined) {
        throw new HarnessError(
          PROVIDER_NAME + ' accepted ' + MATRIX_TOOL_SUBMIT_VIDEO + ' but the answer carried no task id, so the '
          + 'generation cannot be polled. Keys present: [' + Object.keys(submitted.body).join(', ') + '].',
          'MINIMAX_VIDEO_NO_TASK_ID',
        )
      }

      const deadline = now() + budgetMs
      let settled: { status: string; videoUrl?: string; duration?: number } | undefined
      for (;;) {
        // Queries keep retries because they are read-only; the request body is exactly `{ task_id, model }`.
        const queried = await callWithRetry({
          region: credential.region,
          accessToken: credential.accessToken,
          tool: MATRIX_TOOL_QUERY_VIDEO,
          body: { task_id: taskId, model },
          fetchFn,
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        }, sleepFn, backoffMs)
        const state = taskStatusOf(queried.body)
        // Measured terminal spelling is `succeeded`; an unknown status falls through to the budget timeout.
        if (state.status === 'succeeded') {
          // A succeeded task can still lack its delivery URL; the service explicitly asks the
          // same task_id to be queried again rather than submitted anew.
          if (state.videoUrl !== undefined) {
            settled = state
            break
          }
          if (now() >= deadline) {
            const detail = firstStringField(queried.body, ['message', 'status_msg', 'error']) ?? 'no delivery reason given'
            throw new HarnessError(
              'video task ' + taskId + ' (model ' + model + ') completed upstream but its delivery file is still '
              + 'not ready after ' + Math.round(budgetMs / 1000) + 's. Upstream says: ' + detail
              + '. Query the same task id again later; do not submit a new task.',
              'MINIMAX_VIDEO_DELIVERY_PENDING',
            )
          }
          await sleepFn(pollIntervalMs)
          exec.signal?.throwIfAborted()
          continue
        }
        if (state.status === 'failed' || state.status === 'cancelled' || state.status === 'canceled') {
          const reason = firstStringField(queried.body, ['message', 'status_msg', 'error']) ?? 'no reason given'
          throw new HarnessError(
            PROVIDER_NAME + ' reported the video task ' + taskId + ' as ' + state.status + ': ' + reason,
            'MINIMAX_VIDEO_TASK_FAILED',
          )
        }
        if (now() >= deadline) {
          throw new HarnessError(
            'video task ' + taskId + ' did not finish within ' + Math.round(budgetMs / 1000) + 's (last status "'
            + (state.status === '' ? 'unknown' : state.status) + '"). The task may still complete upstream; '
            + 'its id is ' + taskId + ' if you want to look it up.',
            'MINIMAX_VIDEO_TIMEOUT',
          )
        }
        await sleepFn(pollIntervalMs)
        exec.signal?.throwIfAborted()
      }

      if (settled.videoUrl === undefined) {
        throw new HarnessError(
          'video task ' + taskId + ' succeeded but the answer carried no video_url, so there is nothing to '
          + 'download.',
          'MINIMAX_VIDEO_NO_URL',
        )
      }

      // Download immediately: video_url is a signed OSS URL with roughly 24-hour lifetime.
      const downloaded = await downloadVideo(settled.videoUrl, fetchFn, exec.signal, 'the generated video')

      let stored
      try {
        stored = await writeGeneratedVideo(target, downloaded.data, {
          taskId,
          mediaType: downloaded.mediaType,
          now: now(),
        })
      } catch (error) {
        if (error instanceof MediaStoreError) throw new HarnessError(error.message, error.code)
        throw error
      }

      // Record history after the file exists; a history-write failure must not turn a successful generation into an error.
      await recordMinimaxVideoGeneration({
        model,
        videoPath: stored.relativePath,
        bytes: stored.bytes,
        taskId,
        // The ratio the LINKAGE decided, not the one the caller asked for: this row
        // is a description of the clip that exists, and for a keyframe submit the
        // effective ratio is `adaptive` whatever was requested.
        ...(effectiveRatio === undefined ? {} : { ratio: effectiveRatio }),
        ...(settled.duration === undefined ? {} : { durationSeconds: settled.duration }),
      })

      const value: MinimaxVideoPresentationMeta = {
        videoPath: stored.relativePath,
        mediaType: downloaded.mediaType,
        bytes: stored.bytes,
        model,
        taskId,
        ...(settled.duration === undefined ? {} : { durationSeconds: settled.duration }),
      }
      return value
    },
  })
}
