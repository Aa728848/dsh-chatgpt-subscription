/** Same-origin, loopback-only read & intervention routes for the live swarm panel. */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import { isIPv4 } from 'node:net'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { SwarmError } from './model.ts'
import { ensureSwarmRuntimeMaps, swarmRegistry, type SwarmRegistry } from './registry.ts'
import { cancelSwarmTask, retrySwarmBoard, stopSwarmBoard } from './tool.ts'

export const SWARM_BOARD_PATH = '/api/dsh-swarm/board'
export const SWARM_ACTION_PATH = '/api/dsh-swarm/action'
const MAX_BODY_BYTES = 64 * 1024
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
} satisfies OutgoingHttpHeaders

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

async function readJsonBody(request: IncomingMessage): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const contentType = request.headers['content-type']
  if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
    return { ok: false, status: 415, error: 'A JSON request body is required.' }
  }
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      total += buffer.length
      if (total > MAX_BODY_BYTES) return { ok: false, status: 413, error: 'Request body too large.' }
      chunks.push(buffer)
    }
  } catch {
    return { ok: false, status: 400, error: 'Failed to read request body.' }
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'Malformed JSON request.' }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON request.' }
  }
}

function statusForSwarmError(error: SwarmError): number {
  if (error.code === 'NO_PLAN' || error.code === 'UNKNOWN_TASK') return 404
  if (error.code === 'BUSY' || error.code === 'STOPPING' || error.code === 'INVALID_STAGE') return 409
  return 400
}

export function makeSwarmBoardRoute(registry: SwarmRegistry = swarmRegistry()): WebRoute {
  return {
    kind: 'exact', path: SWARM_BOARD_PATH,
    handler(req: IncomingMessage, res: ServerResponse): void {
      if (!loopbackRequest(req)) { send(res, 403, { ok: false, error: 'forbidden: loopback-only' }); return }
      if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET, HEAD' }); return }
      const session = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('session') ?? ''
      const state = registry.boards.get(session)
      send(res, 200, state === undefined ? { ok: true, state: null } : { ok: true, state })
    },
  }
}

/** Same-origin loopback POST route allowing the panel to stop, cancel a task, or retry failed work. */
export function makeSwarmActionRoute(registry: SwarmRegistry = swarmRegistry(), now: () => number = () => Date.now()): WebRoute {
  return {
    kind: 'exact', path: SWARM_ACTION_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (!loopbackRequest(req)) { send(res, 403, { ok: false, error: 'forbidden: loopback-only' }); return }
      if (req.method !== 'POST') { send(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' }); return }
      if (!isSameOriginMutation(req)) { send(res, 403, { ok: false, error: 'forbidden: cross-origin rejected' }); return }
      const body = await readJsonBody(req)
      if (!body.ok) {
        if (body.status === 413) res.setHeader('connection', 'close')
        send(res, body.status, { ok: false, error: body.error })
        return
      }
      const sessionId = typeof body.value.sessionId === 'string' ? body.value.sessionId.trim() : ''
      const action = typeof body.value.action === 'string' ? body.value.action.trim() : ''
      if (sessionId === '') { send(res, 400, { ok: false, error: 'sessionId is required' }); return }
      try {
        if (action === 'stop') {
          const reason = typeof body.value.reason === 'string' && body.value.reason.trim() !== ''
            ? body.value.reason.trim()
            : 'stopped from panel'
          const { state, stopping } = stopSwarmBoard(registry, sessionId, reason, now())
          send(res, 200, { ok: true, state, stopping })
          return
        }
        if (action === 'cancel_task') {
          const taskId = typeof body.value.taskId === 'string' ? body.value.taskId : ''
          const reason = typeof body.value.reason === 'string' && body.value.reason.trim() !== ''
            ? body.value.reason.trim()
            : 'cancelled from panel'
          const result = cancelSwarmTask(registry, sessionId, taskId, reason)
          const state = registry.boards.get(sessionId) ?? null
          send(res, result.ok ? 200 : 409, { ...result, state })
          return
        }
        if (action === 'retry') {
          const taskIds = Array.isArray(body.value.taskIds) ? body.value.taskIds : undefined
          const { state, meta } = retrySwarmBoard(registry, sessionId, {
            ...(taskIds !== undefined ? { taskIds } : {}),
            preserveEvidence: body.value.preserveEvidence === true,
          }, now())
          let redispatched = false
          if (body.value.dispatch !== false && meta.requeuedIds.length > 0) {
            const entry = ensureSwarmRuntimeMaps(registry).sessionAgents.get(sessionId)
            try { redispatched = entry?.redispatch?.() === true } catch { redispatched = false }
          }
          send(res, 200, { ok: true, state, meta: { ...meta, redispatched } })
          return
        }
        send(res, 400, { ok: false, error: `unsupported action: ${action}` })
      } catch (error) {
        if (error instanceof SwarmError) {
          send(res, statusForSwarmError(error), { ok: false, code: error.code, error: error.message })
          return
        }
        send(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }
}
