import { launchEnvironment } from './proxy.ts'
/**
 * Minimal ACP v1 client over stdio JSON-RPC. The needed protocol surface is small and
 * stable, so this avoids a second implementation and an unjustified runtime dependency.
 * Stdout carries protocol only; NDJSON frames must be assembled across chunk boundaries.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { createAcpProcessTemp, type AcpProcessTemp } from './process-temp.ts'
import { asRecord } from '../../common/json-utils.ts'

/** One JSON-RPC request id. */
export type AcpRequestId = number

/** One decoded protocol message. Unknown shapes stay opaque on purpose. */
export interface AcpMessage {
  jsonrpc?: string
  id?: AcpRequestId | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

/** How the client reaches the agent process. */
export interface AcpSpawnOptions {
  /** Absolute path to the executable. */
  command: string
  /** Arguments after the executable; `acp` is added by the caller. */
  args?: readonly string[]
  /** Working directory for the agent process. */
  cwd: string
  /** Extra environment entries layered over a scrubbed copy of this process's environment. */
  proxyEnv?: Record<string, string> | undefined
  env?: Readonly<Record<string, string>>
  /** Parent for this process's private temporary directory; defaults to DSH's ACP cache. */
  tempRoot?: string
  /** Grace after stdin EOF before the process is killed. */
  disposeEofGraceMs?: number
  /** Grace between the kill signal and a forced termination. */
  disposeGraceMs?: number
}

/** Handlers the session layers install on one connection. */
export interface AcpClientHandlers {
  /** A `session/update` notification, already unwrapped to its `update` payload. */
  onSessionUpdate?(sessionId: string, update: Record<string, unknown>): void
  /** A `session/request_permission` request; return the chosen option id or undefined to cancel. */
  onPermissionRequest?(
    sessionId: string,
    params: Record<string, unknown>,
  ): Promise<string | undefined> | string | undefined
  /** Called once when the child exits, with the reason it will be reported as. */
  onExit?(detail: AcpExitDetail): void
  /** Called whenever bytes arrive, so a watchdog can tell a slow model from a dead pipe. */
  onActivity?(): void
  /** Called with decoded stderr text as it arrives (never used for protocol frames). */
  onStderr?(text: string): void
}

/** Why the agent process is gone. */
export interface AcpExitDetail {
  /** Exit code when the process exited normally. */
  code?: number | null
  /** Signal when it was terminated. */
  signal?: string | null
  /** A bounded, human-readable tail of stderr; never contains a protocol frame. */
  stderrTail?: string
}

/** One ACP method failure, classified for the adapter's error mapping. */
export class AcpError extends Error {
  readonly code: number | undefined
  constructor(message: string, code?: number) {
    super(message)
    this.name = 'AcpError'
    this.code = code
  }
}

/** Session lifecycle methods one initialized ACP connection may use. */
export interface AcpSessionCapabilities {
  close: boolean
  resume: boolean
  load: boolean
}

/**
 * Read the session capabilities from one `initialize` result.
 *
 * ACP v1 gates load on the top-level boolean. Only a positively identified legacy
 * Antigravity extension can stand in for an omitted bit, never an explicit denial.
 */
export function readAcpSessionCapabilities(value: unknown): AcpSessionCapabilities {
  const root = asRecord(value)
  const agent = asRecord(root?.agentCapabilities) ?? asRecord(root?.agent_capabilities)
  const session = asRecord(agent?.sessionCapabilities) ?? asRecord(agent?.session_capabilities)
  const topLevelLoad = agent?.loadSession ?? agent?.load_session
  const vendor = asRecord(asRecord(agent?._meta)?.antigravity)
  const nestedLoad = vendor !== undefined && isCapabilityObject(session?.load)
  return {
    close: isCapabilityObject(session?.close),
    resume: isCapabilityObject(session?.resume),
    load: topLevelLoad === true || (topLevelLoad === undefined && nestedLoad),
  }
}

function isCapabilityObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface AcpFeatures {
  image: boolean
  http: boolean
  system: 'standard' | 'vendor' | undefined
  steering: boolean
}

export function acpFeatures(value: unknown): AcpFeatures {
  const root = asRecord(value)
  const agent = asRecord(root?.agentCapabilities) ?? asRecord(root?.agent_capabilities)
  const session = asRecord(agent?.sessionCapabilities) ?? asRecord(agent?.session_capabilities)
  const prompt = asRecord(agent?.promptCapabilities) ?? asRecord(agent?.prompt_capabilities)
  const mcp = asRecord(agent?.mcpCapabilities) ?? asRecord(agent?.mcp_capabilities)
  const vendor = asRecord(asRecord(agent?._meta)?.antigravity)
  const append = asRecord(vendor?.systemPrompt)?.append
  return {
    image: prompt?.image === true,
    http: mcp?.http === true,
    system: isCapabilityObject(session?.systemPrompt ?? session?.system_prompt) ? 'standard'
      : append === true || isCapabilityObject(append) ? 'vendor' : undefined,
    steering: isCapabilityObject(session?.steering) || vendor?.steering === true,
  }
}

export function supportsAcpSystemPromptAppend(value: unknown): boolean {
  return acpFeatures(value).system !== undefined
}

/** PyInstaller onefile needs time to unpack and to remove its own `_MEI` directory after stdin EOF. */
export const ACP_DISPOSE_EOF_GRACE_MS = 60_000

/** A second, shorter bound applies only after the graceful EOF window has elapsed. */
export const ACP_DISPOSE_KILL_GRACE_MS = 10_000

/** Bound on the stderr tail kept for diagnostics. */
const STDERR_TAIL_BYTES = 2_048

/** Bound on one queued outbound frame; a caller cannot make the agent buffer without limit. */
const MAX_PENDING_REQUESTS = 64

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
}

/**
 * One live ACP connection.
 *
 * A connection is not reentrant: the adapter owns turn sequencing, and this class
 * only guarantees that a response settles its own request and that a notification
 * reaches its handler in arrival order.
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly decoder = new StringDecoder('utf8')
  private readonly pending = new Map<AcpRequestId, PendingRequest>()
  private remainder = ''
  private nextId = 1
  private closed = false
  private stderrTail = ''
  private handlers: AcpClientHandlers
  /** Whether the last initialize result advertised `sessionCapabilities.close`. */
  private sessionClose = false
  /** Whether the last initialize result advertised `sessionCapabilities.resume`. */
  private sessionResume = false
  /** Whether the last initialize result advertised `session/load`. */
  private sessionLoad = false
  private readonly disposeEofGraceMs: number
  private readonly disposeGraceMs: number
  private readonly temp: AcpProcessTemp
  private exitDetail: AcpExitDetail | undefined

  constructor(options: AcpSpawnOptions, handlers: AcpClientHandlers = {}) {
    this.handlers = handlers
    this.disposeEofGraceMs = options.disposeEofGraceMs ?? ACP_DISPOSE_EOF_GRACE_MS
    this.disposeGraceMs = options.disposeGraceMs ?? ACP_DISPOSE_KILL_GRACE_MS
    this.temp = createAcpProcessTemp(options.tempRoot)
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(options.command, [...(options.args ?? [])], {
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...launchEnvironment(this.temp.environment, options.proxyEnv), ...options.env },
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams
    } catch (error) {
      this.temp.release()
      throw error
    }
    this.child = child

    this.child.stdout.on('data', (chunk: Buffer) => {
      this.handlers.onActivity?.()
      this.consume(this.decoder.write(chunk))
    })
    this.child.stdout.on('end', () => {
      this.consume(this.decoder.end())
    })
    this.child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES)
      this.handlers.onStderr?.(text)
    })
    this.child.stdin.on('error', error => this.failAll(error))
    this.child.on('error', (error) => {
      // A failed spawn has no process and will never emit exit.
      if (this.child.pid === undefined) this.closed = true
      this.temp.release()
      this.failAll(error)
    })
    this.child.on('exit', (code, signal) => {
      this.exitDetail = {
        code,
        signal,
        ...(this.stderrTail === '' ? {} : { stderrTail: redactStderr(this.stderrTail) }),
      }
      this.closed = true
      // PyInstaller owns and removes its nested `_MEI` directory during a graceful
      // exit. Remove only our now-empty run directory; never recursively delete a
      // temporary tree, and never sweep `_MEI*` from the user's system TEMP.
      this.temp.release()
      this.failAll(new AcpError(`Antigravity ACP process exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`))
      this.handlers.onExit?.(this.exitDetail)
    })
  }

  /** Whether the underlying process is still running. */
  get alive(): boolean {
    return !this.closed
  }

  /**
   * Remember the capabilities an `initialize` result advertised. ACP requires clients to check a session
   * capability before using its method; a warm process reused across turns therefore keeps this bit
   * alongside the connection rather than letting each turn guess from the server version.
   */
  noteAgentCapabilities(value: unknown): void {
    const capabilities = readAcpSessionCapabilities(value)
    this.sessionClose = capabilities.close
    this.sessionResume = capabilities.resume
    this.sessionLoad = capabilities.load
  }

  /** Whether this connection may be asked to close a session explicitly. */
  get supportsSessionClose(): boolean {
    return this.sessionClose
  }

  /** Whether this connection may reconnect to an existing session without replay. */
  get supportsSessionResume(): boolean {
    return this.sessionResume
  }

  /** Whether this connection may restore a session and replay its history to the client. */
  get supportsSessionLoad(): boolean {
    return this.sessionLoad
  }

  /**
   * Replace the handlers for the next turn. A warm process outlives the turn that started it, and every
   * turn owns its own update queue and bridge. Re-binding is how a pooled connection is handed to the
   * next turn without leaking the previous turn's queue into it.
   */
  rebind(handlers: AcpClientHandlers): void {
    this.handlers = handlers
  }

  /** The exit facts, once the process is gone. */
  get exit(): AcpExitDetail | undefined {
    return this.exitDetail
  }

  /**
   * Send one request and resolve with its `result`.
   */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new AcpError('Antigravity ACP process is not running'))
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new AcpError('Too many in-flight Antigravity ACP requests', -32603))
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        this.pending.delete(id)
        reject(abortError())
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          reject(abortError())
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
      })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** Send one notification (no response expected). */
  notify(method: string, params: unknown): void {
    if (this.closed) return
    this.write({ jsonrpc: '2.0', method, params })
  }

  /**
   * Stop the process.
   *
   * Closing stdin first gives the agent its documented shutdown path; only a
   * process that does not exit inside the grace is signalled. Both graces are
   * bounded so a wedged child cannot hold a turn forever.
   */
  async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.failAll(new AcpError('Antigravity ACP connection closed'))
    const exited = new Promise<void>((resolve) => this.child.once('exit', () => resolve()))
    try {
      this.child.stdin.end()
    } catch {
      // Already gone; the exit promise below still settles.
    }
    if (await settlesWithin(exited, this.disposeEofGraceMs)) return
    try {
      this.child.kill()
    } catch {
      // Escalation below is unconditional.
    }
    if (await settlesWithin(exited, this.disposeGraceMs)) return
    try {
      this.child.kill('SIGKILL')
    } catch {
      // Nothing left to escalate to.
    }
  }

  private write(message: unknown): void {
    try {
      this.child.stdin.write(JSON.stringify(message) + '\n')
    } catch (error) {
      this.failAll(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private consume(text: string): void {
    if (text === '') return
    this.remainder += text
    for (;;) {
      const index = this.remainder.indexOf('\n')
      if (index < 0) break
      const line = this.remainder.slice(0, index).trim()
      this.remainder = this.remainder.slice(index + 1)
      if (line === '') continue
      let message: AcpMessage
      try {
        message = JSON.parse(line) as AcpMessage
      } catch {
        // A malformed line is a protocol violation, not a licence to kill the
        // process: the server may have appended a diagnostic. It is counted but
        // not echoed - the raw frame could carry anything.
        continue
      }
      if (asRecord(message) !== undefined) this.dispatch(message)
    }
  }

  private dispatch(message: AcpMessage): void {
    if (typeof message.method === 'string' && message.id !== undefined) {
      void this.handleServerRequest(message.method, message.id, message.params)
      return
    }
    if (typeof message.method === 'string') {
      if (message.method === 'session/update') {
        const params = asRecord(message.params)
        const sessionId = asString(params?.sessionId)
        const update = asRecord(params?.update)
        if (sessionId !== undefined && update !== undefined) this.handlers.onSessionUpdate?.(sessionId, update)
      }
      return
    }
    const id = typeof message.id === 'number' ? message.id : undefined
    if (id === undefined) return
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    if (message.error !== undefined) {
      const failure = asRecord(message.error)
      const text = typeof failure?.message === 'string' ? failure.message : 'Antigravity ACP request failed'
      pending.reject(new AcpError(text, typeof failure?.code === 'number' ? failure.code : -32603))
      return
    }
    pending.resolve(message.result)
  }

  private async handleServerRequest(method: string, id: AcpRequestId | string, params: unknown): Promise<void> {
    if (method !== 'session/request_permission') {
      // Anything this client does not implement is refused explicitly; silently
      // ignoring it would leave the agent waiting on a response forever.
      this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported ACP request: ${method}` } })
      return
    }
    const record = asRecord(params) ?? {}
    const sessionId = asString(record.sessionId) ?? ''
    let optionId: string | undefined
    try {
      optionId = await this.handlers.onPermissionRequest?.(sessionId, record)
    } catch {
      optionId = undefined
    }
    if (optionId === undefined) {
      this.write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } })
      return
    }
    this.write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId } } })
  }

  private failAll(error: Error): void {
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const entry of pending) entry.reject(error)
  }
}

const connections = new WeakMap<AcpClient, Record<string, unknown>>()

/** All session users must consult capabilities from this connection, including one-shot probes. */
export async function initializeAcpClient(client: AcpClient, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
  signal?.throwIfAborted()
  const negotiated = connections.get(client)
  if (negotiated !== undefined) return negotiated
  const init = asRecord(await client.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } },
    clientInfo: { name: 'dsh-chatgpt-subscription', version: '1.0.0' },
  }, signal))
  signal?.throwIfAborted()
  if (init?.protocolVersion !== 1) throw new AcpError('Incompatible ACP version. Expected protocol v1.', -32601)
  connections.set(client, init)
  client.noteAgentCapabilities?.(init)
  return init
}

/** A metadata probe needs only the session/new reply, never a live conversation. */
export async function probeAcpSession(
  client: AcpClient, signal?: AbortSignal, initialized?: Record<string, unknown> | null,
) {
  const init = initialized === undefined ? await initializeAcpClient(client, signal) : initialized ?? undefined
  signal?.throwIfAborted()
  const session = asRecord(await client.request('session/new', { cwd: process.cwd(), mcpServers: [] }, signal))
  if (typeof session?.sessionId === 'string') await closeAcpSession(client, session.sessionId)
  return { init, session }
}

/** Close only when advertised. A wedged optional RPC must not prevent cleanup or fail the turn. */
export async function closeAcpSession(client: AcpClient, acpSessionId: string): Promise<void> {
  if (!client.alive || !client.supportsSessionClose) return
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 2_000)
  timer.unref?.()
  try {
    await client.request('session/close', { sessionId: acpSessionId }, abort.signal)
  } catch {
    // Disposal still owns the process; failure to close is not worth failing a turn.
  } finally {
    clearTimeout(timer)
  }
}

function abortError(): Error {
  const error = new Error('Antigravity ACP request was cancelled')
  error.name = 'AbortError'
  return error
}

/** Resolve after the promise or the budget, whichever comes first. */
function settlesWithin(promise: Promise<unknown>, budgetMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, budgetMs)
    timer.unref?.()
    void promise.then(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    })
  })
}

function redactStderr(text: string): string {
  return text.replace(/([A-Za-z0-9_\-]{24,})/g, '[redacted]').slice(-STDERR_TAIL_BYTES)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}
