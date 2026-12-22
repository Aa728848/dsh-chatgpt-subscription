/** Same-origin, loopback-only read channel for the live swarm panel. */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import { isIPv4 } from 'node:net'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { swarmRegistry, type SwarmRegistry } from './registry.ts'

export const SWARM_BOARD_PATH = '/api/dsh-swarm/board'
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' } satisfies OutgoingHttpHeaders

function isIPv4Loopback(value: string): boolean { return value.startsWith('127.') && isIPv4(value) }
function loopbackRequest(request: IncomingMessage): boolean {
  const socket = request.socket.remoteAddress ?? ''
  const normalized = socket.toLowerCase()
  const addressOk = normalized === '::1' || (normalized.startsWith('::ffff:') ? isIPv4Loopback(normalized.slice(7)) : isIPv4Loopback(normalized))
  if (!addressOk) return false
  const host = request.headers.host
  if (typeof host !== 'string' || host === '') return false
  let hostname: string
  try { hostname = new URL('http://' + host).hostname.toLowerCase() } catch { return false }
  if (!(hostname === 'localhost' || hostname === '[::1]' || isIPv4Loopback(hostname))) return false
  return request.headers['sec-fetch-site'] !== 'cross-site'
}
function send(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { ...JSON_HEADERS, ...headers })
  res.end(JSON.stringify(body))
}

export function makeSwarmBoardRoute(registry: SwarmRegistry = swarmRegistry()): WebRoute {
  return {
    kind: 'exact', path: SWARM_BOARD_PATH,
    handler(req: IncomingMessage, res: ServerResponse): void {
      if (!loopbackRequest(req)) { send(res, 403, { ok: false, error: 'forbidden: loopback-only' }); return }
      if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET, HEAD' }); return }
      const session = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('session') ?? ''
      const state = registry.boards.get(session)
      send(res, 200, state === undefined ? { ok: true, state: null } : { ok: true, state }, { 'cache-control': 'no-store' })
    },
  }
}
