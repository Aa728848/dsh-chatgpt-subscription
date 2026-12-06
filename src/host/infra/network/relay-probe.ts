/**
 * Read-only child-to-parent delivery diagnostic from durable events plus live Agent:
 * metadata only, bounded result excerpt for known failures, inert unless enabled,
 * never throws.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHomeDir } from '../../common/home.ts'

export const RELAY_PROBE_ENV = 'DSH_CHATGPT_SUBSCRIPTION_RELAY_PROBE'

export const RELAY_PROBE_FILE_ENV = 'DSH_CHATGPT_SUBSCRIPTION_RELAY_PROBE_FILE'

export const RELAY_PROBE_FILE_NAME = 'relay-probe.log'

export const RELAY_PROBE_MAX_BYTES = 2 * 1024 * 1024

const SUMMARY_MAX = 120
const EXCERPT_MAX = 200
const DEFAULT_MAX_OBSERVED_SESSIONS = 64

export const RELAY_SOURCE_KINDS: readonly string[] = [
  'agent-message',
  'subagent-settled',
  'subagent-report',
]

/** Tool names a child uses to report back. */
const CHILD_SEND_TOOLS: readonly string[] = ['send_message', 'report']

/** Phrases marking a delivery the runtime refused. */
const DELIVERY_FAILURE_MARKERS: readonly string[] = [
  'direct parent is not live',
  'PARENT_UNAVAILABLE',
  'was not delivered',
  'is closing',
  'ACTIVATION_CLOSING',
]

export interface ProbeSession {
  readonly id: string
  readonly header?: {
    readonly origin?: unknown
    readonly parentSession?: unknown
    readonly [key: string]: unknown
  } | undefined
}

export interface ProbeEvent {
  readonly type?: unknown
  readonly seq?: unknown
  readonly data?: unknown
}

export interface ProbeAgent {
  readonly status?: unknown
  readonly inbox?: {
    readonly nextStep?: readonly unknown[]
    readonly nextTurn?: readonly unknown[]
  } | undefined
}

export interface AgentsLookup {
  get(id: string): ProbeAgent | undefined
}

export interface RelayProbeSink {
  write(line: string): void
}

export interface RelayProbeOptions {
  readonly sink: RelayProbeSink
  readonly agents?: AgentsLookup | undefined
  readonly clock?: (() => number) | undefined
  readonly maxObservedSessions?: number | undefined
}

export interface RelayProbeContext {
  on(event: 'session/event', listener: (session: ProbeSession, event: ProbeEvent) => void): unknown
  get?(name: string): unknown
  logger?: { info(message: string): void } | undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

function sessionTag(session: ProbeSession | undefined): string {
  if (session === undefined) return 'session=?'
  const id = typeof session.id === 'string' && session.id !== '' ? session.id : '?'
  const origin = text(session.header?.origin)
  const parent = text(session.header?.parentSession)
  const parentTag = parent === undefined || parent === '' ? '' : ` parent=${parent}`
  return `session=${id}${parentTag}${origin === undefined ? '' : ` origin=${origin}`}`
}

function blocksSummary(content: unknown): string {
  if (!Array.isArray(content)) return 'blocks=none visible=no'
  const counts = new Map<string, number>()
  let visible = false
  let chars = 0
  for (const block of content) {
    const value = record(block)
    const type = text(value?.type) ?? 'unknown'
    counts.set(type, (counts.get(type) ?? 0) + 1)
    if (type === 'tool-call') visible = true
    const body = text(value?.text)
    if (body !== undefined) {
      chars += body.length
      if (type === 'text' && body.trim().length > 0) visible = true
    }
  }
  const histogram = [...counts].map(([type, n]) => `${type}:${n}`).join(',')
  return `blocks=${histogram || 'none'} chars=${chars} visible=${visible ? 'yes' : 'no'}`
}

/** Every method is fail-open: an unexpected shape is dropped, never thrown. */
export class RelayProbe {
  private readonly observed = new Set<string>()
  private readonly started: number
  private readonly clock: () => number
  private readonly maxObserved: number
  private seen: number | undefined
  failures = 0

  constructor(private readonly options: RelayProbeOptions) {
    this.clock = options.clock ?? (() => Date.now())
    this.started = this.clock()
    this.maxObserved = Math.max(1, options.maxObservedSessions ?? DEFAULT_MAX_OBSERVED_SESSIONS)
  }

  observe(session: ProbeSession, event: ProbeEvent): void {
    try {
      this.step(session, event)
    } catch {
      this.failures += 1
    }
  }

  private step(session: ProbeSession, event: ProbeEvent): void {
    const type = text(event?.type)
    if (type === undefined) return
    const data = record(event.data)
    if (data === undefined) return
    switch (type) {
      case 'agent/inbox/spliced':
        this.onSplice(session, data)
        return
      case 'user/message':
        this.onUserMessage(session, data)
        return
      case 'tool/call':
        this.onToolCall(session, data)
        return
      case 'tool/result':
        this.onToolResult(session, data)
        return
      default:
        break
    }
    if (!this.observed.has(session.id)) return
    switch (type) {
      case 'turn/start':
        this.line(`turn-start turn=${count(data.turn) ?? '?'}`)
        return
      case 'turn/end':
        this.line(`turn-end turn=${count(data.turn) ?? '?'} reason=${this.turnReason(data.reason)}`)
        this.line(`agent-state ${this.agentState(session)}`)
        return
      case 'step/start':
        this.line(`step-start turn=${count(data.turn) ?? '?'} step=${count(data.step) ?? '?'}`)
        return
      case 'request/header':
        this.observedRequest(data)
        return
      case 'assistant/message': {
        const message = record(data.message)
        const source = record(message?.source)
        const model = source === undefined
          ? ''
          : ` model=${text(source.provider) ?? '?'}/${text(source.model) ?? '?'}`
        this.line(`assistant turn=${count(data.turn) ?? '?'} step=${count(data.step) ?? '?'}${model} ${blocksSummary(message?.content)}`)
        return
      }
      default:
        return
    }
  }

  private onSplice(session: ProbeSession, data: Record<string, unknown>): void {
    const target = text(data.target) ?? '?'
    const inserted = Array.isArray(data.inserted) ? data.inserted : []
    const removed = count(data.removedCount) ?? 0
    const outcomes: string[] = []
    for (const entry of inserted) {
      const message = record(entry)
      const source = record(message?.source)
      const kind = text(source?.kind) ?? ''
      if (!RELAY_SOURCE_KINDS.includes(kind)) continue
      outcomes.push(`kind=${kind}${this.formTag(source)} msg=${text(message?.id) ?? '?'}`)
    }
    if (outcomes.length > 0) {
      this.watch(session)
      this.line(`inbox-insert ${sessionTag(session)} target=${target} pending=${this.pending(session)} ${outcomes.join(' ')}`)
      return
    }
    if (!this.observed.has(session.id)) return
    if (removed === 0 && inserted.length === 0) return
    const outcome = text(data.outcome)
    this.line(`inbox-splice ${sessionTag(session)} target=${target} inserted=${inserted.length} removed=${removed}${outcome === undefined ? '' : ` outcome=${outcome}`} pending=${this.pending(session)}`)
  }

  private onUserMessage(session: ProbeSession, data: Record<string, unknown>): void {
    const message = record(data.message)
    const source = record(message?.source)
    const kind = text(source?.kind) ?? '?'
    const boundary = RELAY_SOURCE_KINDS.includes(kind)
    if (boundary) this.watch(session)
    if (!boundary && !this.observed.has(session.id)) return
    const sender = text(source?.senderSessionId)
    const senderTag = sender === undefined || sender === '' ? '' : ` sender=${sender}`
    this.line(`user-committed ${sessionTag(session)} kind=${kind}${this.formTag(source)} msg=${text(message?.id) ?? '?'}${senderTag} turn=${count(data.turn) ?? '-'} ${blocksSummary(message?.content)} pending=${this.pending(session)}`)
    if (boundary) this.line(`agent-state ${this.agentState(session)}`)
  }

  private onToolCall(session: ProbeSession, data: Record<string, unknown>): void {
    const message = record(data.message)
    if (!Array.isArray(message?.content)) return
    for (const block of message.content) {
      const value = record(block)
      if (text(value?.type) !== 'tool-call') continue
      const name = text(value?.name) ?? ''
      if (!CHILD_SEND_TOOLS.includes(name)) continue
      this.line(`child-send ${sessionTag(session)} tool=${name} call=${text(value?.id) ?? '?'}`)
    }
  }

  private onToolResult(session: ProbeSession, data: Record<string, unknown>): void {
    const message = record(data.message)
    if (!Array.isArray(message?.content)) return
    for (const block of message.content) {
      const value = record(block)
      if (value === undefined || text(value.type) !== 'tool-result') continue
      const body = this.toolResultText(value.content)
      const marker = DELIVERY_FAILURE_MARKERS.find(candidate => body.includes(candidate))
      if (marker === undefined) continue
      this.line(`child-send-failed ${sessionTag(session)} call=${text(value.toolCallId) ?? '?'} marker=${JSON.stringify(marker)} excerpt=${JSON.stringify(oneLine(body, EXCERPT_MAX))}`)
    }
  }

  private toolResultText(content: unknown): string {
    if (!Array.isArray(content)) return ''
    const parts: string[] = []
    for (const block of content) {
      const value = record(block)
      const body = text(value?.text)
      if (body !== undefined) parts.push(body)
    }
    return parts.join(' ')
  }

  private observedRequest(data: Record<string, unknown>): void {
    const header = record(data.header)
    const config = record(header?.config)
    if (config === undefined) return
    const series = data.startsSeries === true ? ' startsSeries=yes' : ''
    this.line(`request provider=${text(config.provider) ?? '?'} model=${text(config.model) ?? '?'} reason=${text(data.reason) ?? '-'}${series}`)
  }

  private turnReason(reason: unknown): string {
    const value = record(reason)
    if (value === undefined) return oneLine(String(reason ?? '?'), SUMMARY_MAX)
    const kind = text(value.kind) ?? '?'
    const failure = record(value.error)
    if (failure === undefined) return kind
    const code = text(failure.code) ?? '?'
    const message = text(failure.message)
    return message === undefined ? `${kind} code=${code}` : `${kind} code=${code} message=${JSON.stringify(oneLine(message, SUMMARY_MAX))}`
  }

  private formTag(source: Record<string, unknown> | undefined): string {
    if (source === undefined) return ''
    const form = text(source.form)
    const summary = text(source.summary)
    const plugin = text(source.plugin)
    return `${form === undefined ? '' : ` form=${form}`}${plugin === undefined ? '' : ` plugin=${plugin}`}${summary === undefined ? '' : ` summary=${JSON.stringify(oneLine(summary, SUMMARY_MAX))}`}`
  }

  private agentState(session: ProbeSession): string {
    const agent = this.options.agents?.get(session.id)
    if (agent === undefined) return `${sessionTag(session)} resident=no`
    const status = text(agent.status) ?? '?'
    return `${sessionTag(session)} resident=yes status=${status} pending=${agent.inbox === undefined ? '?' : `nextStep:${agent.inbox.nextStep?.length ?? 0},nextTurn:${agent.inbox.nextTurn?.length ?? 0}`}`
  }

  private pending(session: ProbeSession): string {
    const agent = this.options.agents?.get(session.id)
    if (agent?.inbox === undefined) return 'nextStep:?,nextTurn:?'
    return `nextStep:${agent.inbox.nextStep?.length ?? 0},nextTurn:${agent.inbox.nextTurn?.length ?? 0}`
  }

  private watch(session: ProbeSession): void {
    if (this.observed.has(session.id)) return
    if (this.observed.size >= this.maxObserved) {
      const oldest = this.observed.values().next()
      if (!oldest.done) this.observed.delete(oldest.value)
    }
    this.observed.add(session.id)
  }

  private line(line: string): void {
    const elapsed = Math.max(0, this.clock() - this.started)
    const stamp = new Date(this.clock()).toISOString()
    try {
      this.options.sink.write(`${stamp} +${elapsed}ms ${line}`)
    } catch {
      this.failures += 1
    }
  }

  head(path: string): void {
    this.line(`probe-start pid=${process.pid} path=${JSON.stringify(path)}`)
  }

  get observedCount(): number {
    return this.observed.size
  }

  mark(seq: unknown): void {
    const value = count(seq)
    if (value !== undefined) this.seen = value
  }

  get lastSeq(): number | undefined {
    return this.seen
  }
}

export interface RelayProbeEnvOptions {
  /** Env-file fallback is opt-in, so a caller never reads configuration behind the injected environment. */
  readonly envFile?: string | null
  readonly home?: string
}

export function relayProbeEnvFile(home: string = dshHomeDir()): string {
  return join(home, '.env')
}

/** Read a constant probe key from the process environment, then the optional env file. */
export function relayProbeEnvValue(
  key: string,
  env: Record<string, string | undefined>,
  options: RelayProbeEnvOptions = {},
): string | undefined {
  const direct = env[key]?.trim()
  if (direct !== undefined && direct !== '') return direct
  if (options.envFile === undefined || options.envFile === null) return undefined
  try {
    if (!existsSync(options.envFile)) return undefined
    const content = readFileSync(options.envFile, 'utf8')
    const pattern = new RegExp(`^(?:export\\s+)?${key}\\s*=\\s*["']?([^"'\\r\\n]*)["']?\\s*$`, 'm')
    const value = content.match(pattern)?.[1]?.trim()
    return value === undefined || value === '' ? undefined : value
  } catch {
    return undefined
  }
}

export function relayProbeEnabled(
  env: Record<string, string | undefined> = process.env,
  options: RelayProbeEnvOptions = {},
): boolean {
  const raw = relayProbeEnvValue(RELAY_PROBE_ENV, env, options)?.toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

export function relayProbeLogPath(
  env: Record<string, string | undefined> = process.env,
  options: RelayProbeEnvOptions = {},
): string {
  const override = relayProbeEnvValue(RELAY_PROBE_FILE_ENV, env, options)
  return override ?? join(options.home ?? dshHomeDir(), RELAY_PROBE_FILE_NAME)
}

export function createFileRelayProbeSink(
  options: { path: string; maxBytes?: number },
): RelayProbeSink {
  const maxBytes = options.maxBytes ?? RELAY_PROBE_MAX_BYTES
  let ready = false
  return {
    write(line: string): void {
      try {
        if (!ready) {
          mkdirSync(dirname(options.path), { recursive: true })
          ready = true
        }
        const size = statSync(options.path, { throwIfNoEntry: false })?.size ?? 0
        if (size > maxBytes) writeFileSync(options.path, '', 'utf8')
        appendFileSync(options.path, `${line}\n`, 'utf8')
      } catch {
      }
    },
  }
}

/** Attach the probe to durable events; the returned disposer detaches it. */
export function installRelayProbe(
  ctx: RelayProbeContext,
  options: RelayProbeOptions & { path?: string },
): () => void {
  const agents = options.agents ?? (ctx.get?.('agents') as AgentsLookup | undefined)
  const probe = new RelayProbe(agents === undefined ? options : { ...options, agents })
  probe.head(options.path ?? '(unknown)')
  const listener = (session: ProbeSession, event: ProbeEvent): void => {
    probe.observe(session, event)
  }
  const handle = ctx.on('session/event', listener)
  return () => {
    if (typeof handle === 'function') {
      (handle as () => void)()
      return
    }
    const disposable = handle as { dispose?: () => void } | null | undefined
    disposable?.dispose?.()
  }
}
