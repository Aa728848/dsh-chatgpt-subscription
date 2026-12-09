/**
 * High-frequency empty-polling loop guard.
 * Detects repeated no-progress status/job/agent polling calls within a bounded window
 * and appends a single-line hint to the tool result without altering systemPrompt,
 * tool schemas, or blocking legitimate reads.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { isRecord } from '../../common/json-utils.ts'
import {
  asRuntimeEventHost,
  disposeRuntimeSubscriptions,
  isRuntimeHookEnabled,
  subscribeRuntimeEvent,
} from '../event-host.ts'

function readPollingSessionId(agent: unknown): string | undefined {
  if (!isRecord(agent)) return undefined
  if (isRecord(agent['session'])) {
    const session = agent['session']
    if (isRecord(session['header']) && typeof session['header']['id'] === 'string' && session['header']['id'].trim() !== '') {
      return session['header']['id'].trim()
    }
    if (typeof session['id'] === 'string' && session['id'].trim() !== '') {
      return session['id'].trim()
    }
  }
  if (typeof agent['id'] === 'string' && agent['id'].trim() !== '') {
    return agent['id'].trim()
  }
  return undefined
}

export const POLLING_LOOP_PREFIX = '[POLLING | '
export const POLLING_DEFAULT_WINDOW_MS = 120_000
export const POLLING_DEFAULT_REPEAT_THRESHOLD = 3
export const POLLING_MAX_TRACKED_SESSIONS = 256
export const POLLING_MAX_TARGETS_PER_SESSION = 32

const POLLING_TOOLS: ReadonlySet<string> = new Set([
  'job_output',
  'job_list',
  'wait_agent',
  'list_agents',
  'bash',
  'pwsh',
  'win_bash',
])

const SLEEP_COMMAND_PATTERN = /^\s*(?:sleep\s+\d+|start-sleep(?:\s+-s(?:econds)?)?\s+\d+|timeout\s+\/t\s+\d+)\s*(?:[;&|].*)?$/i

const TERMINAL_JOB_STATUS_PATTERN = /"(?:status|state)"\s*:\s*"(?:completed|failed|killed|stopped|done|exited)"/i

interface TargetPollingState {
  fingerprint: string
  repeats: number
  firstAt: number
  lastAt: number
  remindedAtCount: number
}

interface SessionPollingState {
  readonly targets: Map<string, TargetPollingState>
  lastAt: number
}

export interface PollingObservation {
  readonly sessionId: string
  readonly toolName: string
  readonly targetKey: string
  readonly fingerprint: string
  readonly terminal: boolean
  readonly at: number
}

export interface PollingEvaluation {
  readonly shouldHint: boolean
  readonly repeats: number
  readonly elapsedMs: number
  readonly targetKey: string
}

export interface PollingLoopGuardOptions {
  readonly enabled?: () => boolean
  readonly now?: () => number
  readonly windowMs?: number
  readonly repeatThreshold?: number
  readonly maxSessions?: number
}

/** O(1) bounded output fingerprint: slices head and tail to stay linear-free on huge logs. */
export function fingerprintPollingResult(blocks: readonly ContentBlock[] | undefined): {
  readonly fingerprint: string
  readonly terminal: boolean
} {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { fingerprint: 'empty:0', terminal: false }
  }
  let totalChars = 0
  let head = ''
  let tail = ''
  for (const block of blocks) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const text = block.text
    totalChars += text.length
    if (head.length < 160) {
      head += text.slice(0, 160 - head.length)
    }
    if (text.length >= 160) {
      tail = text.slice(-160)
    } else {
      const combined = tail + text
      tail = combined.length > 160 ? combined.slice(-160) : combined
    }
  }
  const headNorm = head.replace(/\s+/g, ' ').trim()
  const tailNorm = tail.replace(/\s+/g, ' ').trim()
  const terminal = TERMINAL_JOB_STATUS_PATTERN.test(headNorm) || TERMINAL_JOB_STATUS_PATTERN.test(tailNorm)
  return {
    fingerprint: `${totalChars}:${headNorm}|${tailNorm}`,
    terminal,
  }
}

export function extractPollingTargetKey(toolName: string, args: unknown): string | undefined {
  if (!POLLING_TOOLS.has(toolName)) return undefined
  if (toolName === 'bash' || toolName === 'pwsh' || toolName === 'win_bash') {
    if (!isRecord(args)) return undefined
    const command = typeof args['command'] === 'string'
      ? args['command']
      : (typeof args['cmd'] === 'string' ? args['cmd'] : '')
    if (command === '' || !SLEEP_COMMAND_PATTERN.test(command.slice(0, 240))) return undefined
    return `${toolName}:sleep`
  }
  if (toolName === 'job_list' || toolName === 'list_agents') {
    return toolName
  }
  if (!isRecord(args)) return toolName
  for (const key of ['jobId', 'job_id', 'id', 'agentId', 'agent_id', 'sessionId', 'name']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return `${toolName}:${value.trim().slice(0, 64)}`
    }
  }
  return toolName
}

export function formatPollingLoopHint(evaluation: PollingEvaluation): string {
  const seconds = Math.max(0, Math.round(evaluation.elapsedMs / 1000))
  return `${POLLING_LOOP_PREFIX}target=${evaluation.targetKey} unchanged x${evaluation.repeats} in ${seconds}s — prefer a larger single timeoutMs, a bounded wait call, or ending the turn to wait for completion notifications instead of polling.]`
}

export class PollingLoopTracker {
  private readonly sessions: Map<string, SessionPollingState>
  private readonly windowMs: number
  private readonly repeatThreshold: number
  private readonly maxSessions: number

  constructor(options: Pick<PollingLoopGuardOptions, 'windowMs' | 'repeatThreshold' | 'maxSessions'> = {}) {
    this.sessions = new Map<string, SessionPollingState>()
    const win = options.windowMs
    this.windowMs = typeof win === 'number' && Number.isFinite(win) && win > 0 ? win : POLLING_DEFAULT_WINDOW_MS
    const threshold = options.repeatThreshold
    this.repeatThreshold = typeof threshold === 'number' && Number.isSafeInteger(threshold) && threshold >= 2
      ? threshold
      : POLLING_DEFAULT_REPEAT_THRESHOLD
    const cap = options.maxSessions
    this.maxSessions = typeof cap === 'number' && Number.isSafeInteger(cap) && cap > 0
      ? cap
      : POLLING_MAX_TRACKED_SESSIONS
  }

  observe(obs: PollingObservation): PollingEvaluation {
    const session = this.ensureSession(obs.sessionId, obs.at)
    if (obs.terminal) {
      session.targets.delete(obs.targetKey)
      return { shouldHint: false, repeats: 0, elapsedMs: 0, targetKey: obs.targetKey }
    }

    const existing = session.targets.get(obs.targetKey)
    if (
      existing === undefined
      || existing.fingerprint !== obs.fingerprint
      || obs.at - existing.lastAt > this.windowMs
    ) {
      this.setTarget(session, obs.targetKey, {
        fingerprint: obs.fingerprint,
        repeats: 1,
        firstAt: obs.at,
        lastAt: obs.at,
        remindedAtCount: 0,
      })
      return { shouldHint: false, repeats: 1, elapsedMs: 0, targetKey: obs.targetKey }
    }

    existing.repeats += 1
    existing.lastAt = obs.at
    const elapsedMs = Math.max(0, obs.at - existing.firstAt)
    // Emit on threshold and every threshold-sized interval afterwards to avoid flooding.
    const shouldHint = existing.repeats >= this.repeatThreshold
      && (existing.repeats - existing.remindedAtCount) >= this.repeatThreshold
    if (shouldHint) {
      existing.remindedAtCount = existing.repeats
    }
    return {
      shouldHint,
      repeats: existing.repeats,
      elapsedMs,
      targetKey: obs.targetKey,
    }
  }

  resetSession(sessionId: string): void {
    this.sessions.delete(sessionId.trim())
  }

  clear(): void {
    this.sessions.clear()
  }

  size(): number {
    return this.sessions.size
  }

  private ensureSession(sessionId: string, at: number): SessionPollingState {
    const key = sessionId.trim()
    const existing = this.sessions.get(key)
    if (existing !== undefined) {
      existing.lastAt = at
      this.sessions.delete(key)
      this.sessions.set(key, existing)
      return existing
    }
    const created: SessionPollingState = {
      targets: new Map<string, TargetPollingState>(),
      lastAt: at,
    }
    this.sessions.set(key, created)
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next()
      if (oldest.done === true) break
      this.sessions.delete(oldest.value)
    }
    return created
  }

  private setTarget(session: SessionPollingState, targetKey: string, state: TargetPollingState): void {
    session.targets.delete(targetKey)
    session.targets.set(targetKey, state)
    while (session.targets.size > POLLING_MAX_TARGETS_PER_SESSION) {
      const oldest = session.targets.keys().next()
      if (oldest.done === true) break
      session.targets.delete(oldest.value)
    }
  }
}

function appendHintToBlocks(blocks: readonly ContentBlock[] | undefined, hint: string): ContentBlock[] {
  const list = Array.isArray(blocks) ? [...blocks] : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const block = list[i]!
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text.includes(POLLING_LOOP_PREFIX)) return list
      list[i] = { ...block, text: `${block.text}\n\n${hint}` }
      return list
    }
  }
  list.push({ type: 'text', text: hint })
  return list
}

export function installPollingLoopGuard(
  ctx: unknown,
  options: PollingLoopGuardOptions = {},
): () => void {
  const host = asRuntimeEventHost(ctx)
  const now = options.now ?? (() => Date.now())
  const tracker = new PollingLoopTracker(options)
  let disposed = false

  const offSessionEvent = subscribeRuntimeEvent(host, 'session/event', (
    session: unknown,
    event: unknown,
  ) => {
    if (disposed || !isRecord(event) || event['type'] !== 'turn/start') return
    const sessionId = isRecord(session)
      ? (isRecord(session['header']) && typeof session['header']['id'] === 'string'
        ? session['header']['id']
        : (typeof session['id'] === 'string' ? session['id'] : undefined))
      : undefined
    if (sessionId !== undefined && sessionId.trim() !== '') {
      tracker.resetSession(sessionId)
    }
  })

  const offPostTool = subscribeRuntimeEvent(host, 'tools/post-execute', async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    if (disposed || !isRuntimeHookEnabled(options.enabled)) return decision
    if (decision.kind !== 'accept') return decision
    if ((decision as { value?: unknown }).value !== undefined) return decision

    const targetKey = extractPollingTargetKey(exec.name, (exec as { args?: unknown }).args)
    if (targetKey === undefined) return decision

    const sessionId = readPollingSessionId((exec as { agent?: unknown }).agent)
    if (sessionId === undefined) return decision

    const blocks = (decision as { content?: readonly ContentBlock[] }).content
      ?? (result as { content?: readonly ContentBlock[] }).content
    const { fingerprint, terminal } = fingerprintPollingResult(blocks)
    const evaluation = tracker.observe({
      sessionId,
      toolName: exec.name,
      targetKey,
      fingerprint,
      terminal,
      at: now(),
    })
    if (!evaluation.shouldHint) return decision

    const hint = formatPollingLoopHint(evaluation)
    return {
      ...decision,
      content: appendHintToBlocks(blocks, hint),
    } as PostToolDecision
  })

  return () => {
    if (disposed) return
    disposed = true
    disposeRuntimeSubscriptions([offSessionEvent, offPostTool])
    tracker.clear()
  }
}
