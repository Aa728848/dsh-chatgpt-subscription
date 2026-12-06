import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { NO_ANSWER_PHRASE } from '../../providers/minimax-code/mapper.ts'

/**
 * Resume a turn that ended without an answer. Forced thinking can spend a whole response
 * reasoning and then end with no text and no tool call; this hook resumes a bounded number
 * of consecutive answerless turns so the user is not left with an empty reply.
 */

export interface ResumeStreamOptions {
  readonly sessionId?: string | undefined
  /** Absent on an ordinary conversation request; set on an auxiliary call. */
  readonly purpose?: string | undefined
}

export interface ResumeChunk {
  readonly type: string
  readonly text?: string | undefined
  readonly blockType?: string | undefined
  readonly reason?: {
    readonly kind?: string | undefined
    readonly failure?: { readonly code?: string | undefined; readonly message?: string | undefined } | undefined
  } | undefined
}

/** Live Agent methods the hook calls; optional so an older host shape stays loadable. */
export interface ResumeAgentLike {
  readonly id?: unknown
  steer?(message: unknown): void
  whenIdle?(): Promise<unknown>
}

export type ResumeStreamListener = (
  options: ResumeStreamOptions,
  next: () => AsyncIterable<ResumeChunk>,
) => AsyncIterable<ResumeChunk>

/** Session disposal drops its resume bookkeeping with the Agent. */
export type ResumeAgentEventListener = (payload: { agent: unknown }) => void

export type ResumeListener = ResumeStreamListener | ResumeAgentEventListener

export interface ResumeListenerOptions {
  readonly global?: boolean
}

export interface NoAnswerResumeOptions {
  /** Consecutive answerless turns resumed before giving up (default 2). */
  maxResumes?: number
  text?: string
}

export interface ResolvedNoAnswerResumeOptions {
  maxResumes: number
  text: string
}

export const NO_ANSWER_RESUME =
  'Your previous response ended without an answer and without calling a tool. '
  + 'Continue from where you left off: either state the conclusion you already reached, '
  + 'or make the single next tool call that moves the task forward. Do not restart the analysis.'

export const DEFAULT_NO_ANSWER_RESUME_OPTIONS: ResolvedNoAnswerResumeOptions = {
  maxResumes: 2,
  text: NO_ANSWER_RESUME,
}

/**
 * Structural Context surface. `get` reaches the Agent registry without an `inject`
 * declaration; a property read may throw on a sibling fiber in a real host.
 */
export interface NoAnswerResumeContext {
  on?: (
    event: 'llm/stream' | 'agent/disposed',
    listener: ResumeListener,
    options?: ResumeListenerOptions,
  ) => unknown
  logger?: { info?(message: string): void; warn(message: string): void } | undefined
  get?(name: string): unknown
  readonly agents?: { get(id: unknown): unknown } | undefined
}

function pruneUndefined(options: NoAnswerResumeOptions): Partial<ResolvedNoAnswerResumeOptions> {
  const result: Partial<ResolvedNoAnswerResumeOptions> = {}
  if (options.maxResumes !== undefined) result.maxResumes = options.maxResumes
  if (options.text !== undefined) result.text = options.text
  return result
}

/**
 * Validate fail-loud and fill defaults: a zero resume budget would disable the hook while
 * looking enabled, and an empty continuation would wake the Agent with nothing to act on.
 */
export function resolveNoAnswerResumeOptions(
  options: NoAnswerResumeOptions = {},
): ResolvedNoAnswerResumeOptions {
  const resolved = { ...DEFAULT_NO_ANSWER_RESUME_OPTIONS, ...pruneUndefined(options) }
  if (!Number.isInteger(resolved.maxResumes) || resolved.maxResumes < 1) {
    throw new Error(`no-answer-resume: invalid maxResumes ${String(resolved.maxResumes)} — must be an integer >= 1`)
  }
  if (typeof resolved.text !== 'string' || resolved.text.trim() === '') {
    throw new Error('no-answer-resume: invalid text — must be a non-empty string')
  }
  return resolved
}

/** The resume message, carrying this package's own provenance. */
function createResumeMessage(text: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: PLUGIN_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary('The turn ended without an answer; it was resumed.'),
    },
  })
}

function agentId(raw: unknown): string | undefined {
  const id = (raw as { id?: unknown } | null | undefined)?.id
  return typeof id === 'string' ? id : undefined
}

function sessionKey(sessionId: string | undefined): string {
  return sessionId ?? ''
}

function asRegistry(value: unknown): { get(id: unknown): unknown } | undefined {
  return value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function'
    ? value as { get(id: unknown): unknown }
    : undefined
}

/** The Agent registry, read defensively so a narrower host still loads. */
function agentRegistry(ctx: NoAnswerResumeContext): { get(id: unknown): unknown } | undefined {
  try {
    const registry = asRegistry(typeof ctx.get === 'function' ? ctx.get('agents') : undefined)
    if (registry !== undefined) return registry
  } catch {
    // No reader, or one that refuses the name: the property answers.
  }
  try {
    return asRegistry(ctx.agents)
  } catch {
    return undefined
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function conversationCall(request: ResumeStreamOptions): boolean {
  return request.purpose === undefined
}

/**
 * Match the answerless-turn failure by code plus the reporting line's phrase, not the whole
 * message: the rest carries diagnostics that may change.
 */
function isAnswerlessFailure(chunk: ResumeChunk): boolean {
  const reason = chunk.reason
  if (reason === undefined || reason.kind !== 'error') return false
  const failure = reason.failure
  if (failure === undefined || failure.code !== 'PROVIDER_ERROR') return false
  return typeof failure.message === 'string' && failure.message.includes(NO_ANSWER_PHRASE)
}

/**
 * Whether a chunk carries output a reader can act on. Trimming matches the mapper's
 * answerlessness check, so blank deltas do not count.
 */
function isVisible(chunk: ResumeChunk): boolean {
  if (chunk.type === 'tool-call-delta') return true
  return chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.trim() !== ''
}

interface ResumeState {
  /** Consecutive answerless turns; reset by every completed turn, answered or not. */
  consecutive: number
  /** A resume is queued for this session and has not been delivered yet. */
  pending: boolean
}

/**
 * Install the resume hook; inert when the host exposes no event bus. A queued resume must
 * not reach a torn-down context after disposal.
 */
export function installNoAnswerResume(
  ctx: NoAnswerResumeContext,
  options: NoAnswerResumeOptions = {},
): (() => void) | undefined {
  const resolved = resolveNoAnswerResumeOptions(options)
  if (typeof ctx.on !== 'function') return undefined
  const sessions = new Map<string, ResumeState>()
  // The queued promise can outlive this plugin; steering into a released context would wake
  // an inbox nobody reads.
  let disposed = false

  /**
   * The Agent owning one request. Read per resume, not once at install: a service may appear
   * after this plugin loads, and an early property read would throw.
   */
  function resolveAgent(sessionId: string | undefined): ResumeAgentLike | undefined {
    if (sessionId === undefined) return undefined
    try {
      const registered = agentRegistry(ctx)?.get(sessionId)
      if (registered !== undefined && registered !== null) return registered as ResumeAgentLike
    } catch {
      // No registry, or one that refuses the id: there is no Agent to resume.
    }
    return undefined
  }

  function stateFor(sessionId: string | undefined): ResumeState {
    const key = sessionKey(sessionId)
    let state = sessions.get(key)
    if (state === undefined) {
      state = { consecutive: 0, pending: false }
      sessions.set(key, state)
    }
    return state
  }

  /**
   * Steer one continuation only once the Agent has no turn in flight. `whenIdle` is the
   * point: steering into a running turn is spliced into the inbox with no wake behind it.
   */
  function resume(
    state: ResumeState,
    agent: ResumeAgentLike,
    attempt: number,
    sessionId: string | undefined,
  ): void {
    const fire = (): void => {
      // The queued promise may outlive this plugin; never steer into a released context.
      if (disposed) return
      state.pending = false
      try {
        agent.steer?.(createResumeMessage(resolved.text))
        ctx.logger?.info?.(
          `no-answer-resume: resumed attempt ${attempt}/${resolved.maxResumes} (session ${sessionId ?? 'unidentified'})`,
        )
      } catch (error) {
        ctx.logger?.warn(`no-answer-resume: could not queue the resume: ${describeError(error)}`)
      }
    }
    const idle = typeof agent.whenIdle === 'function' ? agent.whenIdle() : undefined
    if (idle === undefined) {
      ctx.logger?.warn(
        'no-answer-resume: this host cannot report when the Agent is idle; the resume may not be picked up',
      )
      queueMicrotask(fire)
      return
    }
    Promise.resolve(idle).then(fire, () => fire())
  }

  /**
   * Decide what one completed stream means for its session. The budget counts consecutive
   * answerless turns, so every completed turn that did not report the failure ends the streak.
   */
  function settle(sessionId: string | undefined, answered: boolean, answerless: boolean): void {
    const state = stateFor(sessionId)
    if (!answerless || answered) {
      state.consecutive = 0
      // The turn that just completed is the one the queued resume steered toward, so its slot
      // is free again.
      state.pending = false
      return
    }
    // One queued resume per session: two turns can settle before the Agent reaches idle, and
    // each would otherwise spend budget and wake the same inbox twice.
    if (state.pending) return
    if (state.consecutive >= resolved.maxResumes) {
      ctx.logger?.warn(
        `no-answer-resume: gave up after ${state.consecutive} answerless turns in a row (session ${sessionId ?? 'unidentified'})`,
      )
      return
    }
    const agent = resolveAgent(sessionId)
    if (agent === undefined || typeof agent.steer !== 'function') {
      ctx.logger?.warn(
        `no-answer-resume: no Agent to resume (session ${sessionId ?? 'unidentified'})`,
      )
      return
    }
    state.consecutive += 1
    state.pending = true
    resume(state, agent, state.consecutive, sessionId)
  }

  function resumeStream(
    request: ResumeStreamOptions,
    next: () => AsyncIterable<ResumeChunk>,
  ): AsyncIterable<ResumeChunk> {
    return (async function* () {
      let answered = false
      let answerless = false
      // The finally runs on every exit; two exits describe nothing: the caller abandoned the
      // turn, or the inner stream threw. Neither may spend budget or clear the streak.
      let completed = false
      try {
        for await (const chunk of next()) {
          if (isVisible(chunk)) answered = true
          if (chunk.type === 'finish' && isAnswerlessFailure(chunk)) answerless = true
          yield chunk
        }
        completed = true
      } finally {
        // Only a conversation call owns a resumable turn; compaction and title calls are one-shot.
        if (completed && conversationCall(request)) settle(request.sessionId, answered, answerless)
      }
    })()
  }

  // Drop per-session state with the session: an entry otherwise survives every conversation
  // the process runs and its streak outlives the session that earned it.
  const releaseDisposed = ctx.on('agent/disposed', (payload: { agent: unknown }) => {
    const id = agentId(payload.agent)
    if (id !== undefined) sessions.delete(sessionKey(id))
  })
  const releaseStream = ctx.on('llm/stream', resumeStream, { global: true })
  return () => {
    disposed = true
    releaseListener(releaseStream)
    releaseListener(releaseDisposed)
    sessions.clear()
  }
}

function releaseListener(handle: unknown): void {
  if (typeof handle === 'function') {
    handle()
    return
  }
  const disposable = handle as { dispose?: () => void } | null | undefined
  disposable?.dispose?.()
}
