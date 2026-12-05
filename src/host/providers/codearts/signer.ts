/** Huawei Cloud SDK-HMAC-SHA256 request signing, including the STS security token. */
import { createHash, createHmac } from 'node:crypto'

export interface CodeartsSignCredential {
  accessKeyId: string
  secretAccessKey: string
  securityToken: string
}

const ALGO = 'SDK-HMAC-SHA256'
function sha256Hex(value: Buffer | string): string { return createHash('sha256').update(value).digest('hex') }
function hmacHex(key: string, value: string): string { return createHmac('sha256', key).update(value).digest('hex') }

export function codeartsSdkDate(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return String(date.getUTCFullYear()) + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate())
    + 'T' + pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + 'Z'
}

export function canonicalCodeartsUri(pathname: string): string {
  const segments = pathname.split('/').map(segment => encodeURIComponent(segment))
  const joined = segments.join('/')
  return joined.endsWith('/') ? joined : joined + '/'
}

export function canonicalCodeartsQuery(search: string): string {
  if (search === '') return ''
  const params = new URLSearchParams(search)
  const parts: string[] = []
  for (const key of [...new Set(params.keys())].sort()) {
    for (const value of params.getAll(key).sort()) parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value))
  }
  return parts.join('&')
}

/**
 * Sign a Request in place. Headers present before signing are covered by SignedHeaders;
 * callers append Chat-Id/Session-Id afterwards because the upstream gateway rejects them signed.
 */
export function signCodeartsRequest(request: Request, body: Buffer, credential: CodeartsSignCredential, now: Date = new Date()): void {
  const xDate = codeartsSdkDate(now)
  const payloadHash = sha256Hex(body)
  request.headers.set('X-Sdk-Date', xDate)
  if (credential.securityToken !== '') request.headers.set('X-Security-Token', credential.securityToken)
  request.headers.set('X-Sdk-Content-Sha256', payloadHash)
  const url = new URL(request.url)
  const headers: Array<[string, string]> = []
  request.headers.forEach((value, key) => headers.push([key.toLowerCase(), value.trim()]))
  headers.push(['host', url.host])
  headers.sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)
  const canonicalHeaders = headers.map(([key, value]) => key + ':' + value + '\n').join('')
  const signedHeaders = headers.map(([key]) => key).join(';')
  const canonicalRequest = [request.method, canonicalCodeartsUri(url.pathname), canonicalCodeartsQuery(url.search.slice(1)), canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const stringToSign = [ALGO, xDate, sha256Hex(canonicalRequest)].join('\n')
  const signature = hmacHex(credential.secretAccessKey, stringToSign)
  request.headers.set('Authorization', ALGO + ' Access=' + credential.accessKeyId + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature)
}

