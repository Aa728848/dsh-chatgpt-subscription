import {
  DEFAULT_DEVICE_EXPIRES_SECONDS,
  DEFAULT_OAUTH_HTTP_TIMEOUT_MS,
  DeviceLoginManager,
  OAuthHttpError,
  asJsonRecord,
  nonEmptyString as nonEmpty,
  positiveIntSeconds as seconds,
  type DeviceLoginFlow,
  type DeviceLoginStatus,
} from '../_shared/key-pool-oauth.ts'
import { type ClinePassOAuthCredentials, jwtExpiryMs } from './token-store.ts'
import { DEFAULT_BASE_URL } from './types.ts'

export const CLINE_WORKOS_CLIENT_ID = 'client_01K3A541FN8TA3EPPHTD2325AR'
export const CLINE_WORKOS_API_BASE = 'https://api.workos.com'
export const CLINE_WORKOS_DEVICE_PATH = '/user_management/authorize/device'
export const CLINE_WORKOS_AUTHENTICATE_PATH = '/user_management/authenticate'

const DEFAULT_DEVICE_INTERVAL_SECONDS = 5
const REFRESH_MARGIN_MS = 5 * 60_000

/** One WorkOS device authorization, as the card renders it. */
export interface ClinePassDeviceAuthorization {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  expiresInSeconds: number
  pollIntervalSeconds: number
}

/** A token/refresh failure with the HTTP facts a caller can judge. */
export class ClinePassOAuthError extends OAuthHttpError {
  constructor(message: string, options: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, options)
    this.name = 'ClinePassOAuthError'
  }
}

/** Whether a refresh failure means the session is gone and a sign-in is needed. */
export function isClinePassInvalidGrant(error: unknown): boolean {
  if (error instanceof ClinePassOAuthError) {
    if (error.code !== undefined && /invalid_grant|invalid_token|unauthorized/i.test(error.code)) return true
    if (error.status === 400 || error.status === 401 || error.status === 403) {
      return /invalid|expired|revoked|unauthorized|refresh/i.test(error.message)
    }
  }
  return false
}

/** The auth root for one chat base URL. */
export function clineAuthBaseURL(chatBaseURL: string): string {
  const base = String(chatBaseURL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  return base.endsWith('/api/v1') ? base : `${base}/api/v1`
}

/** One auth sub-path under the chat base. */
export function clineAuthURL(chatBaseURL: string, path: string): string {
  return `${clineAuthBaseURL(chatBaseURL)}${path.startsWith('/') ? path : `/${path}`}`
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs = DEFAULT_OAUTH_HTTP_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return asJsonRecord(await response.json())
  } catch {
    return {}
  }
}

function errorDetails(payload: Record<string, unknown>): { code?: string; message?: string } {
  const { error, data } = payload
  if (typeof error === 'string') return { code: error, message: nonEmpty(payload.error_description) }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    return { code: nonEmpty(record.code) ?? nonEmpty(record.type), message: nonEmpty(record.message) ?? nonEmpty(payload.message) }
  }
  if (typeof data === 'object' && data !== null) {
    const record = data as Record<string, unknown>
    return { code: nonEmpty(record.code), message: nonEmpty(record.message) }
  }
  return { message: nonEmpty(payload.message) ?? nonEmpty(payload.error_description) }
}

export async function startClinePassDeviceAuth(
  fetchFn: typeof fetch,
  { signal, timeoutMs = DEFAULT_OAUTH_HTTP_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ClinePassDeviceAuthorization> {
  const response = await fetchFn(`${CLINE_WORKOS_API_BASE}${CLINE_WORKOS_DEVICE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLINE_WORKOS_CLIENT_ID }),
    signal: combineSignal(signal, timeoutMs),
  })
  const payload = await readJson(response)
  if (!response.ok) {
    const details = errorDetails(payload)
    throw new ClinePassOAuthError(
      `Device authorization failed: HTTP ${response.status}${details.message === undefined ? '' : ` - ${details.message}`}`,
      { status: response.status, code: details.code },
    )
  }
  const deviceCode = nonEmpty(payload.device_code)
  const userCode = nonEmpty(payload.user_code)
  const verificationUri = nonEmpty(payload.verification_uri)
  if (deviceCode === undefined || userCode === undefined || verificationUri === undefined) {
    throw new ClinePassOAuthError('WorkOS returned an invalid device authorization')
  }
  const verificationUriComplete = nonEmpty(payload.verification_uri_complete)
  return {
    deviceCode,
    userCode,
    verificationUri,
    ...(verificationUriComplete === undefined ? {} : { verificationUriComplete }),
    expiresInSeconds: seconds(payload.expires_in, DEFAULT_DEVICE_EXPIRES_SECONDS),
    pollIntervalSeconds: seconds(payload.interval, DEFAULT_DEVICE_INTERVAL_SECONDS),
  }
}

async function pollWorkOSDevice(
  fetchFn: typeof fetch,
  deviceCode: string,
  { signal, timeoutMs = DEFAULT_OAUTH_HTTP_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ pending: true; slowDown: boolean } | { pending: false; accessToken: string; refreshToken: string }> {
  const response = await fetchFn(`${CLINE_WORKOS_API_BASE}${CLINE_WORKOS_AUTHENTICATE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: CLINE_WORKOS_CLIENT_ID,
    }),
    signal: combineSignal(signal, timeoutMs),
  })
  const payload = await readJson(response)
  if (response.ok) {
    const accessToken = nonEmpty(payload.access_token)
    const refreshToken = nonEmpty(payload.refresh_token)
    if (accessToken === undefined || refreshToken === undefined) {
      throw new ClinePassOAuthError('WorkOS returned an invalid token response')
    }
    return { pending: false, accessToken, refreshToken }
  }
  const code = nonEmpty(payload.error)
  if (code === 'authorization_pending') return { pending: true, slowDown: false }
  if (code === 'slow_down') return { pending: true, slowDown: true }
  const details = errorDetails(payload)
  throw new ClinePassOAuthError(details.message ?? `WorkOS authorization failed: HTTP ${response.status}`, {
    status: response.status,
    code: details.code ?? code,
  })
}

interface ClineAuthUserInfo {
  subject?: string | null
  email?: string
  name?: string
  clineUserId?: string | null
  accounts?: string[] | null
}

interface ClineAuthResponseData {
  accessToken: string
  refreshToken?: string
  tokenType?: string
  expiresAt?: string
  userInfo?: ClineAuthUserInfo
}

function readAuthData(payload: Record<string, unknown>, what: string, status: number): ClineAuthResponseData {
  const data = payload.data
  if (payload.success !== true || typeof data !== 'object' || data === null || Array.isArray(data)) {
    const details = errorDetails(payload)
    throw new ClinePassOAuthError(details.message ?? `${what} failed: HTTP ${status}`, { status, code: details.code })
  }
  const record = data as Record<string, unknown>
  const accessToken = nonEmpty(record.accessToken)
  if (accessToken === undefined) {
    throw new ClinePassOAuthError(`${what} returned no access token`, { status })
  }
  const refreshToken = nonEmpty(record.refreshToken)
  const tokenType = nonEmpty(record.tokenType)
  const expiresAt = nonEmpty(record.expiresAt)
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(tokenType === undefined ? {} : { tokenType }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(typeof record.userInfo === 'object' && record.userInfo !== null && !Array.isArray(record.userInfo)
      ? { userInfo: record.userInfo as ClineAuthUserInfo }
      : {}),
  }
}

function toOAuthCredentials(
  data: ClineAuthResponseData,
  refreshFallback: string | undefined,
  base: Partial<ClinePassOAuthCredentials>,
  what: string,
  status: number,
): ClinePassOAuthCredentials {
  const refresh = data.refreshToken ?? refreshFallback
  if (refresh === undefined || refresh === '') {
    throw new ClinePassOAuthError(`${what} returned no refresh token`, { status })
  }
  const expiresAt = data.expiresAt === undefined ? undefined : Date.parse(data.expiresAt)
  const expires = expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt > 0
    ? expiresAt
    : (jwtExpiryMs(data.accessToken) ?? Date.now() + 60 * 60_000)
  const user = data.userInfo
  const email = nonEmpty(user?.email) ?? base.email
  const name = nonEmpty(user?.name) ?? base.name
  const accountId = nonEmpty(user?.clineUserId) ?? base.accountId
  return {
    kind: 'oauth',
    access: data.accessToken,
    refresh,
    expires,
    ...(accountId === undefined ? {} : { accountId }),
    ...(email === undefined ? {} : { email }),
    ...(name === undefined ? {} : { name }),
    ...(base.alias === undefined ? {} : { alias: base.alias }),
    ...(base.addedAt === undefined ? {} : { addedAt: base.addedAt }),
    ...(base.baseURL === undefined ? {} : { baseURL: base.baseURL }),
    ...(base.metadata === undefined ? {} : {
      metadata: { ...base.metadata, ...(data.tokenType === undefined ? {} : { tokenType: data.tokenType }) },
    }),
  }
}

export async function registerClinePassTokens(
  fetchFn: typeof fetch,
  {
    baseURL,
    accessToken,
    refreshToken,
    signal,
    timeoutMs = DEFAULT_OAUTH_HTTP_TIMEOUT_MS,
    base = {},
  }: {
    baseURL: string
    accessToken: string
    refreshToken: string
    signal?: AbortSignal
    timeoutMs?: number
    base?: Partial<ClinePassOAuthCredentials>
  },
): Promise<ClinePassOAuthCredentials> {
  const response = await fetchFn(clineAuthURL(baseURL, '/auth/register'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken, refreshToken }),
    signal: combineSignal(signal, timeoutMs),
  })
  const payload = await readJson(response)
  const data = readAuthData(payload, 'Token registration', response.status)
  return toOAuthCredentials(data, refreshToken, { ...base, addedAt: base.addedAt ?? Date.now() }, 'Token registration', response.status)
}

/** Renew one Cline session. The refresh token rotates, so persist the result. */
export async function refreshClinePassCredentials(
  fetchFn: typeof fetch,
  credentials: ClinePassOAuthCredentials,
  {
    baseURL,
    signal,
    timeoutMs = DEFAULT_OAUTH_HTTP_TIMEOUT_MS,
  }: { baseURL: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<ClinePassOAuthCredentials> {
  const response = await fetchFn(clineAuthURL(baseURL, '/auth/refresh'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: credentials.refresh, grantType: 'refresh_token' }),
    signal: combineSignal(signal, timeoutMs),
  })
  const payload = await readJson(response)
  const data = readAuthData(payload, 'Token refresh', response.status)
  return toOAuthCredentials(data, credentials.refresh, {
    alias: credentials.alias,
    addedAt: credentials.addedAt,
    baseURL: credentials.baseURL,
    accountId: credentials.accountId,
    email: credentials.email,
    name: credentials.name,
    metadata: credentials.metadata,
  }, 'Token refresh', response.status)
}

/** Whether one session should be refreshed before its next use. */
export function clinePassNeedsRefresh(credentials: ClinePassOAuthCredentials, now: number): boolean {
  return credentials.expires <= 0 || credentials.expires - now <= REFRESH_MARGIN_MS
}

export type ClinePassLoginStatus = DeviceLoginStatus

export interface ClinePassLoginFlow extends DeviceLoginFlow {}

export interface ClinePassLoginOptions {
  fetchFn: typeof fetch
  baseURL(): string
  /** Persist a newly signed-in account; throws make the flow fail. */
  onLogin(credentials: ClinePassOAuthCredentials): Promise<void>
  logger?: { warn(message: string, ...args: unknown[]): void }
}

/** Card-driven WorkOS device-code sign-in manager. */
export class ClinePassLoginManager extends DeviceLoginManager<
  { deviceCode: string; authBaseURL: string },
  { accessToken: string; refreshToken: string },
  ClinePassOAuthCredentials
> {
  constructor(options: ClinePassLoginOptions) {
    super({
      idPrefix: 'cline',
      logTag: 'cline-pass',
      expiredMessage: 'The device code expired. Start sign-in again.',
      logger: options.logger,
      notFoundError: (message) => new ClinePassOAuthError(message, { code: 'login_not_found' }),
      start: async (signal) => {
        const device = await startClinePassDeviceAuth(options.fetchFn, { signal })
        return {
          userCode: device.userCode,
          verificationUri: device.verificationUriComplete ?? device.verificationUri,
          expiresAt: Date.now() + device.expiresInSeconds * 1000,
          intervalSeconds: device.pollIntervalSeconds,
          state: { deviceCode: device.deviceCode, authBaseURL: options.baseURL() },
        }
      },
      poll: (state, pollOptions) => pollWorkOSDevice(options.fetchFn, state.deviceCode, pollOptions),
      isTerminalPollError: (error) => error instanceof ClinePassOAuthError,
      finalize: (state, ready, pollOptions) => registerClinePassTokens(options.fetchFn, {
        baseURL: state.authBaseURL,
        accessToken: ready.accessToken,
        refreshToken: ready.refreshToken,
        ...pollOptions,
      }),
      onLogin: (credentials) => options.onLogin(credentials),
      aliasOf: (credentials) => credentials.email ?? credentials.name ?? credentials.accountId ?? 'Cline Pass',
    })
  }
}
