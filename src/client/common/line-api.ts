/** One line-route reader: accepts both error envelopes and empty or non-JSON bodies as the same failure. */
import type { PublicErrorDto } from '../../shared/contracts.ts'

export interface LineApi {
  request<T>(path: string, init?: RequestInit): Promise<T>
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: object): Promise<T>
}

interface Envelope {
  ok?: unknown
  value?: unknown
  error?: unknown
}

function errorMessage(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value !== '') return value
  if (value !== null && typeof value === 'object') {
    const message = (value as Partial<PublicErrorDto>).message
    if (typeof message === 'string' && message !== '') return message
  }
  return fallback
}

export function createLineApi(prefix: string, label: string): LineApi {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${prefix}${path}`, {
      ...init,
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...init?.headers,
      },
    })

    const raw = await response.text()
    if (raw.trim() === '') {
      throw new Error(
        `${label} settings route did not answer (HTTP ${response.status} ${response.statusText || 'no body'}). `
        + 'The plugin loaded in the browser may be newer than the one running in the host — '
        + 'restart DSH so both halves come from the same build.',
      )
    }

    let body: unknown = null
    try {
      body = JSON.parse(raw) as unknown
    } catch {
      throw new Error(`${label} settings route returned a non-JSON body (HTTP ${response.status}): ${raw.slice(0, 200)}`)
    }

    const envelope = body as Envelope | null
    // A boolean `ok` declares the envelope; a refusal carries `error` and no `value`.
    // Demanding both made a 200-with-`ok:false` answer look like a successful payload.
    const isEnvelope = envelope !== null && typeof envelope === 'object' && typeof envelope.ok === 'boolean'
    if (isEnvelope) {
      if (!response.ok || envelope.ok === false) {
        throw new Error(errorMessage(envelope.error, `HTTP ${response.status}`))
      }
      return envelope.value as T
    }
    // Some routes document their payload directly instead of wrapping it.
    if (!response.ok) throw new Error(errorMessage(envelope?.error, `HTTP ${response.status}`))
    return body as T
  }

  return {
    request,
    get: <T>(path: string): Promise<T> => request<T>(path),
    post: <T>(path: string, body: object = {}): Promise<T> => request<T>(path, { method: 'POST', body: JSON.stringify(body) }),
  }
}

/** Strict `{ ok, value, error }` JSON envelope reader that reports `content-type` without echoing raw HTML bodies. */
export function createStrictEnvelopeApi(prefix: string, label: string): LineApi {
  const unreadable = (response: Response, cause?: unknown): string => {
    const kind = response.headers.get('content-type') ?? 'no content-type'
    return `The ${label} settings API answered with ${response.status} and no JSON body (${kind})`
      + (cause instanceof Error ? `: ${cause.message}` : '')
      + '. The Host log holds the underlying error.'
  }

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${prefix}${path}`, { ...init, credentials: 'same-origin' })
    let text: string
    try {
      text = await response.text()
    } catch (cause) {
      throw new Error(unreadable(response, cause))
    }
    if (text.trim() === '') throw new Error(unreadable(response))
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(unreadable(response))
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(unreadable(response))
    }
    const envelope = parsed as { ok: boolean; value?: T; error?: unknown }
    if (!response.ok || !envelope.ok) {
      throw new Error((typeof envelope.error === 'string' && envelope.error !== '') ? envelope.error : `HTTP ${response.status}`)
    }
    return envelope.value as T
  }

  return {
    request,
    get: <T>(path: string): Promise<T> => request<T>(path),
    post: <T>(path: string, body: object = {}): Promise<T> => request<T>(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  }
}
