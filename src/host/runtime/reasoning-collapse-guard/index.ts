
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'

/**
 * The `llm/stream` fields this guard reads. `sessionId` binds a stream to its
 * Agent; `purpose` distinguishes one-shot auxiliary calls that own no turn to resume.
 */
export interface GuardStreamOptions {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly sessionId?: string | undefined
  /** Absent on an ordinary conversation request; set on an auxiliary call. */
  readonly purpose?: string | undefined
}

export interface GuardChunk {
  readonly type: string
  readonly text?: string | undefined
}

/** Live Agent methods the guard calls; optional so an older host shape stays loadable. */
export interface GuardAgentLike {
  readonly id?: unknown
  cancel?(cause: { kind: 'hook'; reason: string }, options?: { keepInbox?: boolean }): void
  steer?(message: unknown): void
}

export type GuardStreamListener = (
  options: GuardStreamOptions,
  next: () => AsyncIterable<GuardChunk>,
) => AsyncIterable<GuardChunk>

export type GuardAgentEventListener = (payload: { agent: unknown }) => void

export type GuardListener = GuardStreamListener | GuardAgentEventListener

export interface GuardListenerOptions {
  readonly global?: boolean
}

/** Structural Context surface, so the guard loads on every supported harness generation. */
export interface ReasoningCollapseContext {
  on?: (
    event: 'llm/stream' | 'agent/created' | 'agent/disposed',
    listener: GuardListener,
    options?: GuardListenerOptions,
  ) => unknown
  logger?: { warn(message: string): void } | undefined
  /**
   * Read a service from the store without an `inject` requirement. Cordis throws when a
   * plugin reads a sibling fiber's property undeclared, so `ctx.get` is the real-host route;
   * the property and lifecycle map keep narrower hosts loadable.
   */
  get?(name: string): unknown
  /** The harness Agent registry; lets a late install resolve an already-created Agent. */
  readonly agents?: { get(id: unknown): unknown } | undefined
}

export interface GuardOptions {
  windowChars?: number
  minWindowChars?: number
  threshold?: number
  ngramSize?: number
  maxBreaksPerTurn?: number
  cooldownMs?: number
  includeModels?: string[]
  matchRequest?: ((request: GuardStreamOptions) => boolean) | undefined
  /**
   * Recurrence floor for the semantic signal (default 0.35). Healthy traces peak
   * near 0.19 while paraphrased and verbatim loops measure 0.75 and 0.99.
   */
  semanticThreshold?: number
  /**
   * Sentences a claim must be separated from to count as recurrence (default 6).
   * Without a lag, healthy enumeration looks like repetition.
   */
  semanticLag?: number
  /**
   * Characters required before semantic scoring (default 360), deliberately below
   * `minWindowChars`: long answers often contain only a few large steps.
   */
  semanticMinChars?: number
  semanticMinSentences?: number
  /**
   * Consecutive windows both signals must hold before a break (default 3). This
   * bounds confidence, independently of the per-turn break budget.
   */
  semanticConfirmations?: number
  /**
   * Lowest literal score the low-literal path accepts (default 0.6). A paraphrased
   * loop can score 0.676 against 0.85 verbatim, but 0.6 stays above healthy peaks.
   */
  semanticLiteralFloor?: number
  /**
   * Semantic score the low-literal path demands (default 0.45). Weaker literal
   * evidence requires stronger semantic evidence; must exceed `semanticThreshold`.
   */
  semanticStrictThreshold?: number
  /**
   * Maximum share of distinct sentences on the low-literal path (default 0.47).
   * Recurrence alone cannot separate circling from listing; novelty can.
   */
  semanticDistinctCeiling?: number
  /** Consecutive low-literal windows required (default 5); must exceed `semanticConfirmations`. */
  semanticStrictConfirmations?: number
  now?: () => number
}

export interface ResolvedGuardOptions {
  windowChars: number
  minWindowChars: number
  threshold: number
  ngramSize: number
  maxBreaksPerTurn: number
  cooldownMs: number
  includeModels: string[]
  matchRequest?: ((request: GuardStreamOptions) => boolean) | undefined
  semanticThreshold: number
  semanticLag: number
  semanticMinChars: number
  semanticMinSentences: number
  semanticConfirmations: number
  semanticLiteralFloor: number
  semanticStrictThreshold: number
  semanticDistinctCeiling: number
  semanticStrictConfirmations: number
  now: () => number
}

export const DEFAULT_GUARD_OPTIONS: ResolvedGuardOptions = {
  windowChars: 4096,
  minWindowChars: 1500,
  threshold: 0.85,
  ngramSize: 8,
  maxBreaksPerTurn: 3,
  cooldownMs: 30000,
  includeModels: [],
  semanticThreshold: 0.35,
  semanticLag: 6,
  semanticMinChars: 360,
  semanticMinSentences: 8,
  semanticConfirmations: 3,
  semanticLiteralFloor: 0.6,
  semanticStrictThreshold: 0.45,
  semanticDistinctCeiling: 0.47,
  semanticStrictConfirmations: 5,
  now: () => Date.now(),
}

// One upstream delta can be a single character; sample at 64-char granularity
// so a stream does not turn rescanning into per-character work.
const SCORE_INTERVAL_CHARS = 64
const SCORE_FLUSH_CHUNKS: ReadonlySet<string> = new Set(['block-end', 'text-delta', 'finish'])

function pruneUndefined(options: GuardOptions): Partial<ResolvedGuardOptions> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) result[key] = value
  }
  return result as Partial<ResolvedGuardOptions>
}

/**
 * Validate options fail-loud and fill defaults; an invalid threshold, window or
 * budget throws instead of silently substituting a value the caller did not choose.
 */
export function resolveGuardOptions(options: GuardOptions = {}): ResolvedGuardOptions {
  const resolved: ResolvedGuardOptions = { ...DEFAULT_GUARD_OPTIONS, ...pruneUndefined(options) }
  if (!Number.isInteger(resolved.windowChars) || resolved.windowChars < 1) {
    throw new Error(`reasoning-collapse-guard: invalid windowChars ${String(resolved.windowChars)} — must be an integer >= 1`)
  }
  if (!Number.isInteger(resolved.ngramSize) || resolved.ngramSize < 2) {
    throw new Error(`reasoning-collapse-guard: invalid ngramSize ${String(resolved.ngramSize)} — must be an integer >= 2`)
  }
  if (!Number.isInteger(resolved.minWindowChars) || resolved.minWindowChars < 1) {
    throw new Error(`reasoning-collapse-guard: invalid minWindowChars ${String(resolved.minWindowChars)} — must be an integer >= 1`)
  }
  if (resolved.minWindowChars > resolved.windowChars) {
    throw new Error(`reasoning-collapse-guard: invalid minWindowChars ${resolved.minWindowChars} — must not exceed windowChars ${resolved.windowChars}`)
  }
  if (resolved.windowChars < resolved.ngramSize) {
    throw new Error(`reasoning-collapse-guard: windowChars ${resolved.windowChars} is smaller than ngramSize ${resolved.ngramSize}`)
  }
  if (!Number.isFinite(resolved.threshold) || resolved.threshold <= 0 || resolved.threshold >= 1) {
    throw new Error(`reasoning-collapse-guard: invalid threshold ${String(resolved.threshold)} — must be strictly between 0 and 1`)
  }
  if (!Number.isInteger(resolved.maxBreaksPerTurn) || resolved.maxBreaksPerTurn < 1) {
    throw new Error(`reasoning-collapse-guard: invalid maxBreaksPerTurn ${String(resolved.maxBreaksPerTurn)} — must be an integer >= 1`)
  }
  if (!Number.isInteger(resolved.cooldownMs) || resolved.cooldownMs < 0) {
    throw new Error(`reasoning-collapse-guard: invalid cooldownMs ${String(resolved.cooldownMs)} — must be an integer >= 0`)
  }
  if (!Number.isFinite(resolved.semanticThreshold) || resolved.semanticThreshold <= 0 || resolved.semanticThreshold >= 1) {
    throw new Error(`reasoning-collapse-guard: invalid semanticThreshold ${String(resolved.semanticThreshold)} — must be strictly between 0 and 1`)
  }
  if (!Number.isInteger(resolved.semanticLag) || resolved.semanticLag < 1) {
    throw new Error(`reasoning-collapse-guard: invalid semanticLag ${String(resolved.semanticLag)} — must be an integer >= 1`)
  }
  if (!Number.isInteger(resolved.semanticMinChars) || resolved.semanticMinChars < 1) {
    throw new Error(`reasoning-collapse-guard: invalid semanticMinChars ${String(resolved.semanticMinChars)} — must be an integer >= 1`)
  }
  if (resolved.semanticMinChars > resolved.windowChars) {
    throw new Error(`reasoning-collapse-guard: invalid semanticMinChars ${resolved.semanticMinChars} — must not exceed windowChars ${resolved.windowChars}`)
  }
  if (!Number.isInteger(resolved.semanticMinSentences) || resolved.semanticMinSentences < 2) {
    throw new Error(`reasoning-collapse-guard: invalid semanticMinSentences ${String(resolved.semanticMinSentences)} — must be an integer >= 2`)
  }
  if (!Number.isInteger(resolved.semanticConfirmations) || resolved.semanticConfirmations < 1) {
    throw new Error(`reasoning-collapse-guard: invalid semanticConfirmations ${String(resolved.semanticConfirmations)} — must be an integer >= 1`)
  }
  if (!Number.isFinite(resolved.semanticLiteralFloor) || resolved.semanticLiteralFloor <= 0 || resolved.semanticLiteralFloor >= 1) {
    throw new Error(`reasoning-collapse-guard: invalid semanticLiteralFloor ${String(resolved.semanticLiteralFloor)} — must be strictly between 0 and 1`)
  }

  if (!Number.isFinite(resolved.semanticStrictThreshold) || resolved.semanticStrictThreshold <= 0 || resolved.semanticStrictThreshold >= 1) {
    throw new Error(`reasoning-collapse-guard: invalid semanticStrictThreshold ${String(resolved.semanticStrictThreshold)} — must be strictly between 0 and 1`)
  }
  // The low path's thresholds are derived, not validated: raising the high path
  // past it is how a caller disables semantic detection, so the low path follows.
  if (!Number.isFinite(resolved.semanticDistinctCeiling) || resolved.semanticDistinctCeiling <= 0 || resolved.semanticDistinctCeiling >= 1) {
    throw new Error(`reasoning-collapse-guard: invalid semanticDistinctCeiling ${String(resolved.semanticDistinctCeiling)} — must be strictly between 0 and 1`)
  }
  if (!Number.isInteger(resolved.semanticStrictConfirmations) || resolved.semanticStrictConfirmations < 1) {
    throw new Error(`reasoning-collapse-guard: invalid semanticStrictConfirmations ${String(resolved.semanticStrictConfirmations)} — must be an integer >= 1`)
  }

  if (!Array.isArray(resolved.includeModels) || resolved.includeModels.some(entry => typeof entry !== 'string')) {
    throw new Error('reasoning-collapse-guard: includeModels must be an array of strings')
  }
  if (resolved.matchRequest !== undefined && typeof resolved.matchRequest !== 'function') {
    throw new Error('reasoning-collapse-guard: matchRequest must be a function')
  }
  if (typeof resolved.now !== 'function') {
    throw new Error('reasoning-collapse-guard: now must be a function')
  }
  // The low-literal path stays at least as strict as the high path under any
  // configuration; clamping its floor leaves the path inert rather than wrong.
  resolved.semanticStrictThreshold = Math.max(resolved.semanticStrictThreshold, resolved.semanticThreshold)
  resolved.semanticStrictConfirmations = Math.max(resolved.semanticStrictConfirmations, resolved.semanticConfirmations + 1)
  resolved.semanticLiteralFloor = Math.min(resolved.semanticLiteralFloor, resolved.threshold)
  return resolved
}

/**
 * `1 - uniqueNgrams / totalNgrams` over the whole window. A partial window would
 * dilute repetition that occurs inside the trailing text.
 */
export function collapseScore(window: string, n: number): number {
  if (!Number.isSafeInteger(n) || n <= 0 || window.length < n) return 0
  const grams = new Set<string>()
  let total = 0
  for (let i = 0; i + n <= window.length; i++) {
    grams.add(window.slice(i, i + n))
    total++
  }
  if (total === 0) return 0
  return 1 - grams.size / total
}
/**
 * Split mixed CJK/Latin reasoning into normalized sentences. An ASCII `.!?` ends
 * a sentence only before whitespace or end-of-text, so decimals and file names do
 * not become edges; whitespace and case are folded for comparison.
 */
export function splitSentences(text: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    const next = text[i + 1]
    const cjk = CJK_TERMINATORS.has(char)
    const latin = LATIN_TERMINATORS.has(char) && (next === undefined || TRAILING_SPACE.test(next))
    if (!cjk && !latin) continue
    parts.push(text.slice(start, i + 1))
    start = i + 1
  }
  parts.push(text.slice(start))
  const sentences: string[] = []
  for (const part of parts) {
    const normalized = part.replace(WHITESPACE_RUN, ' ').trim().toLowerCase()
    if (normalized.length > 0) sentences.push(normalized)
  }
  return sentences
}

const CJK_TERMINATORS: ReadonlySet<string> = new Set(['\u3002', '\uff01', '\uff1f'])
const LATIN_TERMINATORS: ReadonlySet<string> = new Set(['.', '!', '?'])
const TRAILING_SPACE = /\s/
const WHITESPACE_RUN = /\s+/g

/** Pack three UTF-16 code units into an exact 48-bit integer (< 2^53) to avoid substring allocations. */
function sentencePackedGrams(sentence: string): number[] {
  const len = sentence.length
  if (len < SEMANTIC_NGRAM_SIZE) return []
  const seen = new Set<number>()
  const out: number[] = []
  let c0 = sentence.charCodeAt(0)
  let c1 = sentence.charCodeAt(1)
  for (let i = 2; i < len; i++) {
    const c2 = sentence.charCodeAt(i)
    const packed = c0 * 4294967296 + (((c1 << 16) | c2) >>> 0)
    if (!seen.has(packed)) {
      seen.add(packed)
      out.push(packed)
    }
    c0 = c1
    c1 = c2
  }
  return out
}

/**
 * Mean best Jaccard match of each sentence against one at least `lag` positions
 * earlier. Uses an incremental 3-gram inverted index so disjoint sentences run
 * in near-linear time while staying mathematically identical to pairwise Jaccard.
 */
export function semanticRecurrence(window: string, lag: number): number {
  return sentenceRecurrence(splitSentences(window), lag)
}

function sentenceRecurrence(sentences: readonly string[], lag: number): number {
  const n = sentences.length
  if (lag <= 0 || n <= lag) return 0
  const grams = new Array<number[]>(n)
  for (let i = 0; i < n; i++) grams[i] = sentencePackedGrams(sentences[i]!)

  const postings = new Map<number, number[]>()
  const seenExact = new Set<string>()
  const sharedCounts = new Int32Array(n)
  const touched: number[] = []
  let total = 0
  let counted = 0

  for (let i = lag; i < n; i++) {
    const addIdx = i - lag
    const addGrams = grams[addIdx]!
    if (addGrams.length > 0) {
      seenExact.add(sentences[addIdx]!)
      for (let g = 0; g < addGrams.length; g++) {
        const key = addGrams[g]!
        let list = postings.get(key)
        if (list === undefined) {
          list = [addIdx]
          postings.set(key, list)
        } else {
          list.push(addIdx)
        }
      }
    }

    const current = grams[i]!
    const curSize = current.length
    counted++
    if (curSize === 0) continue
    if (seenExact.has(sentences[i]!)) {
      total += 1
      continue
    }

    touched.length = 0
    for (let g = 0; g < curSize; g++) {
      const list = postings.get(current[g]!)
      if (list === undefined) continue
      for (let k = 0; k < list.length; k++) {
        const j = list[k]!
        const prev = sharedCounts[j]!
        if (prev === 0) touched.push(j)
        sharedCounts[j] = prev + 1
      }
    }

    let best = 0
    for (let t = 0; t < touched.length; t++) {
      const j = touched[t]!
      const shared = sharedCounts[j]!
      sharedCounts[j] = 0
      const union = curSize + grams[j]!.length - shared
      const sim = shared / union
      if (sim > best) best = sim
    }
    total += best
  }
  return counted === 0 ? 0 : total / counted
}

const SEMANTIC_NGRAM_SIZE = 3

/**
 * Share of sentences never stated before. A list reuses its frame like a loop but
 * writes a new sentence per row, so exact normalized-sentence equality separates
 * listing from circling where recurrence cannot.
 */
export function distinctSentenceRatio(window: string): number {
  return distinctRatioOf(splitSentences(window))
}

function distinctRatioOf(sentences: readonly string[]): number {
  if (sentences.length < 2) return 1
  return new Set(sentences).size / sentences.length
}

export const RESUME_HINT =
  'Your previous reasoning became repetitive and was stopped before it finished. '
  + 'Resume from what you already established instead of restarting the analysis, '
  + 'and keep the rest of this response short.'

export const RESUME_HINT_STRICT =
  'Your reasoning has now repeated across two attempts. Do not re-derive the '
  + 'analysis a third time. Either state the conclusion you already reached, or '
  + 'make the single next tool call that moves the task forward. Keep this '
  + 'response to a few sentences.'

interface BreakerState {
  breaksThisTurn: number
  /** `-1` until the first stop, so a fresh budget is never inside its own cooldown. */
  lastBreakAt: number
  exhausted: boolean
  resuming: boolean
  /**
   * Consecutive windows clearing the high-literal bar; this is confidence, not the
   * per-turn break budget, and it resets on disagreement or a break. The low path
   * keeps a separate count because it acts on different, weaker evidence.
   */
  dualStreak: number
  lowStreak: number
  notedLiteralOnly: boolean
  notedSemanticOnly: boolean
}

function createBreakerState(): BreakerState {
  return {
    breaksThisTurn: 0,
    lastBreakAt: -Infinity,
    exhausted: false,
    resuming: false,
    dualStreak: 0,
    lowStreak: 0,
    notedLiteralOnly: false,
    notedSemanticOnly: false,
  }
}

/**
 * Build the queued resume with the harness message factory and this package's
 * source kind. A steer payload without an id or source is rejected by
 * `session.append` after the abort, ending the turn with no explanation.
 */
function createResumeMessage(text: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: PLUGIN_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary('Reasoning collapsed; the attempt was stopped and resumed.'),
    },
  })
}

function appendWindow(current: string, addition: string, limit: number): string {
  const combined = current + addition
  return combined.length > limit ? combined.slice(-limit) : combined
}

function agentId(raw: unknown): string | undefined {
  const id = (raw as { id?: unknown } | null | undefined)?.id
  return typeof id === 'string' ? id : undefined
}

function asRegistry(value: unknown): { get(id: unknown): unknown } | undefined {
  return (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function'
    ? value as { get(id: unknown): unknown }
    : undefined)
}

/**
 * Resolve the Agent registry through `ctx.get` first. Property access without an `inject`
 * declaration throws in a real host before the cancel that marks the turn interrupted;
 * guard both reads so a host without the service still loads.
 */
function agentRegistry(ctx: ReasoningCollapseContext): { get(id: unknown): unknown } | undefined {
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    const registry = asRegistry(viaGet)
    if (registry !== undefined) return registry
  } catch {
  }
  try {
    return asRegistry(ctx.agents)
  } catch {
    return undefined
  }
}

export function resolveRegisteredAgent(
  ctx: ReasoningCollapseContext,
  sessionId: string | undefined,
): GuardAgentLike | undefined {
  if (sessionId === undefined) return undefined
  try {
    const agent = agentRegistry(ctx)?.get(sessionId)
    return agent === undefined || agent === null ? undefined : agent as GuardAgentLike
  } catch {
    return undefined
  }
}

/**
 * Whether a request owns a turn that can be stopped and resumed. Compaction and
 * session-title calls are one-shot; an older host leaves `purpose` undefined.
 */
function conversationCall(request: GuardStreamOptions): boolean {
  return request.purpose === undefined
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/**
 * Install the guard; inert without an event bus. Resuming resolves the live Agent from the
 * request's `sessionId` through the registry, falling back to the lifecycle map. The break
 * budget follows the request's abort signal, so attempts within one turn share it.
 */
export function installReasoningCollapseGuard(
  ctx: ReasoningCollapseContext,
  options: GuardOptions = {},
): (() => void) | undefined {
  const resolved = resolveGuardOptions(options)
  if (typeof ctx.on !== 'function') return undefined
  const watched = new Set(resolved.includeModels)
  const breakers = new WeakMap<object, BreakerState>()
  // Session id -> Agent, filled by lifecycle events as a fallback when no registry exists.
  const known = new Map<string, GuardAgentLike>()
  let disposed = false

  const releaseCreated = ctx.on('agent/created', (payload: { agent: unknown }) => {
    remember(payload.agent)
  })
  const releaseDisposed = ctx.on('agent/disposed', (payload: { agent: unknown }) => {
    const id = agentId(payload.agent)
    if (id !== undefined) known.delete(id)
  })
  const releaseStream = ctx.on('llm/stream', guardStream, { global: true })

  function remember(raw: unknown): void {
    const agent = raw as GuardAgentLike | null | undefined
    if (agent === undefined || agent === null) return
    const id = agentId(agent)
    if (id !== undefined) known.set(id, agent)
  }

  /**
   * The Agent owning one request. The registry is read first because it answers for
   * an Agent created before this guard was installed; the lifecycle map cannot.
   */
  function resolveAgent(sessionId: string | undefined): GuardAgentLike | undefined {
    if (sessionId === undefined) return undefined
    try {
      // Read per break: a service may appear after this plugin loads, and an early
      // property read would throw.
      const registered = agentRegistry(ctx)?.get(sessionId)
      if (registered !== undefined && registered !== null) return registered as GuardAgentLike
    } catch {
    }
    return known.get(sessionId)
  }

  function breakerFor(key: object): BreakerState {
    let state = breakers.get(key)
    if (state === undefined) {
      state = createBreakerState()
      breakers.set(key, state)
    }
    return state
  }

  function watchedModel(model: string | undefined): boolean {
    if (watched.size === 0) return true
    return model !== undefined && watched.has(model)
  }

  /**
   * Stop the attempt and queue at most one resume. The microtask lets cancellation settle
   * before steering, so the wake starts a fresh turn with the kept inbox. Without an Agent the
   * runaway is still cut, and the log says why it could not resume.
   * Deliberately steers a hint instead of calling `sessionController.resumeQueue`: breaking off
   * needs the anti-repetition instruction itself, whereas `resumeQueue` adds no message and is a
   * no-op on an empty inbox (or would consume unrelated queued items without the hint).
   */
  function breakOff(
    state: BreakerState,
    literal: number,
    semantic: number,
    path: 'high-literal' | 'low-literal',
    agent: GuardAgentLike | undefined,
    sessionId: string | undefined,
  ): void {
    state.breaksThisTurn++
    state.lastBreakAt = resolved.now()
    // The streaks belonged to the attempt that just ended; carrying them over would
    // let the next attempt inherit confirmations it never earned.
    state.dualStreak = 0
    state.lowStreak = 0
    ctx.logger?.warn(
      `reasoning-collapse-guard: stopped degenerate reasoning on the ${path} path after `
      + `${path === 'high-literal' ? resolved.semanticConfirmations : resolved.semanticStrictConfirmations} confirmed windows `
      + `(literal ${literal.toFixed(3)}, semantic ${semantic.toFixed(3)}, `
      + `break ${state.breaksThisTurn}/${resolved.maxBreaksPerTurn}, `
      + `session ${sessionId ?? 'unidentified'}`
      + `${agent === undefined ? ', no agent to resume' : ''})`,
    )
    if (agent === undefined) return
    agent.cancel?.({ kind: 'hook', reason: 'reasoning-collapse-guard' }, { keepInbox: true })
    if (agent.steer === undefined || state.resuming) return
    state.resuming = true
    const text = state.breaksThisTurn >= 2 ? RESUME_HINT_STRICT : RESUME_HINT
    queueMicrotask(() => {
      state.resuming = false
      if (disposed) return
      try {
        agent.steer?.(createResumeMessage(text))
      } catch (error) {
        // The break is already taken; a resume that cannot be built must not become an
        // unhandled rejection on top of it.
        ctx.logger?.warn(`reasoning-collapse-guard: could not queue the resume: ${describeError(error)}`)
      }
    })
  }

  /**
   * Report one signal holding without the other, once per kind per turn: a runaway
   * can hold a signal for hundreds of windows and bury the diagnostic that matters.
   */
  function noteLoneSignal(
    state: BreakerState,
    kind: 'literal' | 'semantic',
    literal: number | undefined,
    semantic: number | undefined,
    sessionId: string | undefined,
  ): void {
    if (kind === 'literal' ? state.notedLiteralOnly : state.notedSemanticOnly) return
    if (kind === 'literal') state.notedLiteralOnly = true
    else state.notedSemanticOnly = true
    ctx.logger?.warn(
      `reasoning-collapse-guard: observed the ${kind} signal alone `
      + `(literal ${literal === undefined ? 'not scored' : literal.toFixed(3)}, `
      + `semantic ${semantic === undefined ? 'not scored' : semantic.toFixed(3)}, `
      + `session ${sessionId ?? 'unidentified'}) — the other signal has not agreed, not acting`
    )
  }

  /**
   * Report an agreeing run that ended before confirmation, so two short runs do not
   * read like one long run in the log.
   */
  function noteStreakCleared(state: BreakerState, reached: number, sessionId: string | undefined): void {
    ctx.logger?.warn(
      `reasoning-collapse-guard: the signals stopped agreeing after ${reached} `
      + `of ${resolved.semanticConfirmations} windows (session ${sessionId ?? 'unidentified'}) — streak cleared, not acting`
    )
  }

  function noteLowStreakCleared(reached: number, sessionId: string | undefined): void {
    ctx.logger?.warn(
      `reasoning-collapse-guard: the low-literal bars stopped holding after ${reached} `
      + `of ${resolved.semanticStrictConfirmations} windows (session ${sessionId ?? 'unidentified'}) — streak cleared, not acting`
    )
  }

  function notePendingLowConfirmation(
    state: BreakerState,
    literal: number,
    semantic: number,
    distinct: number,
    sessionId: string | undefined,
  ): void {
    ctx.logger?.warn(
      `reasoning-collapse-guard: low-literal bars hold in window ${state.lowStreak}`
      + `/${resolved.semanticStrictConfirmations} (literal ${literal.toFixed(3)} >= ${resolved.semanticLiteralFloor}, `
      + `semantic ${semantic.toFixed(3)} >= ${resolved.semanticStrictThreshold}, `
      + `distinct ${distinct.toFixed(3)} <= ${resolved.semanticDistinctCeiling}, `
      + `session ${sessionId ?? 'unidentified'}) — not acting yet`
    )
  }

  /** Report a window where both signals held but the confirmation streak is still short. */
  function notePendingConfirmation(
    state: BreakerState,
    literal: number,
    semantic: number,
    sessionId: string | undefined,
  ): void {
    ctx.logger?.warn(
      `reasoning-collapse-guard: both signals hold in window ${state.dualStreak}`
      + `/${resolved.semanticConfirmations} (literal ${literal.toFixed(3)}, `
      + `semantic ${semantic.toFixed(3)}, session ${sessionId ?? 'unidentified'}) — not acting yet`
    )
  }

  function guardStream(
    request: GuardStreamOptions,
    next: () => AsyncIterable<GuardChunk>,
  ): AsyncIterable<GuardChunk> {
    // The break budget is keyed on the request's abort signal, so every attempt in a
    // turn shares it and a new turn starts clean; a static instance backs signal-less requests.
    const key: object = request.signal ?? STATIC_KEY
    const state = breakerFor(key)
    if (
      state.exhausted
      || !watchedModel(request.model)
      || (resolved.matchRequest !== undefined && !resolved.matchRequest(request))
      || !conversationCall(request)
    ) return next()
    // Resolve once per attempt: the owning Agent cannot change between chunks of one stream.
    const agent = resolveAgent(request.sessionId)

    async function* guarded(): AsyncIterable<GuardChunk> {
      let window = ''
      let charsSinceScore = 0
      for await (const chunk of next()) {
        if (state.exhausted) {
          yield chunk
          continue
        }
        // A new content block resets the window, so a retry inside the same turn is
        // scored on its own output.
        if (chunk.type === 'block-start') {
          window = ''
          charsSinceScore = 0
        }
        if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          window = appendWindow(window, chunk.text, resolved.windowChars)
          charsSinceScore += chunk.text.length
        }
        const scoringDue = charsSinceScore >= SCORE_INTERVAL_CHARS
          || (charsSinceScore > 0 && SCORE_FLUSH_CHUNKS.has(chunk.type))
        if (scoringDue) {
          charsSinceScore = 0
          if (resolved.now() - state.lastBreakAt >= resolved.cooldownMs) {
            // The signals have separate floors on purpose. The literal one keeps its old
            // condition; the semantic one scores shorter steps that would otherwise never
            // reach a gate.
            const literal = window.length >= resolved.minWindowChars
              ? collapseScore(window, resolved.ngramSize)
              : undefined
            const sentences = window.length >= resolved.semanticMinChars
              ? splitSentences(window)
              : []
            const semantic = sentences.length >= resolved.semanticMinSentences
              ? sentenceRecurrence(sentences, resolved.semanticLag)
              : undefined
            const distinct = sentences.length >= resolved.semanticMinSentences
              ? distinctRatioOf(sentences)
              : undefined
            // Two paths, and the low one is stricter at every step. A paraphrased loop can
            // score 0.676 literally and never reach 0.85, so without it the semantic signal
            // could only corroborate a literal decision. It pays with a higher semantic bar,
            // a novelty bar and longer confirmation.
            const high = literal !== undefined && literal >= resolved.threshold
              && semantic !== undefined && semantic >= resolved.semanticThreshold
            const low = literal !== undefined
              && literal >= resolved.semanticLiteralFloor && literal < resolved.threshold
              && semantic !== undefined && semantic >= resolved.semanticStrictThreshold
              && distinct !== undefined && distinct <= resolved.semanticDistinctCeiling
            // Advance both streaks first and report every reset there: a run can end on a
            // window the other path claims.
            const reachedHigh = state.dualStreak
            const reachedLow = state.lowStreak
            state.dualStreak = high ? reachedHigh + 1 : 0
            state.lowStreak = low ? reachedLow + 1 : 0
            if (reachedHigh !== 0 && state.dualStreak === 0) noteStreakCleared(state, reachedHigh, request.sessionId)
            if (reachedLow !== 0 && state.lowStreak === 0) noteLowStreakCleared(reachedLow, request.sessionId)
            if (high && state.dualStreak >= resolved.semanticConfirmations) {
              if (state.breaksThisTurn >= resolved.maxBreaksPerTurn) {
                state.exhausted = true
              } else {
                breakOff(state, literal, semantic, 'high-literal', agent, request.sessionId)
                // Returning here ends the in-flight stream; the harness never receives a finish
                // chunk for the truncated attempt.
                return
              }
            } else if (low && state.lowStreak >= resolved.semanticStrictConfirmations) {
              if (state.breaksThisTurn >= resolved.maxBreaksPerTurn) {
                state.exhausted = true
              } else {
                breakOff(state, literal, semantic, 'low-literal', agent, request.sessionId)
                return
              }
            } else if (high) {
              notePendingConfirmation(state, literal, semantic, request.sessionId)
            } else if (low) {
              notePendingLowConfirmation(state, literal, semantic, distinct!, request.sessionId)
            } else {
              if (literal !== undefined && literal >= resolved.threshold) {
                noteLoneSignal(state, 'literal', literal, semantic, request.sessionId)
              } else if (semantic !== undefined && semantic >= resolved.semanticThreshold) {
                noteLoneSignal(state, 'semantic', literal, semantic, request.sessionId)
              }
            }
          }
        }
        yield chunk
      }
    }

    return guarded()
  }

  return () => {
    disposed = true
    releaseListener(releaseStream)
    releaseListener(releaseCreated)
    releaseListener(releaseDisposed)
    known.clear()
  }
}

const STATIC_KEY: object = {}

function releaseListener(handle: unknown): void {
  if (typeof handle === 'function') {
    handle()
    return
  }
  const disposable = handle as { dispose?: () => void } | null | undefined
  disposable?.dispose?.()
}
