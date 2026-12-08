import type { IncomingMessage } from 'node:http'

const AUTHORITY_FORBIDDEN_RE = /[\s/\\@?#]/
const EXPLICIT_LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i

/** Parse a bare `host[:port]` authority without letting `@`, `/`, `?`, or `#` hijack URL parsing. */
function canonicalHostForScheme(host: string, protocol: 'http:' | 'https:'): string | undefined {
  if (host === '' || AUTHORITY_FORBIDDEN_RE.test(host)) return undefined
  try {
    const parsed = new URL(`${protocol}//${host}`)
    if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      return undefined
    }
    return parsed.host.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * A browser mutation must name this Host's authority. A missing origin is
 * accepted only on loopback, where Electron's `dsh-app://` shell strips it after
 * validating; browsers cannot send a cross-site POST without stating an origin.
 */
export function isSameOriginMutation(request: IncomingMessage): boolean {
  const host = request.headers.host
  if (typeof host !== 'string' || host === '') return false
  const origin = request.headers.origin
  if (origin === undefined || origin === '') return isLoopbackAuthority(host)
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    // Reject Origins carrying userinfo, path, query, or fragment (RFC 6454 serialized origin only).
    if (
      parsed.username !== '' || parsed.password !== ''
      || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== ''
      || origin.endsWith('/')
    ) {
      return false
    }
    const expectedHost = canonicalHostForScheme(host, parsed.protocol)
    return expectedHost !== undefined && parsed.host.toLowerCase() === expectedHost
  } catch {
    return false
  }
}

/** Desktop shell forwards to a strict loopback authority (`127.0.0.1`, `localhost`, or `[::1]`). */
function isLoopbackAuthority(host: string): boolean {
  if (!EXPLICIT_LOOPBACK_HOST_RE.test(host)) return false
  const canonical = canonicalHostForScheme(host, 'http:')
  if (canonical === undefined) return false
  const parsed = new URL(`http://${canonical}`)
  const hostname = parsed.hostname.toLowerCase()
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
}
