/** Signed HTTP primitives shared by CodeArts chat, catalog and quota requests. */
import { createHash } from 'node:crypto'
import type { CodeartsCredentials } from './token-store.ts'
import { signCodeartsRequest } from './signer.ts'
import { CODEARTS_USER_AGENT } from './types.ts'

export interface CodeartsRequestOptions {
  method?: string
  headers?: Record<string, string>
  body?: string | Uint8Array
  signal?: AbortSignal
  fetchFn?: typeof fetch
  now?: Date
}

/**
 * Stable upstream session id for one CodeArts credential. Upstream counts
 * concurrent sessions by `x-ot-session-id` per account (3 max); deriving it
 * from the conversation would open a fresh slot on every chat.
 */
export function codeartsUpstreamSessionId(credentials: CodeartsCredentials): string {
  const who = [
    credentials.domainId.trim(),
    credentials.userId.trim() || credentials.userName.trim() || credentials.dpopPrivateKey.x,
  ].filter(value => value !== '').join('|')
  const digest = createHash('sha256').update('codearts-session:' + (who || credentials.accessKeyId)).digest('hex').slice(0, 16)
  return 'ses_' + digest
}

/** Session headers shared by every signed CodeArts request for this account. */
export function codeartsSessionHeaders(credentials: CodeartsCredentials): Record<string, string> {
  const session = codeartsUpstreamSessionId(credentials)
  return { 'x-ot-session-id': session, 'user-session-id': session }
}

export async function fetchSignedCodearts(
  credentials: CodeartsCredentials,
  url: string,
  options: CodeartsRequestOptions = {},
): Promise<Response> {
  const bodyBytes = options.body === undefined ? Buffer.alloc(0)
    : typeof options.body === 'string' ? Buffer.from(options.body) : Buffer.from(options.body)
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
    'x-auth-token': credentials.securityToken,
    'x-language': 'zh-cn',
    'app-id': 'CodeAgent3.0',
    is_confidential: 'false',
    'user-agent': CODEARTS_USER_AGENT,
    ...codeartsSessionHeaders(credentials),
    ...options.headers,
  }
  const request = new Request(url, {
    method: options.method ?? 'GET',
    headers,
    ...(bodyBytes.length === 0 ? {} : { body: bodyBytes }),
  })
  signCodeartsRequest(request, bodyBytes, {
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    securityToken: credentials.securityToken,
  }, options.now ?? new Date())
  // DSH's fetch wrapper normalizes a URL string; passing a Request object makes
  // it stringify to "[object Request]" and fail URL parsing. Keep the signed
  // headers and body, but hand the wrapper the exact (url, init) pair it expects.
  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers: Object.fromEntries(request.headers.entries()),
    ...(bodyBytes.length === 0 ? {} : { body: bodyBytes }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
  return (options.fetchFn ?? fetch)(url, init)
}

export async function fetchSignedCodeartsJson(
  credentials: CodeartsCredentials,
  url: string,
  options: CodeartsRequestOptions = {},
): Promise<unknown> {
  const response = await fetchSignedCodearts(credentials, url, options)
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error('CodeArts HTTP ' + response.status + ': ' + detail.slice(0, 300))
  }
  return response.json() as Promise<unknown>
}

