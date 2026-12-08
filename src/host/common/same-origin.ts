import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

const AUTHORITY_FORBIDDEN_RE = /[\s/\\@?#]/
const EXPLICIT_LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i

function parseStrictOrigin(origin: string): URL | null {
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    // Reject Origins carrying userinfo, path, query, or fragment (RFC 6454 serialized origin only).
    if (
      parsed.username !== '' || parsed.password !== ''
      || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== ''
      || origin.endsWith('/')
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

/**
 * A browser mutation must name this Host's authority exactly. A missing origin is
 * accepted only on strict loopback, where Electron's `dsh-app://` shell strips it
 * after validating; browsers cannot send a cross-site POST without stating an origin.
 */
export function isSameOriginMutation(request: IncomingMessage): boolean {
  const host = request.headers.host
  if (typeof host !== 'string' || host === '' || AUTHORITY_FORBIDDEN_RE.test(host)) return false
  const origin = request.headers.origin
  if (origin === undefined || origin === '') return isLoopbackAuthority(host)
  const parsed = parseStrictOrigin(origin)
  return parsed !== null && parsed.host.toLowerCase() === host.toLowerCase()
}

/** Strict RFC 6454 origin whose host authority is an explicit loopback host. */
export function isLoopbackOrigin(origin: string): boolean {
  const parsed = parseStrictOrigin(origin)
  return parsed !== null && isLoopbackAuthority(parsed.host)
}

/** Constant-time check for an exact `Bearer <token>` Authorization header. */
export function bearerTokenMatches(authorization: unknown, expectedToken: string): boolean {
  if (expectedToken.length === 0 || typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    return false
  }
  const actual = Buffer.from(authorization.slice(7), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** Desktop shell forwards to a strict loopback authority (`127.0.0.1`, `localhost`, or `[::1]`). */
export function isLoopbackAuthority(host: string): boolean {
  if (AUTHORITY_FORBIDDEN_RE.test(host) || !EXPLICIT_LOOPBACK_HOST_RE.test(host)) return false
  try {
    const parsed = new URL(`http://${host}`)
    const hostname = parsed.hostname.toLowerCase()
    return parsed.username === '' && parsed.password === '' && parsed.pathname === '/'
      && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]')
  } catch {
    return false
  }
}
