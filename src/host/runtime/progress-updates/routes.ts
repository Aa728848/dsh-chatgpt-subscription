/**
 * 宿主向浏览器暴露的唯一进展读取通道：浏览器是独立运行时，只能走同源 HTTP。路径与
 * 客户端常量绑定，改名会让面板读到 404。
 */

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ProgressActivity } from './projection.ts'
import type { ProgressTask, ProgressUpdate } from './store.ts'

export const PROGRESS_API_PREFIX = '/api/dsh-progress-updates'

export const PROGRESS_UPDATES_PATH = PROGRESS_API_PREFIX + '/updates'

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'referrer-policy': 'no-referrer',
} satisfies OutgoingHttpHeaders

/**
 * 断言请求来自本机：进展含用户个人数据。socket 地址是权威判断，Host 头也必须是
 * loopback（挡 DNS 重绑定），`X-Forwarded-For` 永不信任。
 */
function isLoopbackRequest(request: IncomingMessage): boolean {
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false
  const host = request.headers.host
  if (typeof host !== 'string' || host === '') return false
  let hostname: string
  try {
    hostname = new URL('http://' + host).hostname.toLowerCase()
  } catch {
    return false
  }
  if (!isLoopbackHostname(hostname)) return false
  return request.headers['sec-fetch-site'] !== 'cross-site'
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice('::ffff:'.length))
  return isIPv4Loopback(normalized)
}

function isIPv4Loopback(v4: string): boolean {
  const parts = v4.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  return isIPv4Loopback(hostname)
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: OutgoingHttpHeaders = {},
): void {
  res.writeHead(status, { ...JSON_HEADERS, ...headers })
  res.end(JSON.stringify(body))
}

export interface ProgressUpdatesReader {
  updatesOf(sessionId: string): readonly ProgressUpdate[]
  /** 可选 Todo 投影；旧读取器没有它时返回空任务列表。 */
  tasksOf?(sessionId: string): readonly ProgressTask[]
  /** 可选轮次活动；旧读取器没有它时客户端保持旧版展示。 */
  activityOf?(sessionId: string): ProgressActivity | undefined
}

/** 注册 `GET /api/dsh-progress-updates/updates?session=<id>`，响应带 no-store。 */
export function makeProgressUpdatesRoute(reader: ProgressUpdatesReader): WebRoute {
  return {
    kind: 'exact',
    path: PROGRESS_UPDATES_PATH,
    handler: (req: IncomingMessage, res: ServerResponse): void => {
      if (!isLoopbackRequest(req)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      const session = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('session') ?? ''
      const tasks = reader.tasksOf?.(session)
      const activity = reader.activityOf?.(session)
      writeJson(res, 200, {
        updates: reader.updatesOf(session),
        ...(tasks === undefined ? {} : { tasks }),
        ...(activity === undefined ? {} : { activity }),
      }, { 'cache-control': 'no-store' })
    },
  }
}
