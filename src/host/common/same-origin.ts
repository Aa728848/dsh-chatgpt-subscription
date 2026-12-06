import type { IncomingMessage } from 'node:http'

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
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.host.toLowerCase() === host.toLowerCase()
  } catch {
    return false
  }
}

/** Desktop shell forwards to a loopback authority (IPv4, localhost or IPv6). */
function isLoopbackAuthority(host: string): boolean {
  let hostname: string
  try {
    hostname = new URL(`http://${host}`).hostname.toLowerCase()
  } catch {
    return false
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}