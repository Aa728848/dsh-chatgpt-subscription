/** Shared HTTP helpers for host plugin JSON routes. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from './same-origin.ts'

export const MAX_ROUTE_BODY_BYTES = 64 * 1024

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

export function sendMethodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { ok: false, error: 'Method Not Allowed' })
}

export function rejectCrossOrigin(response: ServerResponse): void {
  sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
}

export function requireSameOrigin(request: IncomingMessage, response: ServerResponse): boolean {
  if (isSameOriginMutation(request)) return true
  rejectCrossOrigin(response)
  return false
}

export function sendNotFound(response: ServerResponse): void {
  sendJson(response, 404, { ok: false, error: 'Not Found' })
}

export function sendBadRequest(response: ServerResponse, error: unknown): void {
  sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
}

/** Reads a UTF-8 JSON object body up to `maxBytes`; empty body resolves to `{}`. */
export async function readRequestJson(
  request: IncomingMessage,
  maxBytes: number = MAX_ROUTE_BODY_BYTES,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>)
      } catch {
        reject(new Error('Malformed JSON request'))
      }
    })
    request.on('error', reject)
  })
}

export function readRouteOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}

export function routeSubpath(request: IncomingMessage, prefix: string): string {
  const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
  return pathname === prefix ? '' : pathname.slice(prefix.length).replace(/^\//, '')
}
