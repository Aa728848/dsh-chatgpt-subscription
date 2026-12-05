/** CodeArts OAuth2 (PKCE + DPoP), translated from dsh-codearts 1.4.18 / CodeArts2API. */
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  CODEARTS_CLIENT_ID,
  CODEARTS_LOGIN_TTL_MS,
  CODEARTS_PLUGIN_NAME,
  CODEARTS_PLUGIN_VERSION,
  CODEARTS_PORTAL,
  CODEARTS_REDIRECT_PATH,
  CODEARTS_STS_HOST,
  codeartsRedirectUri,
} from './types.ts'
import {
  newCodeartsDpopKey,
  signCodeartsDpopProof,
  type CodeartsDpopPrivateJwk,
} from './dpop.ts'

export interface CodeartsOAuthToken {
  userId: string
  userName: string
  domainId: string
  securityToken: string
  accessKeyId: string
  secretAccessKey: string
  expiration: string
  refreshToken: string
  clientId: string
  dpopPrivateKey: CodeartsDpopPrivateJwk
}

export interface CodeartsLoginConfig {
  clientId: string
  portal: string
  /** Test seam; production is the fixed STS endpoint. */
  stsHost?: string
}

export function defaultCodeartsLoginConfig(): CodeartsLoginConfig {
  return { clientId: CODEARTS_CLIENT_ID, portal: CODEARTS_PORTAL, stsHost: CODEARTS_STS_HOST }
}

export function codeartsPkce(): { verifier: string; challenge: string; method: 'S256' } {
  const verifier = randomBytes(64).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge, method: 'S256' }
}

export function buildCodeartsAuthorizeUrl(config: CodeartsLoginConfig, ticketId: string, challenge: string, port: number): string {
  const query = new URLSearchParams({
    theme: '2', locale: 'zh-cn', uri_scheme: config.clientId, client_id: config.clientId,
    port: String(port), code_challenge: challenge, code_challenge_method: 'SHA-256',
    ticket_id: ticketId, 'plugin-name': CODEARTS_PLUGIN_NAME, 'plugin-version': CODEARTS_PLUGIN_VERSION,
  })
  return config.portal + '/authorize?' + query.toString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class CodeartsOAuthError extends Error {
  readonly status: number
  readonly body: string
  constructor(action: 'exchange' | 'refresh', status: number, body: string) {
    super((action === 'refresh' ? 'refresh token' : 'exchange code') + ' failed: ' + status + ' ' + body.slice(0, 400))
    this.name = 'CodeartsOAuthError'
    this.status = status
    this.body = body
  }
  get retryable(): boolean { return this.status === 408 || this.status === 429 || this.status >= 500 }
  get permanent(): boolean { return !this.retryable && this.status >= 400 && this.status < 500 }
  get refreshTokenUsed(): boolean {
    return this.status === 400 && (this.body.includes('STS5.1806') || /has been used/i.test(this.body))
  }
}

function tokenForm(config: CodeartsLoginConfig, params: Record<string, string>): string {
  return new URLSearchParams({ client_id: config.clientId, ...params }).toString()
}

function parseToken(value: unknown, jwk: CodeartsDpopPrivateJwk, clientId: string, previous?: CodeartsOAuthToken): CodeartsOAuthToken {
  if (!isRecord(value)) throw new Error('CodeArts token endpoint returned a non-object payload')
  const credentials = isRecord(value.credentials) ? value.credentials : {}
  const securityToken = typeof credentials.security_token === 'string' ? credentials.security_token
    : typeof credentials.SecurityToken === 'string' ? credentials.SecurityToken : ''
  const accessKeyId = typeof credentials.access_key_id === 'string' ? credentials.access_key_id
    : typeof credentials.AccessKeyID === 'string' ? credentials.AccessKeyID : ''
  const secretAccessKey = typeof credentials.secret_access_key === 'string' ? credentials.secret_access_key
    : typeof credentials.SecretAccessKey === 'string' ? credentials.SecretAccessKey : ''
  const expiration = typeof credentials.expiration === 'string' ? credentials.expiration
    : typeof credentials.Expiration === 'string' ? credentials.Expiration : ''
  const refreshToken = typeof value.refresh_token === 'string' ? value.refresh_token
    : typeof value.RefreshToken === 'string' ? value.RefreshToken : previous?.refreshToken ?? ''
  if (securityToken === '' || accessKeyId === '' || secretAccessKey === '') {
    throw new Error('CodeArts token response carries no STS security token or temporary AK/SK')
  }
  if (refreshToken === '' && previous === undefined) throw new Error('CodeArts token response carries no refresh token')
  return {
    userId: typeof value.user_id === 'string' ? value.user_id : previous?.userId ?? '',
    userName: typeof value.user_name === 'string' ? value.user_name : previous?.userName ?? '',
    domainId: typeof value.domain_id === 'string' ? value.domain_id : previous?.domainId ?? '',
    securityToken, accessKeyId, secretAccessKey, expiration, refreshToken, clientId, dpopPrivateKey: jwk,
  }
}

export async function exchangeCodeartsAuthorizationCode(
  config: CodeartsLoginConfig, code: string, verifier: string, port: number, jwk: CodeartsDpopPrivateJwk,
  options: { fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<CodeartsOAuthToken> {
  const endpoint = (config.stsHost ?? CODEARTS_STS_HOST) + '/v1/oauth2/tokens'
  const response = await (options.fetchFn ?? fetch)(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      DPoP: signCodeartsDpopProof(jwk, endpoint),
      'plugin-name': CODEARTS_PLUGIN_NAME,
      'plugin-version': CODEARTS_PLUGIN_VERSION,
    },
    body: tokenForm(config, {
      code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: codeartsRedirectUri(port),
    }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!response.ok) throw new CodeartsOAuthError('exchange', response.status, await response.text().catch(() => ''))
  return parseToken(await response.json(), jwk, config.clientId)
}

export async function refreshCodeartsToken(
  previous: CodeartsOAuthToken, options: { fetchFn?: typeof fetch; signal?: AbortSignal; config?: CodeartsLoginConfig } = {},
): Promise<CodeartsOAuthToken> {
  const config = options.config ?? defaultCodeartsLoginConfig()
  const endpoint = (config.stsHost ?? CODEARTS_STS_HOST) + '/v1/oauth2/tokens'
  const response = await (options.fetchFn ?? fetch)(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      DPoP: signCodeartsDpopProof(previous.dpopPrivateKey, endpoint),
      'plugin-name': CODEARTS_PLUGIN_NAME,
      'plugin-version': CODEARTS_PLUGIN_VERSION,
    },
    body: tokenForm({ ...config, clientId: previous.clientId }, { grant_type: 'refresh_token', refresh_token: previous.refreshToken }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!response.ok) throw new CodeartsOAuthError('refresh', response.status, await response.text().catch(() => ''))
  return parseToken(await response.json(), previous.dpopPrivateKey, previous.clientId, previous)
}

const CALLBACK_HTML = '<!doctype html><meta charset="utf-8"><title>CodeArts</title><body style="font-family:system-ui;padding:2rem"><h1>华为云码道授权完成</h1><p>可以关闭此页面并返回 DeepSeek Harness。</p></body>'

export interface CodeartsLoginSession {
  flowId: string
  url: string
  port: number
  expiresAt: number
  promise: Promise<CodeartsOAuthToken>
  submitCallbackUrl(value: string): { ok: true } | { ok: false; error: string }
  close(): void
}

export interface StartCodeartsLoginOptions {
  config?: CodeartsLoginConfig
  fetchFn?: typeof fetch
  timeoutMs?: number
  signal?: AbortSignal
}

/** Binds a one-shot 127.0.0.1 callback to a fresh PKCE verifier and DPoP key. */
export async function startCodeartsLogin(options: StartCodeartsLoginOptions = {}): Promise<CodeartsLoginSession> {
  const config = options.config ?? defaultCodeartsLoginConfig()
  const timeoutMs = options.timeoutMs ?? CODEARTS_LOGIN_TTL_MS
  const flowId = randomBytes(8).toString('hex')
  const ticketId = randomBytes(16).toString('hex')
  const pkce = codeartsPkce()
  const jwk = newCodeartsDpopKey()
  let deliver: ((code: string) => void) | undefined
  let delivered = false
  let closeServer: () => void = () => undefined
  let rejectWait: ((error: Error) => void) | undefined
  let closedError: Error | undefined
  const settleReject = (error: Error): void => { closedError ??= error; rejectWait?.(error) }
  const listen = await new Promise<{ server: http.Server; port: number; take: () => Promise<string> }>((resolve, reject) => {
    const server = http.createServer()
    const waiters: Array<(code: string) => void> = []
    closeServer = () => server.close()
    const handOver = (code: string): void => {
      if (delivered) return
      delivered = true
      for (const waiter of waiters.splice(0)) waiter(code)
    }
    deliver = handOver
    server.on('request', (request, response) => {
      const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (requestUrl.pathname !== CODEARTS_REDIRECT_PATH) { response.writeHead(404).end(); return }
      const code = requestUrl.searchParams.get('code')
      const redirect = requestUrl.searchParams.get('redirect')
      const error = requestUrl.searchParams.get('error_description') ?? requestUrl.searchParams.get('error')
      if (code === null && redirect !== null) { response.writeHead(307, { Location: redirect }).end(); return }
      if (code === null && error !== null) {
        response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end(error)
        settleReject(new Error(error))
        return
      }
      if (code === null) {
        let body = ''
        request.on('data', chunk => { body += chunk })
        request.on('end', () => {
          const posted = new URLSearchParams(body).get('code')
          if (posted === null || posted === '') { response.writeHead(400).end(); settleReject(new Error('Authorization callback carries no code')); return }
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(CALLBACK_HTML)
          handOver(posted)
        })
        return
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(CALLBACK_HTML)
      handOver(code)
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        take: () => new Promise<string>((takeResolve, takeReject) => {
          if (closedError !== undefined) { takeReject(closedError); return }
          if (delivered) { takeReject(new Error('Authorization callback was already consumed')); return }
          waiters.push(takeResolve)
          rejectWait = takeReject
          const onAbort = (): void => takeReject(new Error('CodeArts login cancelled'))
          options.signal?.addEventListener('abort', onAbort, { once: true })
        }),
      })
    })
  })
  const expiresAt = Date.now() + timeoutMs
  const promise = (async (): Promise<CodeartsOAuthToken> => {
    const timer = setTimeout(() => {
      settleReject(new Error('CodeArts login timed out'))
      closeServer()
    }, timeoutMs)
    try {
      const code = await listen.take()
      if (options.signal?.aborted === true) throw new Error('CodeArts login cancelled')
      return await exchangeCodeartsAuthorizationCode(config, code, pkce.verifier, listen.port, jwk, {
        ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    } finally {
      clearTimeout(timer)
      listen.server.close()
    }
  })()
  void promise.catch(() => undefined)
  const submitCallbackUrl = (value: string): { ok: true } | { ok: false; error: string } => {
    let parsed: URL
    try { parsed = new URL(value.trim()) } catch { return { ok: false, error: '回调地址不是合法 URL。' } }
    if (parsed.pathname !== CODEARTS_REDIRECT_PATH) return { ok: false, error: '回调地址路径应为 ' + CODEARTS_REDIRECT_PATH + '。' }
    const code = parsed.searchParams.get('code')
    if (code === null || code === '') return { ok: false, error: '回调地址里没有 code 参数。' }
    deliver?.(code)
    return { ok: true }
  }
  return {
    flowId, port: listen.port, expiresAt, promise, submitCallbackUrl,
    url: buildCodeartsAuthorizeUrl(config, ticketId, pkce.challenge, listen.port),
    close: () => { settleReject(new Error('CodeArts login cancelled')); closeServer() },
  }
}

