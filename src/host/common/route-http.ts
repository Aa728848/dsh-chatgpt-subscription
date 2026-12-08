/** Shared HTTP helpers for host plugin JSON routes. */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { ContextWindowOverridePatch } from './context-window-overrides.ts'
import { isRecord } from './json-utils.ts'
import { isSameOriginMutation } from './same-origin.ts'

export const MAX_ROUTE_BODY_BYTES = 64 * 1024

export interface ReadRequestJsonOptions {
  readonly maxBytes?: number
  readonly preserveParseError?: boolean
}

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers?: OutgoingHttpHeaders,
): void {
  response.writeHead(status, headers ?? { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

export function sendUtf8Json(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: OutgoingHttpHeaders,
): void {
  sendJson(response, status, body, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  })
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

/** Reads a UTF-8 JSON body up to `maxBytes`; empty body resolves to `{}`. */
export async function readRequestJson(
  request: IncomingMessage,
  options: number | ReadRequestJsonOptions = MAX_ROUTE_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const maxBytes = typeof options === 'number' ? options : (options.maxBytes ?? MAX_ROUTE_BODY_BYTES)
  const preserveParseError = typeof options === 'number' ? false : options.preserveParseError === true
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let rejected = false
    request.on('data', (chunk: Buffer) => {
      if (rejected) return
      total += chunk.length
      if (total > maxBytes) {
        rejected = true
        reject(new Error('Request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (rejected) return
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>)
      } catch (error) {
        reject(preserveParseError && error instanceof Error ? error : new Error('Malformed JSON request'))
      }
    })
    request.on('error', (error) => {
      if (rejected) return
      rejected = true
      reject(error)
    })
  })
}

/** Reads a UTF-8 JSON body and preserves the underlying `JSON.parse` error instance. */
export function readRequestJsonRawError(
  request: IncomingMessage,
  maxBytes: number = MAX_ROUTE_BODY_BYTES,
): Promise<Record<string, unknown>> {
  return readRequestJson(request, { maxBytes, preserveParseError: true })
}

/** Reads a UTF-8 JSON object body via async iteration, rejecting arrays and primitives. */
export async function readRequestJsonObject(
  request: IncomingMessage,
  maxBytes: number = MAX_ROUTE_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > maxBytes) throw new Error('Request body is too large.')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object.')
  }
  return parsed as Record<string, unknown>
}

export function readRouteOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}

export function routeSubpath(request: IncomingMessage, prefix: string): string {
  const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
  return pathname === prefix ? '' : pathname.slice(prefix.length).replace(/^\//, '')
}

export interface CommonSettingsPatchSpec<TEffort extends string = string> {
  readonly knownModelIds?: () => ReadonlySet<string>
  readonly skipUnknownWhenEmpty?: boolean
  readonly allowNullModelIds?: boolean
  readonly unknownModelError?: string
  readonly unknownOverrideError?: string
  readonly maxContextWindow?: number | null
  readonly invalidOverrideError?: string
  readonly isReasoningEffort?: (value: unknown) => value is TEffort
  readonly invalidReasoningError?: string
}

export interface CommonSettingsPatch<TEffort extends string = string> {
  enabled?: boolean
  enabledModelIds?: string[] | null
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: TEffort | null
}

/** Validates standard route settings patch fields while preserving per-route error copy. */
export function parseCommonSettingsPatch<TEffort extends string = string>(
  body: Record<string, unknown>,
  spec: CommonSettingsPatchSpec<TEffort> = {},
): CommonSettingsPatch<TEffort> {
  const patch: CommonSettingsPatch<TEffort> = {}
  const maxContext = spec.maxContextWindow === undefined ? 10_000_000 : spec.maxContextWindow
  const shouldCheck = (known: ReadonlySet<string> | undefined): known is ReadonlySet<string> =>
    known !== undefined && (!spec.skipUnknownWhenEmpty || known.size > 0)
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
  if (body.enabledModelIds !== undefined) {
    if (body.enabledModelIds === null && spec.allowNullModelIds) {
      patch.enabledModelIds = null
    } else {
      if (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string')) {
        throw new Error(spec.allowNullModelIds ? 'enabledModelIds must be a string array or null' : 'enabledModelIds must be a string array')
      }
      const ids = [...new Set(body.enabledModelIds as string[])]
      const known = spec.knownModelIds?.()
      if (shouldCheck(known) && ids.some(id => !known.has(id))) {
        throw new Error(spec.unknownModelError ?? 'enabledModelIds contains an unknown model')
      }
      patch.enabledModelIds = ids
    }
  }
  if (body.contextWindowOverrides !== undefined) {
    if (!isRecord(body.contextWindowOverrides)) throw new Error('contextWindowOverrides must be an object')
    const known = spec.knownModelIds?.()
    const check = shouldCheck(known)
    const overrides: ContextWindowOverridePatch = {}
    for (const [id, value] of Object.entries(body.contextWindowOverrides)) {
      if (check && !known.has(id)) {
        throw new Error(spec.unknownOverrideError ?? 'contextWindowOverrides contains an unknown model')
      }
      if (value === null) overrides[id] = null
      else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && (maxContext === null || value <= maxContext)) {
        overrides[id] = value
      } else {
        throw new Error(spec.invalidOverrideError ?? 'context window override must be null or a positive safe integer')
      }
    }
    patch.contextWindowOverrides = overrides
  }
  if (spec.isReasoningEffort !== undefined && body.defaultReasoningEffort !== undefined) {
    if (body.defaultReasoningEffort !== null && !spec.isReasoningEffort(body.defaultReasoningEffort)) {
      throw new Error(spec.invalidReasoningError ?? 'invalid reasoning effort')
    }
    patch.defaultReasoningEffort = body.defaultReasoningEffort
  }
  return patch
}
