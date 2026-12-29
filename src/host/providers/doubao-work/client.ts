/**
 * Cookie-authenticated HTTP transport for the Doubao Work web protocol.
 *
 * The public web and desktop builds share this endpoint family. A raw Cookie is
 * placed only in the outgoing header; it is never included in an error, a log
 * line, a URL, or a response DTO. Requests carry no explicit Accept-Encoding:
 * gzip/zstd negotiation has no supporting capture for this line, so only the
 * runtime's ordinary transparent HTTP decoding is used.
 */
import { LlmError } from '../../common/llm-compat.ts'
import { isRecord, safeJsonParse } from '../../common/json-utils.ts'
import {
  AUTH_FAILURE_HTTP_STATUSES,
  CHAT_AGW_JS_CONV,
  CHAT_REFERER,
  CHAT_TIMEOUT_MS,
  CHECKIN_DETAIL_PATH,
  CHECKIN_LANDING_PATH,
  CHECKIN_PRESS_PATH,
  CHECKIN_REPORT_PATH,
  CONTROL_AGW_JS_CONV,
  CONTROL_REFERER,
  CONTROL_SYSTEM_ERROR_CODE,
  CONTROL_TIMEOUT_MS,
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  DEFAULT_CHAT_USER_AGENT,
  DEFAULT_CLIENT_QUERY,
  FINGERPRINT_COOKIE_NAME,
  LOGIN_EXPIRED_CODE,
  MODEL_MENU_PATH,
  QUOTA_PATH,
  type DoubaoWorkControlEndpoint,
} from './types.ts'
import type { DoubaoWorkCredentials } from './token-store.ts'
import { doubaoWorkText } from './messages.ts'
import {
  uploadDoubaoWorkImage,
  type DoubaoWorkImageAttachment,
  type DoubaoWorkImageInput,
} from './image-upload.ts'

export type DoubaoWorkFetch = typeof fetch
export type DoubaoWorkRequestKind = 'chat' | 'control'

/** Cooldown used when a 429 has no usable provider retry delay. */
export const DOUBAO_WORK_RATE_LIMIT_COOLDOWN_MS = 60_000
const MAX_CONTROL_BODY_CHARS = 8 * 1024 * 1024

export interface DoubaoWorkClientOptions {
  /** Fixed-origin fetch override; dynamic upload nodes do not use this pool. */
  fetchFn?: DoubaoWorkFetch
  /**
   * Test seam for dynamic upload nodes. Production leaves this unset so the
   * uploader connects directly to addresses validated before the request.
   */
  dynamicFetchFn?: DoubaoWorkFetch
  now?: () => number
  randomUUID?: () => string
  /** Captured app query overrides; volatile fields replace the fallback values. */
  queryOverrides?: Readonly<Record<string, string>>
  /**
   * True only when queryOverrides is the complete query copied from the app's
   * latest page request. The bundled fallback query is deliberately incomplete
   * for campaign endpoints and must never establish an account as inactive.
   */
  controlQueryComplete?: boolean
  /** Captured desktop User-Agent, when composition has a fresher one than the fallback. */
  userAgent?: string
}

export interface DoubaoWorkRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface DoubaoWorkControlOptions extends DoubaoWorkRequestOptions {
  /** The campaign v3 detail endpoint returns either code 0 or code 200 on success. */
  allowCode200?: boolean
  /** Retry the fixed control path with no query, matching the app's quota fallback. */
  bare?: boolean
}

export interface DoubaoWorkContinuationRequest {
  taskId: string
  seqStart?: number
  appendScene?: number
}

export interface DoubaoWorkControlEnvelope extends Record<string, unknown> {
  data?: unknown
}

function cookieValue(cookie: string, name: string): string | undefined {
  for (const pair of cookie.split('; ')) {
    const separator = pair.indexOf('=')
    if (separator <= 0) continue
    if (pair.slice(0, separator) === name) {
      const value = pair.slice(separator + 1)
      return value === '' ? undefined : value
    }
  }
  return undefined
}

function finiteCode(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function errorObject(payload: unknown): Record<string, unknown> | undefined {
  if (!isRecord(payload)) return undefined
  return isRecord(payload.error) ? payload.error : payload
}

/** First numeric upstream business/error code in the common response shapes. */
export function doubaoWorkErrorCode(payload: unknown): number | undefined {
  const root = errorObject(payload)
  if (root === undefined) return undefined
  for (const key of ['code', 'error_code', 'errorCode', 'status_code'] as const) {
    const code = finiteCode(root[key])
    if (code !== undefined && code !== 0) return code
  }
  const details = isRecord(root.error_details) ? root.error_details : undefined
  const detailCode = details === undefined ? undefined : finiteCode(details.error_code)
  if (detailCode !== undefined && detailCode !== 0) return detailCode
  const data = isRecord(root.data) ? root.data : undefined
  const bizError = data !== undefined && isRecord(data.biz_error) ? data.biz_error : undefined
  if (bizError !== undefined) {
    const bizCode = finiteCode(bizError.code ?? bizError.error_code)
    if (bizCode !== undefined && bizCode !== 0) return bizCode
  }
  return undefined
}

/**
 * Structured 429 payload shape: { error: { failure: { providerRetryAfterMs } } }.
 * The upstream value is already milliseconds, unlike the seconds-based header.
 */
export function doubaoWorkPayloadRetryAfterMs(payload: unknown): number | undefined {
  if (!isRecord(payload) || !isRecord(payload.error)) return undefined
  const failure = payload.error.failure
  if (!isRecord(failure)) return undefined
  const raw = finiteCode(failure.providerRetryAfterMs)
  if (raw === undefined || raw < 0) return undefined
  return Math.round(raw)
}

export function doubaoWorkRetryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')
  if (raw === null || raw.trim() === '') return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const date = Date.parse(raw)
  if (!Number.isFinite(date)) return undefined
  return Math.max(0, date - Date.now())
}

const explicitZeroRetryAfterErrors = new WeakSet<object>()

/** True when upstream explicitly reported a zero delay (distinct from a missing value). */
export function hasDoubaoWorkExplicitZeroRetryAfter(error: unknown): boolean {
  return typeof error === 'object' && error !== null && explicitZeroRetryAfterErrors.has(error)
}

/**
 * Classify an HTTP or SSE business refusal. Upstream prose is deliberately not
 * copied: some gateways echo request context, and this line's requests carry a
 * raw Cookie. Callers get a stable code and an actionable local message instead.
 */
export function classifyDoubaoWorkFailure(
  status: number,
  payload?: unknown,
  retryAfterMs?: number,
): LlmError {
  const code = doubaoWorkErrorCode(payload)
  // The body's millisecond value is the precise provider delay; Retry-After is the fallback when absent.
  const effectiveRetryAfterMs = doubaoWorkPayloadRetryAfterMs(payload) ?? retryAfterMs
  // LlmError rejects zero. Keep an explicit zero distinguishable from a missing
  // delay without weakening the shared error contract; the pool applies its minimum.
  const retryAfter = effectiveRetryAfterMs === undefined || effectiveRetryAfterMs === 0
    ? {}
    : { providerRetryAfterMs: effectiveRetryAfterMs }
  if (AUTH_FAILURE_HTTP_STATUSES.includes(status) || code === LOGIN_EXPIRED_CODE) {
    return new LlmError(doubaoWorkText('client.auth'), 'AUTH', { status: 401 })
  }
  if (status === 429) {
    const error = new LlmError(doubaoWorkText('client.rateLimit'), 'RATE_LIMIT', {
      status: 429, ...retryAfter,
    })
    if (effectiveRetryAfterMs === 0) explicitZeroRetryAfterErrors.add(error)
    return error
  }
  if (code === CONTROL_SYSTEM_ERROR_CODE) {
    return new LlmError(doubaoWorkText('client.controlSystemError'), 'SERVER', { status: 502 })
  }
  if (status === 400 || status === 422) {
    return new LlmError(doubaoWorkText('client.invalidRequest'), 'INVALID_REQUEST', { status })
  }
  if (status >= 500) {
    return new LlmError(doubaoWorkText('client.unavailableHttp', { status }), 'SERVER', { status })
  }
  if (code !== undefined) {
    return new LlmError(doubaoWorkText('client.providerCode', { code }), 'PROVIDER_ERROR', { status: status >= 400 ? status : undefined })
  }
  if (status >= 400) {
    return new LlmError(doubaoWorkText('client.providerHttp', { status }), 'PROVIDER_ERROR', { status })
  }
  return new LlmError(doubaoWorkText('client.providerGeneric'), 'PROVIDER_ERROR', { status: status >= 400 ? status : undefined })
}

export function isDoubaoWorkAuthFailure(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false
  const status = (error as { status?: unknown }).status
  return error.code === 'AUTH' || status === 401 || status === 403
}

/** True when the status is explicitly rate-limited and the account may be rotated. */
export function isDoubaoWorkRateLimitFailure(error: unknown): boolean {
  return error instanceof LlmError && error.code === 'RATE_LIMIT'
}

function isSuccessfulCode(code: number | undefined, allowCode200: boolean): boolean {
  return code === undefined || code === 0 || (allowCode200 && code === 200)
}

function responseHasBusinessFailure(payload: Record<string, unknown>, allowCode200: boolean): boolean {
  const rootCode = finiteCode(payload.code)
  if (!isSuccessfulCode(rootCode, allowCode200)) return true
  const errorCode = finiteCode(payload.error_code)
  if (errorCode !== undefined && errorCode !== 0) return true
  if (payload.success === false) return true
  if (payload.error !== undefined && payload.error !== null && payload.error !== false) return true
  const data = isRecord(payload.data) ? payload.data : undefined
  if (data !== undefined) {
    const bizError = data.biz_error
    if (isRecord(bizError)) {
      const bizCode = finiteCode(bizError.code ?? bizError.error_code)
      if (bizCode !== undefined && bizCode !== 0) return true
    }
    if (data.success === false) return true
  }
  return false
}

/** Validate a decoded control response and return it unchanged on success. */
export function assertDoubaoWorkControlSuccess<T extends Record<string, unknown>>(
  payload: T,
  allowCode200 = false,
): T {
  if (responseHasBusinessFailure(payload, allowCode200)) {
    throw classifyDoubaoWorkFailure(200, payload)
  }
  return payload
}

export function doubaoWorkControlPath(endpoint: DoubaoWorkControlEndpoint): string {
  switch (endpoint) {
    case 'quota': return QUOTA_PATH
    case 'modelMenu': return MODEL_MENU_PATH
    case 'checkinDetail': return CHECKIN_DETAIL_PATH
    case 'checkinLanding': return CHECKIN_LANDING_PATH
    case 'checkinPress': return CHECKIN_PRESS_PATH
    case 'checkinReport': return CHECKIN_REPORT_PATH
  }
}

/** Build a same-origin API URL with the account's stable query identity. */
export function doubaoWorkRequestUrl(
  credentials: DoubaoWorkCredentials,
  pathname: string,
  options: { requestId?: string; queryOverrides?: Readonly<Record<string, string>>; withoutQuery?: boolean } = {},
): string {
  if (!pathname.startsWith('/') || pathname.startsWith('//')) {
    throw new LlmError(doubaoWorkText('client.invalidPath'), 'INVALID_REQUEST')
  }
  const url = new URL(pathname, 'https://www.doubao.com')
  if (url.origin !== 'https://www.doubao.com') {
    throw new LlmError(doubaoWorkText('client.invalidOrigin'), 'INVALID_REQUEST')
  }
  if (options.withoutQuery === true) return url.toString()
  const query: Record<string, string> = { ...DEFAULT_CLIENT_QUERY }
  for (const [key, value] of Object.entries(options.queryOverrides ?? {})) {
    if (key.toLowerCase() === 'mstoken' || key.toLowerCase() === 'a_bogus') continue
    query[key] = value
  }
  query.device_id = credentials.deviceId
  query.web_id = credentials.webId
  query.tea_uuid = credentials.deviceId
  const fingerprint = cookieValue(credentials.cookie, FINGERPRINT_COOKIE_NAME)
  if (fingerprint !== undefined) query.fp = fingerprint
  if (options.requestId !== undefined) query.web_tab_id = options.requestId
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (typeof zone === 'string' && zone !== '') query.tz_name = zone
  } catch { /* Intl is optional in restricted runtimes. */ }
  url.search = new URLSearchParams(query).toString()
  return url.toString()
}

/** Outgoing headers. No compression negotiation and no historical replay fields. */
export function doubaoWorkRequestHeaders(
  credentials: DoubaoWorkCredentials,
  kind: DoubaoWorkRequestKind,
  options: { userAgent?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: kind === 'chat' ? 'text/event-stream' : 'application/json, text/plain, */*',
    Referer: kind === 'chat' ? CHAT_REFERER : CONTROL_REFERER,
    'User-Agent': options.userAgent ?? DEFAULT_CHAT_USER_AGENT,
    'Agw-Js-Conv': kind === 'chat' ? CHAT_AGW_JS_CONV : CONTROL_AGW_JS_CONV,
    Cookie: credentials.cookie,
  }
  if (kind === 'chat') headers.Origin = 'https://www.doubao.com'
  const csrf = cookieValue(credentials.cookie, CSRF_COOKIE_NAME)
  if (csrf !== undefined) headers[CSRF_HEADER_NAME] = csrf
  return headers
}

function abortError(signal: AbortSignal | undefined, timedOut: boolean): LlmError {
  if (signal?.aborted) return new LlmError(doubaoWorkText('client.cancelled'), 'ABORTED')
  if (timedOut) return new LlmError(doubaoWorkText('client.timeout'), 'TIMEOUT')
  return new LlmError(doubaoWorkText('client.aborted'), 'ABORTED')
}

/** One account-scoped client over the fixed public origin. */
export class DoubaoWorkClient {
  readonly fetchFn: DoubaoWorkFetch
  readonly dynamicFetchFn: DoubaoWorkFetch | undefined
  private readonly now: () => number
  private readonly uuid: () => string
  private readonly queryOverrides: Readonly<Record<string, string>>
  private readonly controlQueryComplete: boolean
  private readonly userAgent: string | undefined

  constructor(options: DoubaoWorkClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch
    this.dynamicFetchFn = options.dynamicFetchFn
    this.now = options.now ?? (() => Date.now())
    this.uuid = options.randomUUID ?? (() => crypto.randomUUID())
    this.queryOverrides = { ...(options.queryOverrides ?? {}) }
    this.controlQueryComplete = options.controlQueryComplete === true
    this.userAgent = options.userAgent
  }

  /** Whether campaign results used a complete captured query rather than fallback defaults. */
  hasCompleteControlQuery(): boolean { return this.controlQueryComplete }

  /** Wall clock used for request ids; exposed so tests and composition share one clock. */
  clock(): number { return this.now() }

  /** Allocate a fresh local image-block identifier with this client's UUID seam. */
  nextImageIdentifier(): string { return `image_${this.uuid()}` }

  private async fetchWithDeadline(
    credentials: DoubaoWorkCredentials,
    pathname: string,
    body: Record<string, unknown>,
    kind: DoubaoWorkRequestKind,
    timeoutMs: number,
    callerSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    const signal = callerSignal === undefined ? controller.signal : AbortSignal.any([callerSignal, controller.signal])
    try {
      const response = await this.fetchFn(doubaoWorkRequestUrl(credentials, pathname, {
        requestId: this.uuid(), queryOverrides: this.queryOverrides,
      }), {
        method: 'POST',
        headers: doubaoWorkRequestHeaders(credentials, kind, {
          ...(this.userAgent === undefined ? {} : { userAgent: this.userAgent }),
        }),
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      })
      clearTimeout(timer)
      return response
    } catch (error) {
      clearTimeout(timer)
      if (callerSignal?.aborted || timedOut) throw abortError(callerSignal, timedOut)
      throw new LlmError(doubaoWorkText('client.transport'), 'TRANSPORT', { cause: error })
    }
  }

  private async responseError(response: Response): Promise<LlmError> {
    const text = await response.text().catch(() => '')
    const payload = text === '' ? undefined : safeJsonParse(text)
    return classifyDoubaoWorkFailure(response.status, payload, doubaoWorkRetryAfterMs(response.headers))
  }

  private async openStream(
    credentials: DoubaoWorkCredentials,
    pathname: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const response = await this.fetchWithDeadline(credentials, pathname, body, 'chat', CHAT_TIMEOUT_MS, signal)
    if (!response.ok) throw await this.responseError(response)
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().includes('text/event-stream')) {
      const text = await response.text().catch(() => '')
      const payload = text === '' ? undefined : safeJsonParse(text)
      throw classifyDoubaoWorkFailure(response.status, payload, doubaoWorkRetryAfterMs(response.headers))
    }
    if (response.body === null) {
      throw new LlmError(doubaoWorkText('client.emptyStream'), 'PROVIDER_ERROR')
    }
    return response
  }

  /** Open one fresh chat stream. The body must be freshly built for this account. */
  openChat(credentials: DoubaoWorkCredentials, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.openStream(credentials, '/chat/completion', body, signal)
  }

  /** Follow a task handed off by FETCH_STREAM; never called for a different account. */
  openContinuation(
    credentials: DoubaoWorkCredentials,
    task: DoubaoWorkContinuationRequest,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.openStream(credentials, '/chat/async/chunk_stream', {
      task_id: task.taskId,
      seq_start: task.seqStart ?? 0,
      append_scene: task.appendScene ?? 0,
      ext: {},
    }, signal)
  }

  /**
   * Open the Cookie-authenticated image prepare request. The uploader bounds and
   * validates its response, and never sends this Cookie to the dynamic hosts.
   */
  prepareImageUpload(credentials: DoubaoWorkCredentials, signal?: AbortSignal): Promise<Response> {
    return this.fetchWithDeadline(
      credentials,
      '/alice/resource/prepare_upload',
      { tenant_id: '5', scene_id: '4', resource_type: 2 },
      'control',
      CONTROL_TIMEOUT_MS,
      signal,
    )
  }

  /** Upload one opt-in image and return its injectable chat attachment block. */
  uploadImage(
    credentials: DoubaoWorkCredentials,
    input: DoubaoWorkImageInput,
    signal?: AbortSignal,
  ): Promise<DoubaoWorkImageAttachment> {
    return uploadDoubaoWorkImage(this, credentials, input, signal)
  }

  /** POST a Cookie-authenticated `/alice/*` JSON endpoint and enforce its business envelope. */
  async postControl<T extends Record<string, unknown> = DoubaoWorkControlEnvelope>(
    credentials: DoubaoWorkCredentials,
    endpoint: DoubaoWorkControlEndpoint,
    body: Record<string, unknown> = {},
    options: DoubaoWorkControlOptions = {},
  ): Promise<T> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, options.timeoutMs ?? CONTROL_TIMEOUT_MS)
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal])
    try {
      const response = await this.fetchFn(
        doubaoWorkRequestUrl(credentials, doubaoWorkControlPath(endpoint), {
          requestId: this.uuid(), queryOverrides: this.queryOverrides,
          withoutQuery: options.bare === true,
        }),
        {
          method: 'POST',
          headers: doubaoWorkRequestHeaders(credentials, 'control', {
            ...(this.userAgent === undefined ? {} : { userAgent: this.userAgent }),
          }),
          body: JSON.stringify(body),
          signal,
          redirect: 'error',
        },
      )
      const text = await response.text().catch(() => '')
      if (text.length > MAX_CONTROL_BODY_CHARS) {
        throw new LlmError(doubaoWorkText('client.controlTooLarge'), 'PROVIDER_ERROR')
      }
      const payload = text === '' ? undefined : safeJsonParse(text)
      if (!response.ok) {
        throw classifyDoubaoWorkFailure(response.status, payload, doubaoWorkRetryAfterMs(response.headers))
      }
      if (!isRecord(payload)) {
        throw new LlmError(doubaoWorkText('client.controlInvalid'), 'PROVIDER_ERROR')
      }
      return assertDoubaoWorkControlSuccess(payload, options.allowCode200 === true) as T
    } catch (error) {
      if (error instanceof LlmError) throw error
      if (options.signal?.aborted || timedOut) throw abortError(options.signal, timedOut)
      throw new LlmError(doubaoWorkText('client.controlTransport'), 'TRANSPORT', { cause: error })
    } finally {
      clearTimeout(timer)
    }
  }
}
