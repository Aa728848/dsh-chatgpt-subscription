/**
 * Claude subscription OAuth sign-in.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import {
  CALLBACK_PATH,
  CALLBACK_PORT_ATTEMPTS,
  DEFAULT_CALLBACK_PORT,
  LOGIN_TIMEOUT_MS,
  OAUTH_CLIENT_ID,
  OAUTH_MANUAL_REDIRECT_URI,
  OAUTH_REFRESH_FALLBACK_SCOPES,
  OAUTH_SCOPES,
  OAUTH_TOKEN_URL,
  loopbackRedirectUri,
  oauthAuthorizeUrl,
} from './types.ts'

/**
 * Credential shape owned by token-store.ts, imported rather than copied. A local
 * copy drifts silently: the store requires a `scopes` ARRAY containing
 * `user:inference`, so a `scope` string would parse as unentitled.
 */
import type { ClaudeAccountInfo, ClaudeCredentials } from './token-store.ts'

export type { ClaudeCredentials }

/**
 * The two methods this module needs. `read` returning null is signed-out, not an
 * error; storage layout and settings remain the caller's concern.
 */
export interface ClaudeTokenStore {
  read(): Promise<ClaudeCredentials | null>
  write(credentials: ClaudeCredentials): Promise<void>
}

/** The one interface the loopback listener is ever bound to. */
export const LOOPBACK_HOST = '127.0.0.1'

/** Ceiling for one token-endpoint call. */
const OAUTH_TIMEOUT_MS = 30_000
/** Refresh when the access token has this little left; not in types.ts. */
const REFRESH_MARGIN_MS = 300_000
/** Attempts one refresh gets, including the first. */
const REFRESH_MAX_ATTEMPTS = 3
/** First backoff step; doubled per attempt. */
const REFRESH_BACKOFF_BASE_MS = 1_000
/** Statuses that mean "the endpoint is busy", not "the credential is dead". */
const RETRYABLE_TOKEN_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 529])
/** Body error codes that are a verdict on the grant rather than a hiccup. */
const FINAL_GRANT_CODES = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client', 'invalid_scope'])

/**
 * No verified registered callback port exists. Null makes the flow probe for a
 * free port; a guessed port would send the browser where nothing can bind.
 */
const REGISTERED_CALLBACK_PORT: number | null = null

/** Raised when the credential is dead and only a new sign-in can fix it. */
export class ClaudeUnauthorizedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ClaudeUnauthorizedError'
  }
}

/** Raised when a transient failure outlived its retry budget. */
export class ClaudeRetryableError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message)
    this.name = 'ClaudeRetryableError'
  }
}

/** base64url without padding: the only encoding OAuth and PKCE want. */
function base64Url(buffer: Buffer): string {
  return buffer.toString('base64url')
}

/**
 * Scrub server-echoed secret strings before a message reaches a status object,
 * log or bug report. Values shorter than four characters are skipped.
 */
function redactSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let redacted = message
  for (const secret of secrets) {
    if (secret === undefined || secret.length < 4) continue
    redacted = redacted.replaceAll(secret, '[redacted]')
  }
  return redacted
}

/** A JSON object, or undefined for anything else. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** A non-empty string, or undefined. */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Unwrap both OAuth error shapes and return only the code and description; a
 * body must not smuggle other fields into an error message.
 */
function oauthErrorFields(payload: unknown): { code: string; description: string } {
  const root = asRecord(payload) ?? {}
  const nested = asRecord(root.error)
  if (nested !== undefined) {
    return {
      code: nonEmptyString(nested.type) ?? nonEmptyString(nested.code) ?? '',
      description: nonEmptyString(nested.message) ?? nonEmptyString(nested.error_description) ?? '',
    }
  }
  return {
    code: nonEmptyString(root.error) ?? '',
    description: nonEmptyString(root.error_description) ?? nonEmptyString(root.error_message) ?? '',
  }
}

/** Combine a caller signal with a local timeout; whichever fires first wins. */
function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Node reports IPv4 over IPv6 as ::ffff:127.0.0.1, so both spellings are local. */
function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return true
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)
  if (mapped !== null && mapped[1] !== undefined) return mapped[1].startsWith('127.')
  return false
}

/** The secrets one authorize request is built from. */
export interface PkceMaterial {
  /** SECRET. Never placed in a URL, a log, or an error. */
  verifier: string
  /** The only half of the pair that belongs in the authorize URL. */
  challenge: string
  /** Independent anti-forgery value; NOT derived from the verifier. */
  state: string
}

/**
 * PKCE S256 material: 32 random bytes (RFC 7636 entropy ceiling) as base64url;
 * the challenge is its SHA-256 in the same encoding.
 */
export function generatePkceMaterial(): PkceMaterial {
  const verifier = base64Url(randomBytes(32))
  const challenge = base64Url(createHash('sha256').update(verifier).digest())
  const state = base64Url(randomBytes(24))
  return { verifier, challenge, state }
}

/** Account facts a token response may name, in the sibling store's own spelling. */
export type TokenAccount = ClaudeAccountInfo

/** One parsed token response, in the shape the credential store consumes. */
export interface OAuthTokenResult {
  accessToken: string
  /** Empty string when the endpoint did not report one; see A3. */
  refreshToken: string
  expiresAt: number
  expiresIn: number
  /** Empty when the endpoint reported no scope at all. */
  scopes: string[]
  account: TokenAccount
}

/**
 * Split a scope value into the stored array. Both the RFC 6749 space-delimited
 * string and the SDK array are accepted, matching the store.
 */
function parseScopes(value: unknown): string[] {
  const entries = typeof value === 'string' ? value.split(/\s+/) : Array.isArray(value) ? value : []
  const scopes: string[] = []
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    const scope = entry.trim()
    if (scope !== '') scopes.push(scope)
  }
  return scopes
}

/**
 * Read the account block using the wire's own keys (`uuid`, `email_address`);
 * renaming here would make identity disagree with the store.
 */
function parseAccount(record: Record<string, unknown>): TokenAccount {
  const account = asRecord(record.account)
  if (account === undefined) return {}
  const uuid = nonEmptyString(account.uuid)
  const email = nonEmptyString(account.email_address)
  return {
    ...(uuid === undefined ? {} : { uuid }),
    ...(email === undefined ? {} : { email_address: email }),
  }
}

/**
 * Parse a token response defensively. A missing access token is fatal, and an
 * exchange missing its refresh token is fatal; a refresh response may omit it.
 */
function parseTokenResponse(record: Record<string, unknown>, options: { requireRefreshToken: boolean }): OAuthTokenResult {
  const accessToken = nonEmptyString(record.access_token)
  if (accessToken === undefined) throw new Error('The Claude token endpoint did not return an access token.')
  const refreshToken = nonEmptyString(record.refresh_token) ?? ''
  if (options.requireRefreshToken && refreshToken === '') {
    throw new Error('The Claude token endpoint did not return a refresh token.')
  }

  const rawExpiresIn = Number(record.expires_in)
  if (!Number.isFinite(rawExpiresIn) || rawExpiresIn <= 0) {
    throw new Error('The Claude token endpoint returned an invalid token lifetime.')
  }
  const expiresIn = Math.min(Math.max(Math.round(rawExpiresIn), 300), 31_536_000)

  return {
    accessToken,
    refreshToken,
    // The 5-minute margin lives in this arithmetic, exactly as the reference
    // expresses it: the credential is treated as expiring early, so a request
    // that starts just before the boundary never carries a dead token.
    expiresAt: Date.now() + expiresIn * 1000 - REFRESH_MARGIN_MS,
    expiresIn,
    // Always store the list form. An omitted scope field means empty, not the requested
    // set; the store refuses missing user:inference rather than inventing entitlement.
    scopes: parseScopes(record.scope),
    account: parseAccount(record),
  }
}

interface TokenRequestOptions {
  fetchFn?: typeof fetch
  signal?: AbortSignal
}

/**
 * POST one grant and classify the answer: 401/403 or a final grant code is dead;
 * transient status/transport is retryable; everything else is an error.
 */
async function postTokenGrant(
  body: Record<string, string>,
  options: TokenRequestOptions,
  requireRefreshToken: boolean,
  /** Every secret this request carried, scrubbed out of any message derived from the response. */
  secrets: readonly (string | undefined)[],
): Promise<OAuthTokenResult> {
  const fetchFn = options.fetchFn ?? fetch
  let response: Response
  try {
    response = await fetchFn(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: withTimeout(options.signal, OAUTH_TIMEOUT_MS),
    })
  } catch (error) {
    // A transport failure says nothing about the credential, so it is retryable.
    throw new ClaudeRetryableError('Could not reach the Claude token endpoint.', error)
  }

  const payload: unknown = await response.json().catch(() => undefined)
  const record = asRecord(payload) ?? {}
  const { code, description } = oauthErrorFields(payload)
  const detail = description === '' ? '' : ': ' + redactSecrets(description, secrets)

  if (response.ok) {
    const result = parseTokenResponse(record, { requireRefreshToken })
    return { ...result, account: result.account }
  }
  if (response.status === 401 || response.status === 403 || FINAL_GRANT_CODES.has(code)) {
    throw new ClaudeUnauthorizedError(
      detail === ''
        ? 'Claude rejected the sign-in (HTTP ' + response.status + '). Sign in again.'
        : 'Claude rejected the sign-in' + detail + '. Sign in again.',
    )
  }
  if (!RETRYABLE_TOKEN_STATUSES.has(response.status) && response.status < 500) {
    throw new ClaudeUnauthorizedError(
      'The Claude token endpoint refused the request (HTTP ' + response.status + ')' + detail + '.',
    )
  }
  throw new ClaudeRetryableError('The Claude token endpoint failed (HTTP ' + response.status + ')' + detail + '.')
}

/** Exchange an authorization code, using the redirect URI recorded on the flow that issued it. */
export async function exchangeAuthorizationCode(
  params: { code: string; state: string; verifier: string; redirectUri: string },
  options: TokenRequestOptions = {},
): Promise<OAuthTokenResult> {
  return postTokenGrant({
    grant_type: 'authorization_code',
    client_id: OAUTH_CLIENT_ID,
    code: params.code,
    state: params.state,
    redirect_uri: params.redirectUri,
    code_verifier: params.verifier,
  }, options, true, [params.code, params.verifier, params.state])
}

/**
 * Refresh scope, never broader than the grant. RFC 6749 section 6 forbids asking
 * for a scope the resource owner did not grant; the authorize set would fail
 * with invalid_scope. Recorded scopes win; the fallback excludes create_api_key.
 */
export function refreshScopeFor(grantedScopes: readonly string[] | undefined): string {
  const scopes: string[] = []
  for (const entry of grantedScopes ?? []) {
    const scope = entry.trim()
    if (scope !== '' && !scopes.includes(scope)) scopes.push(scope)
  }
  return scopes.length > 0 ? scopes.join(' ') : OAUTH_REFRESH_FALLBACK_SCOPES
}

/**
 * Refresh with bounded retries. Only transient statuses and transport failures
 * retry; a final verdict or an ambiguous spent grant stops immediately so a
 * rotating refresh token is not resent.
 */
export async function refreshAccessToken(
  refreshToken: string,
  options: TokenRequestOptions & { grantedScopes?: readonly string[] } = {},
): Promise<OAuthTokenResult> {
  const body = {
    grant_type: 'refresh_token',
    client_id: OAUTH_CLIENT_ID,
    refresh_token: refreshToken,
    scope: refreshScopeFor(options.grantedScopes),
  }
  let lastError: unknown
  for (let attempt = 0; attempt < REFRESH_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await postTokenGrant(body, options, false, [refreshToken])
    } catch (error) {
      // ONLY a transient failure is retried. Anything else - a final verdict, or
      // a 2xx whose body could not be parsed - may mean the grant was already
      // spent: resending the same rotating refresh token then earns
      // invalid_grant, and the account is taken out of rotation over a refresh
      // that actually succeeded.
      if (!(error instanceof ClaudeRetryableError)) throw error
      lastError = error
    }
    if (attempt < REFRESH_MAX_ATTEMPTS - 1) {
      await sleep(REFRESH_BACKOFF_BASE_MS * 2 ** attempt, options.signal)
    }
  }
  throw lastError instanceof ClaudeRetryableError
    ? lastError
    : new ClaudeRetryableError('Claude token refresh failed after retries.', lastError)
}

/** One in-flight refresh, so concurrent callers share a single rotation. */
let inFlightRefresh: Promise<ClaudeCredentials> | null = null

export interface EnsureTokenOptions {
  fetchFn?: typeof fetch
  signal?: AbortSignal
  /** Refresh even when the stored token still looks valid. */
  force?: boolean
}

/**
 * Merge refreshed account facts over stored ones. A refresh may omit the account
 * block; the stored identity then remains the best answer.
 */
function mergeAccount(next: TokenAccount, current: TokenAccount | undefined): TokenAccount {
  const uuid = next.uuid ?? current?.uuid
  const emailAddress = next.email_address ?? current?.email_address
  const emailAddressCamel = next.emailAddress ?? current?.emailAddress
  return {
    ...(uuid === undefined ? {} : { uuid }),
    ...(emailAddress === undefined ? {} : { email_address: emailAddress }),
    ...(emailAddressCamel === undefined ? {} : { emailAddress: emailAddressCamel }),
  }
}

/**
 * Return a usable credential, refreshing and persisting first when needed.
 * Single-flight is correctness: the refresh token rotates, so concurrent
 * refreshes would spend it twice and invalidate one result.
 */
export async function ensureAccessToken(
  store: ClaudeTokenStore,
  options: EnsureTokenOptions = {},
): Promise<ClaudeCredentials> {
  const credentials = await store.read()
  if (credentials === null) {
    throw new ClaudeUnauthorizedError('Not signed in to Claude. Sign in from Settings > Claude.')
  }

  // Refreshing a token that still has margin left would rotate the credential
  // for nothing and invalidate the one in flight elsewhere.
  if (options.force !== true && credentials.expiresAt - Date.now() > 0) return credentials

  if (inFlightRefresh !== null) return inFlightRefresh

  const pending = (async (): Promise<ClaudeCredentials> => {
    try {
      const token = await refreshAccessToken(credentials.refreshToken, {
        ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(credentials.scopes === undefined ? {} : { grantedScopes: credentials.scopes }),
      })
      const account = mergeAccount(token.account, credentials.account)
      const next: ClaudeCredentials = {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken === '' ? credentials.refreshToken : token.refreshToken,
        expiresAt: token.expiresAt,
        // The scopes the credential already carries are KEPT when the refresh
        // reports none, for the same reason the refresh token is: dropping
        // 'user:inference' would make the store refuse a credential that is
        // still perfectly good. See isSubscriptionCredential in the sibling.
        scopes: token.scopes.length > 0 ? token.scopes : (credentials.scopes ?? []),
        ...(credentials.subscriptionType === undefined ? {} : { subscriptionType: credentials.subscriptionType }),
        ...(Object.keys(account).length === 0 ? {} : { account }),
      }
      await store.write(next)
      return next
    } finally {
      inFlightRefresh = null
    }
  })()

  inFlightRefresh = pending
  return pending
}

/** Best-effort browser launch; the caller always renders the URL, so failure stays recoverable. */
export function openBrowser(url: string): void {
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref()
    } else if (process.platform === 'win32') {
      // 'start' is a cmd builtin whose first quoted argument is the window
      // title, hence the empty "" before the URL — without it the URL itself is
      // consumed as that title and nothing opens.
      spawn('cmd', ['/c', 'start', '""', '"' + url + '"'], {
        stdio: 'ignore',
        detached: true,
        windowsVerbatimArguments: true,
      }).on('error', () => undefined).unref()
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref()
    }
  } catch {
    // Best effort by construction: the URL is shown, so nothing is lost.
  }
}

/** Which redirect URI an authorization request was issued for. */
export type LoginMode = 'manual' | 'loopback'

/** Where a flow currently stands. */
export type LoginStatus = 'idle' | 'pending' | 'exchanging' | 'complete' | 'error'

/**
 * One sign-in attempt. Mode, redirect URI, verifier and state are fixed at
 * creation because the in-flight authorization request is bound to all four.
 */
export interface LoginFlow {
  flowId: string
  /** Immutable for this flow's lifetime; switching mode starts a new flow. */
  readonly mode: LoginMode
  /** The URI the authorize request carried; the ONLY one the exchange may send. */
  readonly redirectUri: string
  /** SECRET. */
  readonly verifier: string
  /** A one-time forgery token, not a credential — but still never logged. */
  readonly state: string
  readonly createdAt: number
  /** Where the exchange is in its single-flight lifecycle. */
  exchanging: 'idle' | 'in-progress' | 'done'
}

/**
 * Pollable sign-in status. No secret may appear here: the object is serialized
 * straight into an HTTP response, and tests enforce that.
 */
export interface LoginFlowStatus {
  status: LoginStatus
  /** Correlates a status reading with the flow the user started. */
  flowId?: string
  /** Not a secret: it is the value that goes INTO the browser. */
  authUrl?: string
  mode?: LoginMode
  /** Which redirect URI is armed, for the card to display. */
  redirectUri?: string
  hint?: string
  error?: string
  /** Why a loopback attempt degraded to manual. */
  fallbackReason?: string
  createdAt?: number
  completedAt?: number
}

/** Everything a caller may override, so tests never touch the network or a browser. */
export interface BeginLoginOptions {
  /** Not a credential: it decides which redirect URI the flow is issued for. */
  mode?: LoginMode
  /** Injected so tests do not depend on machine state or on a real browser. */
  fetchFn?: typeof fetch
  openBrowser?: (url: string) => void
  /** Injected so a test can drive a callback against a listener it controls. */
  listen?: (port: number, host: string) => Promise<Server>
  /** Injected so a test can make a port look unavailable. */
  probe?: (port: number) => Promise<boolean>
  /** Ceiling for this attempt; defaults to LOGIN_TIMEOUT_MS from types.ts. */
  timeoutMs?: number
}

/** Internal state for the flow the process is currently on. */
interface ActiveFlowState {
  flow: LoginFlow
  status: LoginFlowStatus
  controller: AbortController
  server: Server | null
  timer: NodeJS.Timeout | null
  fetchFn: typeof fetch | undefined
  store: ClaudeTokenStore
}

let active: ActiveFlowState | null = null
/**
 * Keep the last settled status after release, so the card still sees the outcome
 * instead of the flow reverting to idle.
 */
let lastStatus: LoginFlowStatus = { status: 'idle' }

/** Copy of the current or last sign-in status; callers cannot mutate the live surface. */
export function getLoginStatus(): LoginFlowStatus {
  return active === null ? { ...lastStatus } : { ...active.status }
}

/**
 * Bind the callback on IPv4 loopback only. Asserting 127.0.0.1 prevents a
 * listener on :: or 0.0.0.0 from answering on other interfaces.
 */
function listenOn(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      const address = server.address()
      if (address === null || typeof address === 'string' || address.family !== 'IPv4') {
        server.close()
        reject(new Error('The Claude sign-in callback listener did not bind IPv4 loopback.'))
        return
      }
      resolve(server)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, LOOPBACK_HOST)
  })
}

/**
 * Probe the same 127.0.0.1 the real listener uses, never localhost or a bare
 * port; a port free on another interface is not free here.
 */
function isPortUsable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = http.createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen(port, LOOPBACK_HOST)
  })
}

/**
 * First usable loopback port. Null is a signal to fall back to manual entry, not
 * a hard error, and the probe stops at the first usable port.
 */
export async function resolveCallbackPort(
  probe: (port: number) => Promise<boolean> = isPortUsable,
  attempts = CALLBACK_PORT_ATTEMPTS,
): Promise<number | null> {
  if (REGISTERED_CALLBACK_PORT !== null && await probe(REGISTERED_CALLBACK_PORT)) {
    return REGISTERED_CALLBACK_PORT
  }
  for (let offset = 0; offset < attempts; offset += 1) {
    const port = DEFAULT_CALLBACK_PORT + offset
    if (port > 65535) return null
    if (await probe(port)) return port
  }
  return null
}

/** HTML page the browser lands on; escaped, no-store, connection closed. */
function writeHtml(response: ServerResponse, status: number, message: string): Promise<void> {
  const escaped = message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  })
  return new Promise((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    response.once('finish', done)
    response.once('close', done)
    response.end('<!doctype html><meta charset="utf-8"><title>Claude sign-in</title><h1>' + escaped + '</h1>')
  })
}

/**
 * Claim the flow's one exchange with compare-and-set on `exchanging`. A browser
 * callback and a pasted code can race; both must not redeem the same code.
 */
function beginExchange(flow: LoginFlow): { ok: true } | { ok: false; reason: 'in-progress' | 'settled' } {
  if (active === null || active.flow.flowId !== flow.flowId) return { ok: false, reason: 'settled' }
  if (flow.exchanging === 'done') return { ok: false, reason: 'settled' }
  if (flow.exchanging === 'in-progress') return { ok: false, reason: 'in-progress' }
  flow.exchanging = 'in-progress'
  return { ok: true }
}

function finishExchange(flow: LoginFlow): void {
  if (flow.exchanging === 'in-progress') flow.exchanging = 'done'
}

/**
 * Keep a settled flow readable for a bounded window, then release its port. A
 * completed flow keeps its listener so a late duplicate callback gets 410.
 */
function rearmReap(flow: LoginFlow): void {
  const state = active
  if (state === null || state.flow.flowId !== flow.flowId) return
  if (state.timer !== null) clearTimeout(state.timer)
  const timer = setTimeout(() => {
    const current = active
    if (current === null || current.flow.flowId !== flow.flowId) return
    releaseFlow()
  }, LOGIN_TIMEOUT_MS)
  timer.unref()
  state.timer = timer
}

/** Stop the flow, keep its last status, release the listener and its keep-alive connections. */
function releaseFlow(): void {
  const state = active
  if (state === null) return
  lastStatus = { ...state.status }
  if (state.timer !== null) {
    clearTimeout(state.timer)
    state.timer = null
  }
  const server = state.server
  state.server = null
  if (server !== null) {
    server.close()
    server.closeAllConnections()
  }
  state.controller.abort()
  active = null
}

/**
 * Run the exchange the CAS winner owns. Its HTTP status describes the flow; the
 * loser learns the winner's outcome rather than performing a second exchange.
 */
async function runExchange(
  flow: LoginFlow,
  code: string,
): Promise<{ ok: true } | { ok: false; error: Error }> {
  const state = active
  if (state === null || state.flow.flowId !== flow.flowId) {
    return { ok: false, error: new Error('Sign-in attempt is no longer active.') }
  }
  state.status = { ...state.status, status: 'exchanging' }
  try {
    const token = await exchangeAuthorizationCode({
      code,
      state: flow.state,
      verifier: flow.verifier,
      // The flow's own value. Never a resolved "current UI" URI.
      redirectUri: flow.redirectUri,
    }, {
      ...(state.fetchFn === undefined ? {} : { fetchFn: state.fetchFn }),
      signal: state.controller.signal,
    })
    const credentials: ClaudeCredentials = {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: token.expiresAt,
      scopes: token.scopes,
      ...(Object.keys(token.account).length === 0 ? {} : { account: token.account }),
    }
    await state.store.write(credentials)
    state.status = { ...state.status, status: 'complete', completedAt: Date.now() }
    rearmReap(flow)
    return { ok: true }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    state.status = { ...state.status, status: 'error', error: failure.message, completedAt: Date.now() }
    rearmReap(flow)
    return { ok: false, error: failure }
  } finally {
    finishExchange(flow)
  }
}

const SUCCESS_PAGE = 'Claude sign-in completed. You can close this window.'

/**
 * Loopback callback handler. Order is the security boundary: reject non-local
 * addresses first, then validate state, then claim the single exchange. A
 * request from elsewhere learns nothing, not even whether a sign-in is pending.
 */
function callbackHandler(request: IncomingMessage, response: ServerResponse): void {
  void (async (): Promise<void> => {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      await writeHtml(response, 403, 'This callback only answers on this machine.')
      return
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== CALLBACK_PATH) {
      await writeHtml(response, 404, 'Not found.')
      return
    }
    const state = active
    if (state === null) {
      await writeHtml(response, 410, 'This sign-in attempt has ended. Start a new one from DSH.')
      return
    }
    if (state.flow.exchanging === 'done') {
      // Settled: no exchange, and the caller no longer has the flow to settle.
      await writeHtml(response, 410, 'This sign-in attempt has already finished.')
      return
    }
    const providerError = url.searchParams.get('error_description') ?? url.searchParams.get('error')
    if (providerError !== null) {
      await writeHtml(response, 400, 'Claude did not complete the sign-in.')
      return
    }
    const code = url.searchParams.get('code')
    if (code === null || code === '') {
      await writeHtml(response, 400, 'This callback carried no authorization code.')
      return
    }
    if (url.searchParams.get('state') !== state.flow.state) {
      await writeHtml(response, 400, 'This callback did not match the pending sign-in request.')
      return
    }
    const claimed = beginExchange(state.flow)
    if (!claimed.ok) {
      // The browser and a pasted code raced here. The loser does NO exchange.
      await writeHtml(response, 409, 'Another Claude sign-in is already in progress.')
      return
    }
    const outcome = await runExchange(state.flow, code)
    if (outcome.ok) {
      await writeHtml(response, 200, SUCCESS_PAGE)
      return
    }
    await writeHtml(response, 500, 'Claude sign-in could not be completed. Return to DSH for details.')
  })()
}

/** A value a user pasted into the manual sign-in box, or why it was rejected. */
export type LoginInputResult =
  | { ok: true; code: string; state: string }
  | { ok: false; error: string }

function fromQuery(raw: string): LoginInputResult {
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw)
  const code = params.get('code')
  const state = params.get('state')
  if (code === null || code === '') return { ok: false, error: 'That input did not contain an authorization code.' }
  if (state === null || state === '') {
    return { ok: false, error: 'That input did not contain the state value. Copy the whole string Claude showed you.' }
  }
  return { ok: true, code, state }
}

/**
 * Parse a pasted callback value. Accept a full redirect URL, a code/state pair,
 * or a bare code; state is validated before anything is claimed or sent.
 */
export function resolveLoginInput(text: string): LoginInputResult {
  const value = text.trim()
  if (value === '') return { ok: false, error: 'Paste the authorization code Claude showed you.' }

  if (value.startsWith('http://') || value.startsWith('https://')) {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return { ok: false, error: 'That does not look like a valid sign-in URL.' }
    }
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    if (code === null || code === '') return { ok: false, error: 'That URL did not contain an authorization code.' }
    if (state === null || state === '') {
      return { ok: false, error: 'That URL did not contain a state value; copy the whole address.' }
    }
    return { ok: true, code, state }
  }

  if (value.includes('#')) {
    const parts = value.split('#')
    const code = parts[0] ?? ''
    const state = parts[1] ?? ''
    if (code === '' || state === '') {
      return { ok: false, error: 'That input was missing its code or its state half.' }
    }
    return { ok: true, code, state }
  }

  if (value.includes('code=')) return fromQuery(value)

  return {
    ok: false,
    error: 'That looks like a bare code. Copy the full string Claude showed you, including the part after the #.',
  }
}

/**
 * Exchange a pasted value. State is checked against the armed flow before the
 * exchange is claimed, so a mistyped paste leaves the flow usable.
 */
export async function submitLoginInput(
  text: string,
  options: { fetchFn?: typeof fetch } = {},
): Promise<{ ok: true } | { ok: false; error: string; httpStatus: number }> {
  const state = active
  if (state === null) return { ok: false, error: 'No Claude sign-in is in progress.', httpStatus: 410 }
  if (state.flow.exchanging === 'done') {
    return { ok: false, error: 'This Claude sign-in has already finished.', httpStatus: 410 }
  }

  const parsed = resolveLoginInput(text)
  if (!parsed.ok) return { ok: false, error: parsed.error, httpStatus: 400 }
  if (parsed.state !== state.flow.state) {
    return { ok: false, error: 'That code was issued for a different sign-in request.', httpStatus: 400 }
  }

  const claimed = beginExchange(state.flow)
  if (!claimed.ok) {
    return claimed.reason === 'in-progress'
      ? { ok: false, error: 'Another Claude sign-in is already in progress.', httpStatus: 409 }
      : { ok: false, error: 'This Claude sign-in has already finished.', httpStatus: 410 }
  }

  const outcome = await runExchange(state.flow, parsed.code)
  return outcome.ok
    ? { ok: true }
    : { ok: false, error: outcome.error.message, httpStatus: 400 }
}

/** Build the authorize URL for one flow. The VERIFIER IS NOT IN IT. */
export function buildAuthorizeUrl(flow: Pick<LoginFlow, 'redirectUri' | 'state'>, challenge: string): string {
  const params = new URLSearchParams({
    code: 'true',
    client_id: OAUTH_CLIENT_ID,
    response_type: 'code',
    redirect_uri: flow.redirectUri,
    scope: OAUTH_SCOPES,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: flow.state,
  })
  return oauthAuthorizeUrl() + '?' + params.toString()
}

/**
 * Start a sign-in and return immediately; the card polls status while the user is
 * in the browser. Verifier, state and listener are never reused.
 */
export async function beginLogin(
  store: ClaudeTokenStore,
  options: BeginLoginOptions = {},
): Promise<LoginFlowStatus> {
  // Switching mode — or simply starting over — ABANDONS the previous flow. Its
  // verifier, state and listener are discarded rather than reused: an
  // authorization request already in flight cannot be retargeted at a new
  // redirect URI, and reusing the secrets would let a stale code collide with
  // the fresh flow's exactly-once slot.
  if (active !== null) cancelLogin()

  const mode = options.mode ?? 'manual'
  let resolvedMode: LoginMode = mode
  let fallbackReason: string | null = null
  let server: Server | null = null
  let port: number | null = null

  if (mode === 'loopback') {
    const probe = options.probe ?? isPortUsable
    const listen = options.listen ?? listenOn
    port = await resolveCallbackPort(probe)
    if (port === null) {
      resolvedMode = 'manual'
      fallbackReason = 'No free loopback port in the ' + CALLBACK_PORT_ATTEMPTS
        + '-port range starting at ' + DEFAULT_CALLBACK_PORT + '.'
    } else {
      try {
        server = await listen(port, LOOPBACK_HOST)
      } catch (error) {
        resolvedMode = 'manual'
        fallbackReason = 'The loopback callback listener could not bind port ' + port + ': '
          + (error instanceof Error ? error.message : String(error))
        port = null
      }
    }
  }

  const material = generatePkceMaterial()
  const redirectUri = resolvedMode === 'loopback' && port !== null
    // The redirect uses 'localhost', but the listener binds only 127.0.0.1, never :: or
    // 0.0.0.0; a one-time authorization code must not be exposed to the network.
    ? loopbackRedirectUri(port)
    : OAUTH_MANUAL_REDIRECT_URI

  const flow: LoginFlow = {
    flowId: randomUUID(),
    mode: resolvedMode,
    redirectUri,
    verifier: material.verifier,
    state: material.state,
    createdAt: Date.now(),
    exchanging: 'idle',
  }

  const controller = new AbortController()
  const state: ActiveFlowState = {
    flow,
    status: {
      status: 'pending',
      flowId: flow.flowId,
      mode: resolvedMode,
      redirectUri,
      authUrl: buildAuthorizeUrl(flow, material.challenge),
      hint: resolvedMode === 'manual'
        ? 'Open this URL, then paste the value Claude shows you back into DSH.'
        : 'Complete the sign-in in the browser window that just opened.',
      createdAt: flow.createdAt,
      ...(fallbackReason === null ? {} : { fallbackReason }),
    },
    controller,
    server,
    timer: null,
    fetchFn: options.fetchFn,
    store,
  }

  const timeout = setTimeout(() => {
    const current = active
    if (current === null || current.flow.flowId !== flow.flowId) return
    // A flow that already settled is only being reaped; its outcome stands.
    if (current.status.status === 'pending' || current.status.status === 'exchanging') {
      current.flow.exchanging = 'done'
      current.status = {
        ...current.status,
        status: 'error',
        error: 'The Claude sign-in timed out. Start a new one.',
        completedAt: Date.now(),
      }
    }
    releaseFlow()
  }, options.timeoutMs ?? LOGIN_TIMEOUT_MS)
  timeout.unref()
  state.timer = timeout

  if (server !== null) {
    server.on('request', callbackHandler)
    // A listener that dies under us leaves the flow pending with a browser that
    // can never reach it, so that failure is surfaced explicitly instead.
    server.on('error', (error: Error) => {
      const current = active
      if (current === null || current.flow.flowId !== flow.flowId) return
      current.flow.exchanging = 'done'
      current.status = { ...current.status, status: 'error', error: 'The callback listener failed: ' + error.message }
      releaseFlow()
    })
  }

  active = state

  const open = options.openBrowser ?? openBrowser
  try {
    open(state.status.authUrl ?? '')
  } catch {
    // The card renders the URL, so a failed launch is fully recoverable.
  }

  return { ...state.status }
}

/** Abandon the current sign-in, aborting its exchange/timer and closing the listener and connections. */
export function cancelLogin(): void {
  const state = active
  if (state === null) return
  state.flow.exchanging = 'done'
  state.status = { status: 'idle' }
  releaseFlow()
}
