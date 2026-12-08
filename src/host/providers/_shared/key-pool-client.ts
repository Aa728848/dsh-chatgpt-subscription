/**
 * Shared HTTP transport, timeout composition, URL normalization, SSE opening,
 * and gateway error extraction for key-and-OAuth lines (`cline-pass` and `opendesign`).
 */
import { isRecord } from '../../common/json-utils.ts'

export interface KeyPoolHttpResult {
  status: number
  ok: boolean
  json: unknown
  text: string
}

/** Combine a caller signal with a timeout signal. */
export function withTimeout(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
  const signals: AbortSignal[] = []
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs))
  }
  if (signal !== undefined && signal !== null) signals.push(signal)
  if (signals.length === 0) return undefined
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals)
}

/** Strip trailing slashes so sub-paths can be appended literally. */
export function trimBase(baseURL: string): string {
  return String(baseURL ?? '').trim().replace(/\/+$/, '')
}

/** The gateway's chat-completions endpoint for one base URL. */
export function chatURL(baseURL: string): string {
  return `${trimBase(baseURL)}/chat/completions`
}

/** Send one JSON request and decode whatever comes back; never throws for HTTP errors. */
export async function sendJSON(
  fetchFn: typeof fetch,
  url: string,
  {
    method = 'GET',
    apiKey = '',
    body,
    signal,
    timeoutMs = 60_000,
    headers = {},
  }: {
    method?: string
    apiKey?: string
    body?: unknown
    signal?: AbortSignal
    timeoutMs?: number
    headers?: Record<string, string>
  } = {},
): Promise<KeyPoolHttpResult> {
  const outgoing: RequestInit = {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(apiKey === '' ? {} : { Authorization: `Bearer ${apiKey}` }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: withTimeout(signal, timeoutMs),
  }
  const response = await fetchFn(url, outgoing)
  const text = await response.text()
  let json: unknown = null
  if (text.length > 0) {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return { status: response.status, ok: response.ok, json, text }
}

/** Open an SSE chat-completions stream against an OpenAI-compatible gateway. */
export async function openChatStream({
  fetchFn,
  baseURL,
  apiKey,
  body,
  signal,
  headers = {},
}: {
  fetchFn: typeof fetch
  baseURL: string
  apiKey: string
  body: unknown
  signal?: AbortSignal
  headers?: Record<string, string>
}): Promise<Response> {
  return await fetchFn(chatURL(baseURL), {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
      ...(apiKey === '' ? {} : { Authorization: `Bearer ${apiKey}` }),
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  })
}

/** Extract the gateway's first one-line error or status message, capped at 200 chars. */
export function firstMessage(envelope: unknown): string {
  if (!isRecord(envelope)) return ''
  const message = envelope.error ?? envelope.message
  if (typeof message === 'string') return message.slice(0, 200)
  if (isRecord(message) && typeof message.message === 'string') return message.message.slice(0, 200)
  return ''
}
