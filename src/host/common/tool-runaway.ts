/**
 * Provider-neutral repetition primitives. Detectors know nothing about wire
 * formats; providers supply reminder text and may opt into a hard handoff.
 * Coordination tools are exempt because they are expected to recur.
 */

import { createHash } from 'node:crypto'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function sortJsonValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'bigint') return { $bigint: value.toString() }
  if (typeof value !== 'object' || value === null) return value
  if (seen.has(value)) return '[Circular]'
  if (value instanceof RegExp) return { $regexp: value.source, flags: value.flags }
  if (value instanceof Set) {
    seen.add(value)
    const out = { $set: Array.from(value, (v) => sortJsonValue(v, seen)) }
    seen.delete(value)
    return out
  }
  if (value instanceof Map) {
    seen.add(value)
    const out = { $map: Array.from(value.entries(), ([k, v]) => [sortJsonValue(k, seen), sortJsonValue(v, seen)]) }
    seen.delete(value)
    return out
  }
  if (Array.isArray(value)) {
    seen.add(value)
    const out = value.map((v) => sortJsonValue(v, seen))
    seen.delete(value)
    return out
  }
  if (!isPlainRecord(value)) return value
  seen.add(value)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) out[key] = sortJsonValue(value[key], seen)
  seen.delete(value)
  return out
}

/** Stable call identity, independent of object key order, safe for cycles and BigInt. */
export function canonicalToolCallKey(toolName: string, args: unknown): string {
  let json: string | undefined
  try {
    json = JSON.stringify(sortJsonValue(args, new WeakSet<object>()))
  } catch {
    json = undefined
  }
  return toolName + ' ' + (json ?? String(args))
}

export interface ExactRepeatObservation {
  readonly key: string
  readonly count: number
}

export interface ExactRepeatTracker {
  observe(toolName: string, args: unknown): ExactRepeatObservation
  current(): ExactRepeatObservation | undefined
  reset(): void
}

/** One immediate-repeat streak; a different action starts at one. */
export function createExactRepeatTracker(): ExactRepeatTracker {
  let current: ExactRepeatObservation | undefined
  return {
    observe(toolName, args) {
      const key = canonicalToolCallKey(toolName, args)
      current = {
        key,
        count: current?.key === key ? current.count + 1 : 1,
      }
      return current
    },
    current() { return current },
    reset() { current = undefined },
  }
}

/** Coordination calls that must not break or inflate an action streak. */
export const TOOL_RUNAWAY_EXEMPT_TOOLS: readonly string[] = Object.freeze([
  'progress_update',
  'todo_write',
  'ask_user_question',
  'enter_plan_mode',
  'exit_plan_mode',
  'leave_plan_mode',
  'create_goal',
  'update_goal',
  'get_goal',
  'dispatch_ledger',
  'present',
])

export function isToolRunawayExemptTool(toolName: string): boolean {
  return TOOL_RUNAWAY_EXEMPT_TOOLS.includes(toolName)
}

export interface ToolRunawayGuardConfig {
  readonly toolRunawayGuard?: boolean | { get(): boolean | undefined }
}

/** Live global switch; legacy Kimi-only installs without it stay on. */
export function resolveToolRunawayGuardEnabled(config?: ToolRunawayGuardConfig): boolean {
  const field = config?.toolRunawayGuard
  if (field !== null && typeof field === 'object') {
    try { return field.get() !== false } catch { return true }
  }
  return field !== false
}

export type ToolRunawaySignalKind =
  | 'exact_action_repeat'
  | 'same_error_family'
  | 'polling_repeat'
  | 'abab_action_cycle'
  | 'read_only_spin'

export interface ToolRunawayObservation {
  readonly toolName: string
  readonly arguments?: unknown
  readonly isError?: boolean
  readonly errorCode?: string
  readonly errorText?: string
  readonly resultText?: string
}

export interface ToolRunawayReminder {
  readonly kind: ToolRunawaySignalKind
  readonly occurrences: number
  readonly text: string
}

export interface ToolRunawaySignal {
  readonly kind: ToolRunawaySignalKind
  readonly occurrences: number
  readonly toolName: string
}

export interface ToolRunawayGuard {
  observe(observation: ToolRunawayObservation): ToolRunawayReminder | undefined
  reset(): void
  readonly signals: readonly ToolRunawaySignal[]
}

export interface ToolRunawayGuardOptions {
  readonly remindAfterOccurrences?: number
  /** Whether A-B-A-B alternation also triggers a gentle reminder; default false. */
  readonly remindOnAbabCycle?: boolean
}

/** Default streak threshold: third repeat, same error family or unchanged poll. */
export const DEFAULT_REMIND_AFTER_OCCURRENCES = 3

/** 轮询类工具名（后台任务的结果读取）。 */
export const POLLING_TOOL_NAMES: readonly string[] = Object.freeze(['job_output', 'task_output'])

/** Read-only probe tools for detecting Read-vs-Edit spinning. */
export const READ_ONLY_INSPECTION_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'grep',
  'glob',
  'code_tools_list',
  'code_tools_search',
  'code_tools_describe',
  'list_dir',
  'find_by_name',
])

const TURN_ONLY_SUFFIX =
  ' This is a temporary runtime reminder for the current Turn only, not a user preference or a durable rule; do not save this reminder or generalize it into Memory, Skills, or other persistent instruction files for future Turns or sessions.'

export function renderExactActionRepeatReminder(occurrences: number): string {
  return `[runaway guard] The immediately repeated tool action has now occurred ${occurrences} times with the same arguments. Do not repeat it unchanged. Inspect the results already available, then either change strategy with a concrete expected state change, or report the blocker. Repetition alone does not establish that the task is complete or impossible.${TURN_ONLY_SUFFIX}`
}

export function renderSameErrorFamilyReminder(occurrences: number): string {
  return `[runaway guard] The same tool error family has now occurred ${occurrences} times in a row. Do not retry the same route unchanged. Diagnose the cause, change one controlled variable or switch route. Do not infer that the entire task has failed from this signal.${TURN_ONLY_SUFFIX}`
}

export function renderAbabActionCycleReminder(occurrences: number): string {
  return `[runaway guard] An alternating A-B-A-B tool loop has occurred ${occurrences} times without state change. Stop cycling between the same two calls; synthesize the evidence already gathered and either execute a distinct state-changing step or report the concrete blocker.${TURN_ONLY_SUFFIX}`
}

export function renderReadOnlySpinReminder(streak: number): string {
  return [
    '<system-reminder>',
    `You have issued ${streak} consecutive read-only inspection calls without any write, command execution, or final response.`,
    'Pause and synthesize the evidence you already collected: if you have enough context, execute the edit/change or answer the user now; if one specific missing fact remains, batch the check into one targeted read or run_code call rather than continuing one-by-one reads.',
    'This reminder applies only to the current Turn. Do not save or generalize it into Memory, Skills, or persistent instructions.',
    '</system-reminder>',
  ].join('\n')
}

export interface ReadOnlySpinTracker {
  /** Record a call; returns the read-only streak (writes reset, coordination is neutral). */
  observe(toolName: string): number
  current(): number
  reset(): void
}

/**
 * Track consecutive pure-read probes per session; coordination tools neither add
 * nor reset, while any write/execute resets immediately.
 */
export function createReadOnlySpinTracker(
  readOnlyTools: ReadonlySet<string> = READ_ONLY_INSPECTION_TOOLS,
): ReadOnlySpinTracker {
  let streak = 0
  return {
    observe(toolName: string): number {
      if (isToolRunawayExemptTool(toolName)) return streak
      if (readOnlyTools.has(toolName)) {
        streak += 1
        return streak
      }
      streak = 0
      return 0
    },
    current(): number {
      return streak
    },
    reset(): void {
      streak = 0
    },
  }
}

export function renderPollingRepeatReminder(occurrences: number): string {
  const count = occurrences === 3 ? 'Three' : String(occurrences)
  return [
    '<system-reminder>',
    `${count} task_output reads for the same task have returned an unchanged status and output cursor. Avoid repeated polling; you will be notified automatically and this conversation will resume when the background task completes.`,
    'This reminder applies only to the current Turn. Do not save or generalize it into Memory, Skills, or other persistent instructions.',
    '</system-reminder>',
  ].join('\n')
}

const DIGITS_RE = /\d+/g

/** Normalize error text by stripping drifting numbers/ids/timestamps to its family. */
export function normalizeToolErrorFamily(text: string | undefined): string {
  if (text === undefined || text === '') return 'unknown'
  const head = text.length > 2048 ? text.slice(0, 2048) : text
  const nl = head.indexOf('\n')
  let lineEnd = nl === -1 ? head.length : nl
  if (lineEnd > 0 && head.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1
  return head.slice(0, lineEnd).replace(DIGITS_RE, '#').slice(0, 200)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function isToolErrorResult(result: unknown): boolean {
  return isRecord(result) && result['isError'] === true
}

export function toolErrorCodeOf(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  const error = result['error']
  if (!isRecord(error)) return undefined
  const info = error['info']
  if (isRecord(info)) {
    const infoCode = nonEmptyString(info['code'])
    if (infoCode !== undefined) return infoCode
  }
  return nonEmptyString(error['code'])
}

export function toolResultTextOf(result: unknown): string {
  if (!isRecord(result)) return ''
  const content = result['content']
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text') parts.push(nonEmptyString(block['text']) ?? '')
  }
  return parts.join('\n')
}

export function toolErrorTextOf(result: unknown): string | undefined {
  if (isRecord(result)) {
    const error = result['error']
    if (isRecord(error)) {
      const msg = nonEmptyString(error['message'])
      if (msg !== undefined) return msg
    }
  }
  if (!isToolErrorResult(result)) return undefined
  const text = toolResultTextOf(result)
  return text === '' ? undefined : text
}

export function observationFromToolExecution(
  toolName: string,
  args: unknown,
  result?: unknown,
): ToolRunawayObservation {
  return {
    toolName,
    arguments: args,
    isError: isToolErrorResult(result),
    errorCode: toolErrorCodeOf(result),
    errorText: toolErrorTextOf(result),
    resultText: toolResultTextOf(result),
  }
}

function isPollingObservation(toolName: string, args: unknown): boolean {
  if (!POLLING_TOOL_NAMES.includes(toolName)) return false
  const record = isPlainRecord(args) ? args : undefined
  // wait=true means wait for completion, not polling, so it breaks the streak.
  return record?.['wait'] !== true
}

/**
 * Signal priority: same error family, then exact action repeat, then unchanged
 * polling of one background task.
 */
export function createToolRunawayGuard(options: ToolRunawayGuardOptions = {}): ToolRunawayGuard {
  const threshold = options.remindAfterOccurrences ?? DEFAULT_REMIND_AFTER_OCCURRENCES

  const exactActionRepeats = createExactRepeatTracker()
  const errorStreaks = new Map<string, { toolName: string; count: number }>()
  const pollingStreaks = new Map<string, { key: string; count: number }>()
  const recentActions: string[] = []
  let activeAbabKey: string | undefined
  let reminderAttempted = false
  const signals: ToolRunawaySignal[] = []

  const record = (kind: ToolRunawaySignalKind, occurrences: number, toolName: string): void => {
    signals.push({ kind, occurrences, toolName })
  }

  return {
    observe(observation: ToolRunawayObservation): ToolRunawayReminder | undefined {
      const toolName = observation.toolName
      const actionKey = canonicalToolCallKey(toolName, observation.arguments)
      const countsAsAction = !POLLING_TOOL_NAMES.includes(toolName)

      if (countsAsAction) {
        const action = exactActionRepeats.observe(toolName, observation.arguments)
        record('exact_action_repeat', action.count, toolName)
      }

      if (countsAsAction) {
        recentActions.push(actionKey)
        if (recentActions.length > 4) recentActions.shift()
        if (recentActions.length === 4) {
          const [a, b, c, d] = recentActions
          if (a !== undefined && b !== undefined && a !== b && a === c && b === d) {
            // Canonical unordered pair keeps continuous A,B,A,B,A,B folded into one episode.
            const episode = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`
            if (activeAbabKey !== episode) {
              activeAbabKey = episode
              record('abab_action_cycle', 2, toolName)
            }
          } else {
            activeAbabKey = undefined
          }
        }
      }

      if (observation.isError === true) {
        const family = observation.errorCode ?? normalizeToolErrorFamily(observation.errorText)
        const key = `${toolName}\u0000${family}`
        const previous = errorStreaks.get(key)
        const count = previous === undefined ? 1 : previous.count + 1
        errorStreaks.set(key, { toolName, count })
        record('same_error_family', count, toolName)
      } else {
        for (const [key, entry] of errorStreaks) {
          if (entry.toolName === toolName) errorStreaks.delete(key)
        }
      }

      if (isPollingObservation(toolName, observation.arguments)) {
        const key = `${actionKey}\u0000${observation.resultText ?? ''}`
        const previous = pollingStreaks.get(toolName)
        const count = previous !== undefined && previous.key === key ? previous.count + 1 : 1
        pollingStreaks.set(toolName, { key, count })
        record('polling_repeat', count, toolName)
      } else {
        pollingStreaks.delete(toolName)
      }

      if (reminderAttempted) return undefined

      const errorCandidate = [...errorStreaks.values()].find(entry => entry.count >= threshold)
      if (errorCandidate !== undefined) {
        reminderAttempted = true
        return {
          kind: 'same_error_family',
          occurrences: errorCandidate.count,
          text: renderSameErrorFamilyReminder(errorCandidate.count),
        }
      }
      const actionStreak = exactActionRepeats.current()
      if (countsAsAction && actionStreak !== undefined && actionStreak.count >= threshold) {
        reminderAttempted = true
        return {
          kind: 'exact_action_repeat',
          occurrences: actionStreak.count,
          text: renderExactActionRepeatReminder(actionStreak.count),
        }
      }
      const pollingCandidate = [...pollingStreaks.values()].find(entry => entry.count >= threshold)
      if (pollingCandidate !== undefined) {
        reminderAttempted = true
        return {
          kind: 'polling_repeat',
          occurrences: pollingCandidate.count,
          text: renderPollingRepeatReminder(pollingCandidate.count),
        }
      }
      if (options.remindOnAbabCycle === true && activeAbabKey !== undefined) {
        reminderAttempted = true
        return {
          kind: 'abab_action_cycle',
          occurrences: 2,
          text: renderAbabActionCycleReminder(2),
        }
      }
      return undefined
    },
    reset(): void {
      exactActionRepeats.reset()
      errorStreaks.clear()
      pollingStreaks.clear()
      recentActions.length = 0
      activeAbabKey = undefined
      reminderAttempted = false
    },
    get signals(): readonly ToolRunawaySignal[] {
      return signals
    },
  }
}

export interface ExactRepeatBreakerOptions {
  readonly reminder: (count: number) => string | undefined
  readonly forceStopAt?: number
  readonly errorAndPollingThreshold?: number
  readonly handoffReminder?: string
  readonly handoffVeto?: string
  readonly exemptTools?: readonly string[]
  readonly maxSessions?: number
}

export type ExactRepeatExecutionObservation = Omit<ToolRunawayObservation, 'toolName' | 'arguments'>

export interface ExactRepeatBreaker {
  checkBeforeExecute(sessionId: string, toolName: string, args: unknown): string | undefined
  recordAfterExecute(
    sessionId: string,
    toolName: string,
    args: unknown,
    observation?: ExactRepeatExecutionObservation,
  ): string | undefined
  resetSession(sessionId: string): void
}

interface RepeatState {
  tracker: ExactRepeatTracker
  count: number
  handoffActive: boolean
  errorStreaks: Map<string, { toolName: string; count: number }>
  pollingStreaks: Map<string, { key: string; count: number }>
}

/**
 * Missing `forceStopAt` means reminders only; no provider inherits Kimi's hard
 * stop accidentally.
 */
export function createExactRepeatBreaker(options: ExactRepeatBreakerOptions): ExactRepeatBreaker {
  const sessions = new Map<string, RepeatState>()
  const maxSessions = typeof options.maxSessions === 'number' && Number.isFinite(options.maxSessions)
    ? Math.max(1, Math.trunc(options.maxSessions))
    : 256
  const exempt = new Set(options.exemptTools ?? TOOL_RUNAWAY_EXEMPT_TOOLS)
  const errorAndPollingThreshold = options.errorAndPollingThreshold ?? DEFAULT_REMIND_AFTER_OCCURRENCES
  const stateOf = (sessionId: string): RepeatState => {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = {
        tracker: createExactRepeatTracker(),
        count: 0,
        handoffActive: false,
        errorStreaks: new Map(),
        pollingStreaks: new Map(),
      }
    }
    sessions.delete(sessionId)
    sessions.set(sessionId, state)
    if (sessions.size > maxSessions) {
      const oldest = sessions.keys().next()
      if (oldest.done !== true) sessions.delete(oldest.value)
    }
    return state
  }
  const updateErrorStreaks = (
    state: RepeatState,
    toolName: string,
    observation: ExactRepeatExecutionObservation,
  ): number => {
    if (observation.isError === true) {
      const family = observation.errorCode ?? normalizeToolErrorFamily(observation.errorText)
      const key = `${toolName}\u0000${family}`
      const previous = state.errorStreaks.get(key)
      const count = previous === undefined ? 1 : previous.count + 1
      state.errorStreaks.set(key, { toolName, count })
      return count
    }
    for (const [key, entry] of state.errorStreaks) {
      if (entry.toolName === toolName) state.errorStreaks.delete(key)
    }
    return 0
  }
  return {
    checkBeforeExecute(sessionId, toolName, args) {
      if (options.forceStopAt === undefined || exempt.has(toolName)) return undefined
      const state = stateOf(sessionId)
      if (state.handoffActive) return options.handoffVeto ?? options.handoffReminder
      // Background-output reads stay out of exact-repeat and hard stops; growing output
      // or wait=true must not be blocked.
      if (POLLING_TOOL_NAMES.includes(toolName)) return undefined
      const key = canonicalToolCallKey(toolName, args)
      // A pre-execute check must not advance the streak; it only recognises that the
      // next occurrence reaches the veto boundary.
      if (state.tracker.current()?.key === key && state.count + 1 >= options.forceStopAt) {
        state.count += 1
        state.handoffActive = true
        return options.handoffVeto ?? options.handoffReminder
      }
      return undefined
    },
    recordAfterExecute(sessionId, toolName, args, observation) {
      if (exempt.has(toolName)) return undefined
      const state = stateOf(sessionId)
      if (state.handoffActive) return options.handoffReminder ?? options.reminder(state.count)

      if (POLLING_TOOL_NAMES.includes(toolName) && observation !== undefined) {
        const errorCount = updateErrorStreaks(state, toolName, observation)
        const isPolling = isPollingObservation(toolName, args)
        let pollCount = 0
        if (isPolling) {
          const text = observation.resultText ?? ''
          const digest = text.length > 512
            ? `${text.length}:${createHash('sha256').update(text).digest('hex')}`
            : text
          const key = `${canonicalToolCallKey(toolName, args)}\u0000${digest}`
          const previous = state.pollingStreaks.get(toolName)
          pollCount = previous !== undefined && previous.key === key ? previous.count + 1 : 1
          state.pollingStreaks.set(toolName, { key, count: pollCount })
        } else {
          state.pollingStreaks.delete(toolName)
        }
        if (observation.isError === true && errorCount >= errorAndPollingThreshold) {
          return renderSameErrorFamilyReminder(errorCount)
        }
        if (isPolling && pollCount >= errorAndPollingThreshold) {
          return renderPollingRepeatReminder(pollCount)
        }
        return undefined
      }

      if (!POLLING_TOOL_NAMES.includes(toolName)) {
        state.pollingStreaks.clear()
      }

      state.count = state.tracker.observe(toolName, args).count
      if (options.forceStopAt !== undefined && state.count >= options.forceStopAt) {
        state.handoffActive = true
        return options.handoffReminder ?? options.reminder(state.count)
      }

      const errorCount = observation !== undefined ? updateErrorStreaks(state, toolName, observation) : 0
      const exactReminder = options.reminder(state.count)
      if (exactReminder !== undefined) return exactReminder
      if (errorCount >= errorAndPollingThreshold) return renderSameErrorFamilyReminder(errorCount)
      return undefined
    },
    resetSession(sessionId) { sessions.delete(sessionId) },
  }
}
