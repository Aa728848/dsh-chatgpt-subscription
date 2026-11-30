/** Official xAI OAuth 2.0 device flow and refresh, as used by Grok Build. */
import type { GrokLoginDto } from '../../../shared/grok-contracts.ts'
import { GROK_BUILD_CLIENT_VERSION, GROK_OAUTH_CLIENT_ID, GROK_OAUTH_ISSUER, GROK_OAUTH_REFERRER, GROK_OAUTH_SCOPES } from './types.ts'
import { parseGrokCredentials, type GrokCredentialStore, type GrokCredentials } from './token-store.ts'

interface Discovery {
  tokenEndpoint: string
  deviceEndpoint: string
}

interface PendingLogin {
  deviceCode: string
  userCode: string
  verificationUri: string | null
  expiresAt: number
  intervalMs: number
  nextPollAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}
const discoveryCache = new Map<string, Promise<Discovery>>()

async function discover(issuer: string, fetchFn: typeof fetch): Promise<Discovery> {
  const cached = discoveryCache.get(issuer)
  if (cached !== undefined) return cached
  const pending = (async () => {
    const response = await fetchFn(issuer.replace(/\/$/, '') + '/.well-known/openid-configuration', {
      headers: { accept: 'application/json' },
    })
    if (!response.ok) throw new Error('xAI OAuth discovery returned HTTP ' + response.status)
    const body = await response.json() as unknown
    if (!isRecord(body)) throw new Error('xAI OAuth discovery returned an invalid document.')
    const tokenEndpoint = text(body.token_endpoint)
    const deviceEndpoint = text(body.device_authorization_endpoint)
    if (tokenEndpoint === null || deviceEndpoint === null) throw new Error('xAI OAuth discovery is missing an endpoint.')
    return { tokenEndpoint, deviceEndpoint }
  })()
  discoveryCache.set(issuer, pending)
  try { return await pending } catch (error) { discoveryCache.delete(issuer); throw error }
}

function decodeIdentity(idToken: string | null): string | null {
  if (idToken === null) return null
  const part = idToken.split('.')[1]
  if (part === undefined) return null
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown
    if (!isRecord(payload)) return null
    return text(payload.email) ?? text(payload.sub)
  } catch { return null }
}

function tokenCredentials(body: Record<string, unknown>, previous?: GrokCredentials): GrokCredentials {
  const accessToken = text(body.access_token)
  if (accessToken === null) throw new Error('xAI OAuth token response contained no access_token.')
  const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : null
  return parseGrokCredentials({
    mode: 'subscription',
    accessToken,
    refreshToken: text(body.refresh_token) ?? previous?.refreshToken ?? null,
    expiresAt: expiresIn === null ? previous?.expiresAt ?? null : Date.now() + expiresIn * 1000,
    issuer: previous?.issuer ?? GROK_OAUTH_ISSUER,
    clientId: previous?.clientId ?? GROK_OAUTH_CLIENT_ID,
    accountLabel: decodeIdentity(text(body.id_token)) ?? previous?.accountLabel ?? null,
    authenticatedAt: Date.now(),
  })
}

function form(values: Record<string, string>): URLSearchParams {
  return new URLSearchParams(values)
}

export class GrokLoginManager {
  private readonly store: GrokCredentialStore
  private pending: PendingLogin | null = null
  private phase: GrokLoginDto = { state: 'idle', verificationUri: null, userCode: null, expiresAt: null, error: null }
  private refreshInFlight: Promise<GrokCredentials> | null = null

  constructor(store: GrokCredentialStore, private readonly onAuthenticated?: (credentials: GrokCredentials) => Promise<void>) { this.store = store }

  status(): GrokLoginDto {
    if (this.phase.state === 'pending' && this.pending !== null && Date.now() >= this.pending.expiresAt) {
      this.pending = null
      this.phase = { state: 'error', verificationUri: null, userCode: null, expiresAt: null, error: 'The Grok sign-in code expired. Start again.' }
    }
    return { ...this.phase }
  }

  async start(fetchFn: typeof fetch = fetch): Promise<GrokLoginDto> {
    this.phase = { state: 'idle', verificationUri: null, userCode: null, expiresAt: null, error: null }
    try {
      const found = await discover(GROK_OAUTH_ISSUER, fetchFn)
      const response = await fetchFn(found.deviceEndpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          'x-grok-client-version': GROK_BUILD_CLIENT_VERSION,
          'x-grok-client-surface': 'ui',
        },
        body: form({
          client_id: GROK_OAUTH_CLIENT_ID,
          scope: GROK_OAUTH_SCOPES.join(' '),
          referrer: GROK_OAUTH_REFERRER,
        }).toString(),
      })
      const body = await response.json().catch(() => null) as unknown
      if (!response.ok || !isRecord(body)) {
        const description = isRecord(body) ? text(body.error_description) ?? text(body.error) : null
        throw new Error(description ?? ('xAI device authorization returned HTTP ' + response.status))
      }
      const deviceCode = text(body.device_code)
      const userCode = text(body.user_code)
      const verificationUri = text(body.verification_uri_complete) ?? text(body.verification_uri)
      if (deviceCode === null || userCode === null || verificationUri === null) throw new Error('xAI device authorization response was incomplete.')
      const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 600
      const interval = typeof body.interval === 'number' && body.interval > 0 ? body.interval : 5
      this.pending = {
        deviceCode,
        userCode,
        verificationUri,
        expiresAt: Date.now() + expiresIn * 1000,
        intervalMs: interval * 1000,
        nextPollAt: Date.now() + interval * 1000,
      }
      this.phase = { state: 'pending', verificationUri, userCode, expiresAt: this.pending.expiresAt, error: null }
      return this.status()
    } catch (error) {
      this.pending = null
      const message = error instanceof Error ? error.message : String(error)
      this.phase = { state: 'error', verificationUri: null, userCode: null, expiresAt: null, error: message }
      return this.status()
    }
  }

  async poll(fetchFn: typeof fetch = fetch): Promise<GrokLoginDto> {
    const pending = this.pending
    if (pending === null) return this.status()
    if (Date.now() < pending.nextPollAt) return this.status()
    pending.nextPollAt = Date.now() + pending.intervalMs
    try {
      const found = await discover(GROK_OAUTH_ISSUER, fetchFn)
      const response = await fetchFn(found.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: pending.deviceCode,
          client_id: GROK_OAUTH_CLIENT_ID,
        }).toString(),
      })
      const body = await response.json().catch(() => null) as unknown
      if (!isRecord(body)) throw new Error('xAI device token response was invalid.')
      const error = text(body.error)
      if (error === 'authorization_pending') return this.status()
      if (error === 'slow_down') {
        pending.intervalMs += 5000
        return this.status()
      }
      if (!response.ok || error !== null) {
        throw new Error(text(body.error_description) ?? error ?? ('xAI device token returned HTTP ' + response.status))
      }
      const credentials = tokenCredentials(body)
      if (this.onAuthenticated !== undefined) await this.onAuthenticated(credentials)
      else await this.store.write(credentials)
      this.pending = null
      this.phase = { state: 'complete', verificationUri: null, userCode: null, expiresAt: null, error: null }
      return this.status()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.pending = null
      this.phase = { state: 'error', verificationUri: null, userCode: null, expiresAt: null, error: message }
      return this.status()
    }
  }

  async refresh(credentials: GrokCredentials, fetchFn: typeof fetch = fetch): Promise<GrokCredentials> {
    if (credentials.mode !== 'subscription' || credentials.refreshToken === null) return credentials
    if (this.refreshInFlight !== null) return this.refreshInFlight
    this.refreshInFlight = (async () => {
      const next = await refreshGrokCredentials(credentials, fetchFn)
      await this.store.write(next)
      return next
    })()
    try { return await this.refreshInFlight } finally { this.refreshInFlight = null }
  }
}

/** Pure token refresh used by both the single-account flow and the account pool. */
export async function refreshGrokCredentials(credentials: GrokCredentials, fetchFn: typeof fetch = fetch): Promise<GrokCredentials> {
  if (credentials.mode !== 'subscription' || credentials.refreshToken === null) return credentials
  const issuer = credentials.issuer ?? GROK_OAUTH_ISSUER
  const found = await discover(issuer, fetchFn)
  const response = await fetchFn(found.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form({
      grant_type: 'refresh_token',
      refresh_token: credentials.refreshToken!,
      client_id: credentials.clientId ?? GROK_OAUTH_CLIENT_ID,
    }).toString(),
  })
  const body = await response.json().catch(() => null) as unknown
  if (!response.ok || !isRecord(body)) {
    const description = isRecord(body) ? text(body.error_description) ?? text(body.error) : null
    throw new Error(description ?? ('xAI token refresh returned HTTP ' + response.status))
  }
  return tokenCredentials(body, credentials)
}
