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
import { sendJSON, trimBase } from './client.ts'
import type { OpenDesignOAuthCredentials } from './token-store.ts'
import {
  AMR_API_BASE,
  DEVICE_AUTHORIZATIONS_PATH,
  DEVICE_CLIENT_NAME,
  DEVICE_CLIENT_PROFILE,
} from './types.ts'

/** Poll cadence floor when the service states none (its create answer says 2). */
const DEFAULT_POLL_INTERVAL_SECONDS = 2

/** An auth failure with the HTTP facts a caller can judge. */
export class OpenDesignOAuthError extends OAuthHttpError {
  constructor(message: string, options: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, options)
    this.name = 'OpenDesignOAuthError'
  }
}

/** One device authorization, as the create call returns it. */
export interface OpenDesignDeviceAuthorization {
  deviceId: string
  userCode: string
  activationUrl: string
  deviceSecret: string
  expiresAt: number
  pollIntervalSeconds: number
}

function errorMessageOf(json: unknown, text: string): string {
  const record = asJsonRecord(json)
  const error = record.error ?? record.message
  if (typeof error === 'string' && error !== '') return error.slice(0, 200)
  if (typeof error === 'object' && error !== null) {
    const nested = (error as Record<string, unknown>).message
    if (typeof nested === 'string' && nested !== '') return nested.slice(0, 200)
  }
  return text.slice(0, 200)
}

/** Step 1: create one device authorization. */
export async function startOpenDesignDeviceAuth(
  fetchFn: typeof fetch,
  {
    apiBase = AMR_API_BASE,
    host,
    signal,
    timeoutMs = DEFAULT_OAUTH_HTTP_TIMEOUT_MS,
  }: { apiBase?: string; host: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<OpenDesignDeviceAuthorization> {
  const result = await sendJSON(fetchFn, `${trimBase(apiBase)}${DEVICE_AUTHORIZATIONS_PATH}`, {
    method: 'POST',
    body: { host, profile: DEVICE_CLIENT_PROFILE, cliVersion: DEVICE_CLIENT_NAME },
    signal,
    timeoutMs,
  })
  if (!result.ok) {
    const detail = errorMessageOf(result.json, result.text)
    throw new OpenDesignOAuthError(
      `Device authorization failed: HTTP ${result.status}${detail === '' ? '' : ` - ${detail}`}`,
      { status: result.status },
    )
  }
  const payload = asJsonRecord(result.json)
  const deviceId = nonEmpty(payload.deviceId)
  const userCode = nonEmpty(payload.userCode)
  const activationUrl = nonEmpty(payload.activationUrl)
  const deviceSecret = nonEmpty(payload.deviceSecret)
  // Validate payload shape rather than trusting HTTP 201 alone.
  if (deviceId === undefined || userCode === undefined || activationUrl === undefined || deviceSecret === undefined) {
    throw new OpenDesignOAuthError('The service returned an incomplete device authorization', { status: result.status })
  }
  const expiresAtMs = Date.parse(String(payload.expiresAt ?? ''))
  return {
    deviceId,
    userCode,
    activationUrl,
    deviceSecret,
    expiresAt: Number.isFinite(expiresAtMs) && expiresAtMs > 0
      ? expiresAtMs
      : Date.now() + seconds(payload.expiresIn, DEFAULT_DEVICE_EXPIRES_SECONDS) * 1000,
    pollIntervalSeconds: seconds(payload.pollIntervalSeconds, DEFAULT_POLL_INTERVAL_SECONDS),
  }
}

export type OpenDesignDevicePoll =
  | { pending: true }
  | { pending: false; credentials: OpenDesignOAuthCredentials }

/**
 * Step 3: one poll of the device grant. Presence of `runtimeKey` and `controlKey`
 * indicates approval regardless of `status`; any non-pending status without keys is terminal.
 */
export async function pollOpenDesignDevice(
  fetchFn: typeof fetch,
  authorization: Pick<OpenDesignDeviceAuthorization, 'deviceId' | 'deviceSecret'>,
  {
    apiBase = AMR_API_BASE,
    signal,
    timeoutMs = DEFAULT_OAUTH_HTTP_TIMEOUT_MS,
  }: { apiBase?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<OpenDesignDevicePoll> {
  const result = await sendJSON(
    fetchFn,
    `${trimBase(apiBase)}${DEVICE_AUTHORIZATIONS_PATH}/${encodeURIComponent(authorization.deviceId)}/token`,
    { method: 'POST', body: { deviceSecret: authorization.deviceSecret }, signal, timeoutMs },
  )
  const payload = asJsonRecord(result.json)
  if (result.ok) {
    const runtimeKey = nonEmpty(payload.runtimeKey)
    const controlKey = nonEmpty(payload.controlKey)
    if (runtimeKey !== undefined && controlKey !== undefined) {
      const user = typeof payload.user === 'object' && payload.user !== null && !Array.isArray(payload.user)
        ? payload.user as Record<string, unknown>
        : undefined
      const userId = nonEmpty(user?.id)
      const userEmail = nonEmpty(user?.email)
      const userName = nonEmpty(user?.name)
      const userPlan = nonEmpty(user?.plan)
      return {
        pending: false,
        credentials: {
          kind: 'oauth',
          controlKey,
          runtimeKey,
          addedAt: Date.now(),
          ...(user === undefined ? {} : {
            user: {
              ...(userId === undefined ? {} : { id: userId }),
              ...(userEmail === undefined ? {} : { email: userEmail }),
              ...(userName === undefined ? {} : { name: userName }),
              ...(userPlan === undefined ? {} : { plan: userPlan }),
            },
          }),
        },
      }
    }
    const status = nonEmpty(payload.status) ?? ''
    if (status === 'pending' || status === '') return { pending: true }
    throw new OpenDesignOAuthError(`The authorization was ${status}.`, { status: result.status, code: status })
  }
  const detail = errorMessageOf(result.json, result.text)
  throw new OpenDesignOAuthError(
    detail === '' ? `Authorization poll failed: HTTP ${result.status}` : detail,
    { status: result.status },
  )
}

export type OpenDesignLoginStatus = DeviceLoginStatus

export interface OpenDesignLoginFlow extends DeviceLoginFlow {}

export interface OpenDesignLoginOptions {
  fetchFn: typeof fetch
  /** AMR control-plane base; a test seam and a deployment override. */
  apiBase?: string
  /** This machine's name, recorded on the authorization the console lists. */
  host(): string
  /** Persist a newly signed-in account; throws make the flow fail. */
  onLogin(credentials: OpenDesignOAuthCredentials): Promise<void>
  logger?: { warn(message: string, ...args: unknown[]): void }
}

/** Card-driven AMR device-authorization sign-in manager. */
export class OpenDesignLoginManager extends DeviceLoginManager<
  { deviceId: string; deviceSecret: string },
  { credentials: OpenDesignOAuthCredentials },
  OpenDesignOAuthCredentials
> {
  constructor(options: OpenDesignLoginOptions) {
    const apiBaseOpt = options.apiBase === undefined ? {} : { apiBase: options.apiBase }
    super({
      idPrefix: 'opendesign',
      logTag: 'opendesign',
      expiredMessage: 'The device authorization expired. Start sign-in again.',
      logger: options.logger,
      notFoundError: (message) => new OpenDesignOAuthError(message, { code: 'login_not_found' }),
      start: async (signal) => {
        const device = await startOpenDesignDeviceAuth(options.fetchFn, {
          ...apiBaseOpt,
          host: options.host(),
          ...(signal === undefined ? {} : { signal }),
        })
        return {
          userCode: device.userCode,
          verificationUri: device.activationUrl,
          expiresAt: device.expiresAt,
          intervalSeconds: device.pollIntervalSeconds,
          state: { deviceId: device.deviceId, deviceSecret: device.deviceSecret },
        }
      },
      poll: (state, pollOptions) => pollOpenDesignDevice(options.fetchFn, state, { ...apiBaseOpt, ...pollOptions }),
      // A status word (denied/expired) or 404/410 is terminal; transport errors and 5xx keep polling.
      isTerminalPollError: (error) =>
        error instanceof OpenDesignOAuthError
        && (error.code !== undefined || error.status === 404 || error.status === 410),
      finalize: (_state, ready) => ready.credentials,
      onLogin: (credentials) => options.onLogin(credentials),
      aliasOf: (credentials) => credentials.user?.name ?? credentials.user?.email ?? 'OpenDesign',
    })
  }
}
