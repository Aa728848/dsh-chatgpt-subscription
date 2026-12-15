import { createHash } from 'node:crypto'
import { subscribe } from 'node:diagnostics_channel'
import { WebSocket, type Dispatcher } from 'undici'
import { CODEX_RESPONSES_URL } from '../../../compat.ts'

/**
 * Responses over WebSocket, the transport the official client uses for a ChatGPT sign-in.
 *
 * Over HTTP every request carries the whole conversation, every image included, so a long
 * session re-uploads the same screenshots on every tool call and needs a request image budget
 * that eventually replaces old pictures with placeholders. On a WebSocket the backend keeps the
 * last response in the connection: a request that only extends it sends the new items with
 * `previous_response_id`, and nothing already sent travels again.
 *
 * As in the official client, a request continues the previous one only when every non-input
 * field is unchanged and its input starts with the previous input plus the previous response's
 * output; anything else is sent in full. The state lives in the connection (`store` stays
 * false), so a new connection always starts with a full request. Failures fall back to HTTP for
 * five minutes.
 */

export const CODEX_RESPONSES_WEBSOCKET_URL = CODEX_RESPONSES_URL.replace(/^http/, 'ws')
/** The beta the official client states on the upgrade; it replaces the HTTP one. */
export const CODEX_RESPONSES_WEBSOCKET_BETA = 'responses_websockets=2026-02-06'
/** Lite is a per-request header; a WebSocket request carries it in `client_metadata`. */
export const CODEX_WEBSOCKET_LITE_METADATA_KEY = 'ws_request_header_x_openai_internal_codex_responses_lite'
/** The official client's cooldown before it tries a WebSocket again after a failure. */
export const CODEX_WEBSOCKET_FALLBACK_MS = 5 * 60_000
/** The official client's connect timeout. */
export const CODEX_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000
/** The backend ends a connection after 60 minutes; reconnect between requests before that. */
export const CODEX_WEBSOCKET_MAX_AGE_MS = 55 * 60_000
/** An unused connection is closed after this long; the next request reconnects and sends in full. */
export const CODEX_WEBSOCKET_IDLE_CLOSE_MS = 30 * 60_000
export const CODEX_WEBSOCKET_MAX_CONNECTIONS = 32
/** Upgrades that keep failing (a proxy without WebSocket support, an HTTP 426) stop being tried. */
export const CODEX_WEBSOCKET_HANDSHAKE_FAILURE_LIMIT = 3

const MAX_MESSAGE_BYTES_HEADER = 'x-codex-websocket-max-message-bytes'
const CONNECTION_LIMIT_CODE = 'websocket_connection_limit_reached'
const PREVIOUS_RESPONSE_NOT_FOUND_CODE = 'previous_response_not_found'
/** WebSocket close code for a message the server refuses as too large. */
const CLOSE_MESSAGE_TOO_BIG = 1009
const TERMINAL_EVENTS = new Set(['response.completed', 'response.incomplete', 'response.failed', 'error'])

type Item = Record<string, unknown>

/**
 * Whether the line may use the WebSocket. `DSH_CODEX_WEBSOCKET` decides for a deployment
 * (`0`/`false`/`off` or `1`/`true`/`on`); otherwise the saved setting, which defaults to on like
 * the official client.
 */
export function codexWebSocketEnabled(env: NodeJS.ProcessEnv = process.env, configured?: boolean | null): boolean {
  const raw = (env.DSH_CODEX_WEBSOCKET ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  if (raw === '1' || raw === 'true' || raw === 'on') return true
  return configured !== false
}

export interface CodexWebSocketTransportOptions {
  /** Read per request, so the setting applies without a restart. */
  enabled?: () => boolean
  /** The line's proxy for an upgrade to `url`; undefined connects directly. */
  dispatcher?: (url: string) => Dispatcher | undefined
  url?: string
  now?: () => number
  connectTimeoutMs?: number
  /** Budget for the first event after a request is sent. */
  firstEventTimeoutMs?: number
  idleCloseMs?: number
  maxAgeMs?: number
  maxConnections?: number
  fallbackMs?: number
  logger?: Pick<Console, 'info' | 'warn'>
}

export interface CodexWebSocketRequest {
  /** One connection per conversation, account and routing target. */
  readonly key: string
  /** The full Responses body, `input` included; the transport decides how much of it to send. */
  readonly payload: Record<string, unknown>
  readonly useResponsesLite: boolean
  /** Bounds the images of the items this request sends (see DeferredImageBudget). */
  readonly boundImages?: (input: Item[], from: number) => void
}

interface Baseline {
  readonly properties: string
  /** Hashes of the items the connection holds: the last input, then that response's output. */
  readonly items: readonly string[]
  readonly responseId: string
}

interface ActiveExchange {
  message(text: string): void
  closed(code: number, reason: string): void
}

interface Connection {
  readonly key: string
  readonly socket: WebSocket
  readonly openedAt: number
  lastUsedAt: number
  busy: boolean
  closed: boolean
  baseline: Baseline | null
  exchange: ActiveExchange | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
}

interface Frame {
  readonly text: string
  readonly incremental: boolean
  readonly properties: string
  readonly hashes: readonly string[]
}

type ExchangeOutcome =
  | { readonly kind: 'response'; readonly response: Response }
  | { readonly kind: 'resend-full' }
  | { readonly kind: 'http' }

/** Size limits the backend states on the upgrade, recorded per socket. */
const maxMessageBytesBySocket = new WeakMap<object, number>()
const trackedSockets = new WeakSet<object>()
let handshakeChannelSubscribed = false

function watchHandshakes(): void {
  if (handshakeChannelSubscribed) return
  handshakeChannelSubscribed = true
  // undici publishes the 101 response only on this channel; the WebSocket API hides its headers.
  subscribe('undici:websocket:open', (message) => {
    const event = message as { websocket?: object; handshakeResponse?: { headers?: unknown } }
    if (event.websocket === undefined || !trackedSockets.has(event.websocket)) return
    const limit = Number(headerValue(event.handshakeResponse?.headers, MAX_MESSAGE_BYTES_HEADER))
    if (Number.isSafeInteger(limit) && limit > 0) maxMessageBytesBySocket.set(event.websocket, limit)
  })
}

export class CodexWebSocketTransport {
  private readonly connections = new Map<string, Connection>()
  /**
   * Prefix hashes `continues` computed for a request, reused by its `open`. Keyed by the request
   * object, not by items: nothing rewrites a request's items between the two calls, while an HTTP
   * fallback may bound the same items before a later attempt builds a new request.
   */
  private readonly prefixHashes = new WeakMap<CodexWebSocketRequest, readonly string[]>()
  private readonly options: CodexWebSocketTransportOptions
  private readonly url: string
  private readonly now: () => number
  private cooldownUntil = 0
  private handshakeFailures = 0
  private disabled = false
  private announced = false

  constructor(options: CodexWebSocketTransportOptions = {}) {
    this.options = options
    this.url = options.url ?? CODEX_RESPONSES_WEBSOCKET_URL
    this.now = options.now ?? (() => Date.now())
    watchHandshakes()
  }

  /** Whether a request may try the WebSocket now. */
  available(): boolean {
    if (this.disabled || this.now() < this.cooldownUntil) return false
    return this.options.enabled?.() ?? true
  }

  /** Whether this request would continue its connection, so it needs no cold-start coordination. */
  continues(request: CodexWebSocketRequest): boolean {
    const connection = this.connections.get(request.key)
    if (connection === undefined || !this.reusable(connection)) return false
    const start = continuationStart(connection.baseline, request.payload)
    if (start === null) return false
    this.prefixHashes.set(request, start.hashes)
    return true
  }

  /**
   * Send one request. The Response streams the backend's events as SSE, so the HTTP parser reads
   * it unchanged; an error the backend states before the response starts comes back as an HTTP
   * status, so the caller's 401/429/404 handling applies too. `null` means use HTTP for this
   * request: the WebSocket is off or cooling down, the connection is busy, the upgrade failed,
   * or the socket closed before the response started.
   */
  async open(
    request: CodexWebSocketRequest,
    context: { readonly headers: Record<string, string>; readonly signal?: AbortSignal },
  ): Promise<Response | null> {
    if (!this.available()) return null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      throwIfAborted(context.signal)
      let connection = this.connections.get(request.key)
      if (connection?.busy === true) return null
      if (connection !== undefined && !this.reusable(connection)) {
        this.retire(connection)
        connection = undefined
      }
      // A resend after a lost continuation starts over on a fresh socket, so it is never incremental.
      const frame = attempt === 0
        ? buildFrame(request, connection?.baseline ?? null, this.prefixHashes.get(request))
        : buildFrame(request, null)
      this.prefixHashes.delete(request)
      const reused = connection !== undefined
      if (connection === undefined) {
        try {
          connection = await this.connect(request.key, context.headers, context.signal)
        } catch (error) {
          throwIfAborted(context.signal)
          throw error
        }
        if (connection === undefined) return null
      }
      const limit = maxMessageBytesBySocket.get(connection.socket)
      if (limit !== undefined && Buffer.byteLength(frame.text) > limit) {
        this.idle(connection)
        return null
      }
      const outcome = await this.exchange(connection, frame, context.signal, reused)
      if (outcome.kind === 'response') return outcome.response
      if (outcome.kind === 'http') return null
    }
    return null
  }

  /** Close every connection, e.g. when the plugin unloads. */
  dispose(): void {
    for (const connection of [...this.connections.values()]) this.retire(connection)
  }

  private reusable(connection: Connection): boolean {
    return !connection.closed
      && connection.socket.readyState === WebSocket.OPEN
      && this.now() - connection.openedAt < (this.options.maxAgeMs ?? CODEX_WEBSOCKET_MAX_AGE_MS)
  }

  private async connect(
    key: string,
    headers: Record<string, string>,
    signal: AbortSignal | undefined,
  ): Promise<Connection | undefined> {
    if (!this.makeRoom()) return undefined
    const dispatcher = this.options.dispatcher?.(this.url)
    let socket: WebSocket
    try {
      socket = new WebSocket(this.url, { headers, ...(dispatcher === undefined ? {} : { dispatcher }) })
    } catch (error) {
      this.noteHandshakeFailure(error)
      return undefined
    }
    trackedSockets.add(socket)
    const opened = await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => finish(false), this.options.connectTimeoutMs ?? CODEX_WEBSOCKET_CONNECT_TIMEOUT_MS)
      const onAbort = (): void => {
        cleanup()
        closeQuietly(socket)
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      const finish = (ok: boolean): void => {
        cleanup()
        resolve(ok)
      }
      const onOpen = (): void => finish(true)
      const onFail = (): void => finish(false)
      const cleanup = (): void => {
        clearTimeout(timer)
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('error', onFail)
        socket.removeEventListener('close', onFail)
        signal?.removeEventListener('abort', onAbort)
      }
      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onFail)
      socket.addEventListener('close', onFail)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    if (!opened) {
      closeQuietly(socket)
      this.noteHandshakeFailure()
      return undefined
    }
    this.handshakeFailures = 0
    if (!this.announced) {
      this.announced = true
      this.options.logger?.info('[dsh-chatgpt-subscription] Codex requests now continue over WebSocket: each conversation sends only what its connection does not hold.')
    }
    const connection: Connection = {
      key,
      socket,
      openedAt: this.now(),
      lastUsedAt: this.now(),
      busy: false,
      closed: false,
      baseline: null,
      exchange: undefined,
      idleTimer: undefined,
    }
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') {
        // The protocol is JSON text; a binary frame means the stream can no longer be trusted.
        connection.exchange?.closed(1003, 'unexpected binary frame')
        this.retire(connection)
        return
      }
      connection.exchange?.message(event.data)
    })
    socket.addEventListener('close', (event) => {
      connection.closed = true
      if (this.connections.get(key) === connection) this.connections.delete(key)
      if (connection.idleTimer !== undefined) clearTimeout(connection.idleTimer)
      connection.exchange?.closed(event.code, event.reason)
    })
    this.connections.set(key, connection)
    return connection
  }

  /** Room for one more connection: the least recently used idle one is closed if needed. */
  private makeRoom(): boolean {
    const limit = this.options.maxConnections ?? CODEX_WEBSOCKET_MAX_CONNECTIONS
    while (this.connections.size >= limit) {
      let oldest: Connection | undefined
      for (const connection of this.connections.values()) {
        if (connection.busy) continue
        if (oldest === undefined || connection.lastUsedAt < oldest.lastUsedAt) oldest = connection
      }
      if (oldest === undefined) return false
      this.retire(oldest)
    }
    return true
  }

  private exchange(
    connection: Connection,
    frame: Frame,
    signal: AbortSignal | undefined,
    reused: boolean,
  ): Promise<ExchangeOutcome> {
    connection.busy = true
    connection.lastUsedAt = this.now()
    if (connection.idleTimer !== undefined) {
      clearTimeout(connection.idleTimer)
      connection.idleTimer = undefined
    }
    const encoder = new TextEncoder()
    return new Promise<ExchangeOutcome>((resolve, reject) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined
      let started = false
      let finished = false
      // Informational events can precede `response.created`; they are delivered once it starts.
      const pending: string[] = []
      const firstEventTimer = setTimeout(() => {
        if (started) return
        settle()
        this.retire(connection)
        this.noteStreamFailure(1006, 'no event in time')
        reject(new Error('Codex WebSocket sent no event in time.'))
      }, this.options.firstEventTimeoutMs ?? 300_000)
      const onAbort = (): void => {
        if (finished) return
        settle()
        this.retire(connection)
        const reason = signal?.reason ?? new DOMException('Aborted', 'AbortError')
        if (!started) reject(reason)
        else controller?.error(reason)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const settle = (): void => {
        finished = true
        clearTimeout(firstEventTimer)
        signal?.removeEventListener('abort', onAbort)
        connection.exchange = undefined
      }
      const body = new ReadableStream<Uint8Array>({
        start(streamController) {
          controller = streamController
        },
        cancel: () => {
          // The reader stopped before the response ended: the socket may still carry its tail.
          if (finished) return
          settle()
          this.retire(connection)
        },
      })
      const deliver = (text: string): void => {
        controller?.enqueue(encoder.encode(sseFrame(text)))
      }
      const start = (): void => {
        started = true
        clearTimeout(firstEventTimer)
        for (const text of pending.splice(0)) deliver(text)
        resolve({
          kind: 'response',
          response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        })
      }
      connection.exchange = {
        message: (text) => {
          if (finished) return
          const event = parseEvent(text)
          const type = typeof event?.type === 'string' ? event.type : ''
          if (!started) {
            if (type === 'error') {
              const verdict = earlyError(event!, frame.incremental)
              if (verdict.kind !== 'stream') {
                settle()
                // The backend closes the socket after an error; never reuse it.
                this.retire(connection)
                resolve(verdict.kind === 'resend-full' ? { kind: 'resend-full' } : { kind: 'response', response: verdict.response })
                return
              }
            }
            if (!type.startsWith('response.') && type !== 'error') {
              pending.push(text)
              return
            }
            start()
          }
          deliver(text)
          if (!TERMINAL_EVENTS.has(type)) return
          settle()
          connection.baseline = type === 'response.completed' ? nextBaseline(frame, event!) : null
          controller?.close()
          this.idle(connection)
        },
        closed: (code, reason) => {
          if (finished) return
          settle()
          this.retire(connection)
          if (!started) {
            // Nothing of a response arrived. A refused size is about this request only, and goes
            // to HTTP. A kept socket the backend let go of while idle is retried on a fresh one;
            // a fresh one that fails is the transport's fault, so HTTP carries on for a while.
            if (code === CLOSE_MESSAGE_TOO_BIG) {
              resolve({ kind: 'http' })
              return
            }
            if (reused) {
              resolve({ kind: 'resend-full' })
              return
            }
            this.noteStreamFailure(code, reason)
            resolve({ kind: 'http' })
            return
          }
          this.noteStreamFailure(code, reason)
          controller?.error(new TypeError(
            `Codex WebSocket closed before the response finished (code ${code}${reason === '' ? '' : `: ${reason}`}).`,
          ))
        },
      }
      try {
        connection.socket.send(frame.text)
      } catch (error) {
        settle()
        this.retire(connection)
        this.noteStreamFailure(1006, error instanceof Error ? error.message : String(error))
        resolve({ kind: 'http' })
      }
    })
  }

  /** The connection waits for the next request, and closes itself if none comes. */
  private idle(connection: Connection): void {
    connection.busy = false
    connection.lastUsedAt = this.now()
    if (connection.closed) return
    if (connection.idleTimer !== undefined) clearTimeout(connection.idleTimer)
    connection.idleTimer = setTimeout(() => {
      if (!connection.busy) this.retire(connection)
    }, this.options.idleCloseMs ?? CODEX_WEBSOCKET_IDLE_CLOSE_MS)
    connection.idleTimer.unref?.()
  }

  private retire(connection: Connection): void {
    connection.closed = true
    connection.busy = false
    connection.baseline = null
    if (connection.idleTimer !== undefined) clearTimeout(connection.idleTimer)
    connection.idleTimer = undefined
    if (this.connections.get(connection.key) === connection) this.connections.delete(connection.key)
    closeQuietly(connection.socket)
  }

  private noteHandshakeFailure(error?: unknown): void {
    this.handshakeFailures += 1
    if (this.handshakeFailures >= CODEX_WEBSOCKET_HANDSHAKE_FAILURE_LIMIT) {
      this.disabled = true
      this.options.logger?.warn(`[dsh-chatgpt-subscription] Codex WebSocket upgrade failed ${this.handshakeFailures} times in a row; using HTTP until the plugin restarts.`)
      return
    }
    this.cooldownUntil = this.now() + (this.options.fallbackMs ?? CODEX_WEBSOCKET_FALLBACK_MS)
    const detail = error instanceof Error ? `: ${error.message}` : ''
    this.options.logger?.warn(`[dsh-chatgpt-subscription] Codex WebSocket upgrade failed${detail}; using HTTP for 5 minutes.`)
  }

  private noteStreamFailure(code: number, reason: string): void {
    this.cooldownUntil = this.now() + (this.options.fallbackMs ?? CODEX_WEBSOCKET_FALLBACK_MS)
    this.options.logger?.warn(`[dsh-chatgpt-subscription] Codex WebSocket closed (code ${code}${reason === '' ? '' : `: ${reason}`}); using HTTP for 5 minutes.`)
  }
}

/**
 * Where this request's new items start on a connection whose last response is `baseline`, or
 * null when it must be sent in full: a non-input field changed, or the input does not begin
 * with exactly what the connection holds (an edited, compacted or trimmed history). `known`
 * supplies hashes already computed for these same, unchanged items.
 */
export function continuationStart(
  baseline: Baseline | null,
  payload: Record<string, unknown>,
  known?: readonly string[],
): { readonly from: number; readonly hashes: readonly string[] } | null {
  if (baseline === null) return null
  if (requestProperties(payload) !== baseline.properties) return null
  const input = inputOf(payload)
  if (input.length < baseline.items.length) return null
  const hashes: string[] = []
  for (let index = 0; index < baseline.items.length; index += 1) {
    const hash = known?.[index] ?? itemHash(input[index])
    if (hash !== baseline.items[index]) return null
    hashes.push(hash)
  }
  return { from: baseline.items.length, hashes }
}

function buildFrame(request: CodexWebSocketRequest, baseline: Baseline | null, known?: readonly string[]): Frame {
  const { payload } = request
  const input = inputOf(payload)
  const continued = continuationStart(baseline, payload, known)
  const from = continued?.from ?? 0
  // Bound only what travels: on a continuation the earlier images are already in the connection.
  request.boundImages?.(input, from)
  // Bounding never touches the prefix, so its hashes stand; what is sent is hashed after it.
  const hashes = [...(continued?.hashes ?? []), ...input.slice(from).map(itemHash)]
  const { model, stream, service_tier: serviceTier, input: _input, ...rest } = payload
  // Routing fields first, as the official client orders them for gateways that read ahead.
  const message: Record<string, unknown> = {
    type: 'response.create',
    model,
    stream,
    ...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
    ...(continued === null ? {} : { previous_response_id: baseline!.responseId }),
    input: continued === null ? input : input.slice(from),
    ...rest,
    ...(request.useResponsesLite ? { client_metadata: { [CODEX_WEBSOCKET_LITE_METADATA_KEY]: 'true' } } : {}),
  }
  return {
    text: JSON.stringify(message),
    incremental: continued !== null,
    properties: requestProperties(payload),
    hashes,
  }
}

function nextBaseline(frame: Frame, event: Record<string, unknown>): Baseline | null {
  const response = record(event.response)
  const id = typeof response?.id === 'string' ? response.id : ''
  if (id === '' || response?.status === 'failed') return null
  const output = Array.isArray(response?.output) ? response.output : []
  return {
    properties: frame.properties,
    items: [...frame.hashes, ...output.map(itemHash)],
    responseId: id,
  }
}

type EarlyErrorVerdict =
  | { readonly kind: 'resend-full' }
  | { readonly kind: 'status'; readonly response: Response }
  | { readonly kind: 'stream' }

/**
 * An error the backend states before the response starts. A lost continuation (the
 * connection no longer holds the referenced response) and the 60-minute connection limit are
 * recovered by resending in full on a new socket; an error with an HTTP status becomes that
 * status; anything else is left to the stream parser, which maps in-band errors.
 */
function earlyError(event: Record<string, unknown>, incremental: boolean): EarlyErrorVerdict {
  const error = record(event.error)
  const code = typeof error?.code === 'string' ? error.code : undefined
  const message = typeof error?.message === 'string' ? error.message : ''
  const status = Number(event.status ?? event.status_code)
  if (code === CONNECTION_LIMIT_CODE) return { kind: 'resend-full' }
  if (incremental && (code === PREVIOUS_RESPONSE_NOT_FOUND_CODE
    || (status === 400 && /previous_response_id/i.test(message)))) return { kind: 'resend-full' }
  if (!Number.isInteger(status) || status < 400 || status > 599) return { kind: 'stream' }
  const headers = new Headers({ 'content-type': 'application/json' })
  for (const [name, value] of Object.entries(record(event.headers) ?? record(error?.headers) ?? {})) {
    if (typeof value === 'string' || typeof value === 'number') headers.set(name, String(value))
  }
  return {
    kind: 'status',
    response: new Response(JSON.stringify(error ?? event), { status, headers }),
  }
}

/** Every field but `input`, serialized: any change means the connection's context no longer applies. */
function requestProperties(payload: Record<string, unknown>): string {
  const { input: _input, ...rest } = payload
  return JSON.stringify(rest)
}

function inputOf(payload: Record<string, unknown>): Item[] {
  return Array.isArray(payload.input) ? payload.input as Item[] : []
}

function itemHash(item: unknown): string {
  return createHash('sha256').update(JSON.stringify(item) ?? '').digest('base64')
}

/** One SSE event per WebSocket message; a multi-line payload keeps its lines. */
function sseFrame(text: string): string {
  return `${text.split(/\r?\n/).map((line) => `data: ${line}`).join('\n')}\n\n`
}

function parseEvent(text: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(text))
  } catch {
    return null
  }
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (headers === null || headers === undefined) return undefined
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (Array.isArray(entry) && String(entry[0]).toLowerCase() === name) return String(entry[1])
    }
    return undefined
  }
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(key: string): unknown }).get(name)
    return value === null || value === undefined ? undefined : String(value)
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === name) return String(value)
    }
  }
  return undefined
}

function closeQuietly(socket: WebSocket): void {
  try {
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close(1000)
  } catch {
    // Already closing; nothing to release.
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}
