// 账本是持久日志的纯折叠：不淘汰幂等事实，容量由守卫在派发前拒绝，不靠丢历史腾空间。

import { isRecord } from '../../common/json-utils.ts'
import { z } from 'zod'
import { SUBAGENT_ROLE_IDS, type SubagentRole } from '../../../shared/contracts.ts'
import {
  mandateNamespaceKey,
  mandateNamespaceKeyOf,
  parseMandateHeader,
  type MandateHeader,
} from './header.ts'
import { sha256Hex } from './policy.ts'
import {
  catalogChildrenOfSession,
  heldMandatesOfSession,
  mandateFromContent,
  parentSessionIdOfSession,
  sessionIdOf,
  textBlocksOf,
  type SessionLike,
} from './binding.ts'

export const DISPATCH_LEDGER_STATE_VERSION = 2

export const MAX_RUNS_PER_SESSION = 256

export const MAX_BRIEFS_PER_SESSION = 64

export const MAX_ATTEMPTS_SHOWN = 8

export const MAX_RELEASED_HISTORY = 4

export const MAX_PENDING_ATTEMPTS = 512

export const DEFAULT_DISPATCH_TOOLS: readonly string[] = ['subagent', 'subagent_fork']

export const DISPATCH_GUARD_DENIAL_PREFIX = 'DISPATCH_LEDGER_V2'

export const SUBAGENT_SELECTION_DENIAL_PREFIX = 'subagent model selection:'

export const SUBAGENT_SELECTION_DENIAL_CODE = 'SUBAGENT_MODEL_SELECTION'

export const TOOL_ARGUMENT_VALIDATION_DENIAL_CODE = 'TOOL_ARGUMENT_VALIDATION'

export type AttemptOutcome = 'succeeded' | 'tool_error' | 'guard_denied' | 'unknown'

export type RunState = 'booked' | 'completed' | 'blocked' | 'released' | 'denied'

export type RunRelease = 'hand_back' | 'failed' | 'dropped' | 'dispatch_failed'

export interface LedgerAttempt {
  readonly callId: string
  readonly ns: string
  readonly seq: number
  readonly at: number
  readonly tool: string
  readonly outcome: AttemptOutcome
  readonly denialCode?: string
}

export interface AttemptTotals {
  total: number
  succeeded: number
  unknown: number
  toolError: number
  guardDenied: number
}

export interface LedgerRun {
  readonly ns: string
  readonly brief_id: string
  readonly run_id: string
  readonly idem: string
  readonly mandate_version: number
  readonly prompt_ref: string
  readonly policy: { readonly id: string; readonly version: string; readonly sha256: string }
  readonly role?: SubagentRole
  readonly review_chain?: string
  readonly review_target?: string
  readonly review_axis?: 'standards' | 'spec'
  readonly task: readonly string[]
  readonly boundary: readonly string[]
  readonly followup: readonly string[]
  readonly body_sha256: string
  readonly tool: string
  readonly seq: number
  readonly at: number
  readonly state: RunState
  readonly release?: RunRelease
  readonly attempts: readonly LedgerAttempt[]
  readonly attemptTotals: AttemptTotals
  readonly createdByCallId: string
  readonly report?: { readonly status: string; readonly seq: number; readonly at: number }
  readonly parent_run?: string
  readonly releasedHistory: readonly {
    readonly state: RunState
    readonly release?: RunRelease
    readonly seq: number
    readonly at: number
  }[]
}

export interface BriefState {
  readonly brief_id: string
  readonly state: 'occupied' | 'closed' | 'free'
  readonly latestRun?: string
  readonly latestSeq: number
}

export interface ChildBinding {
  readonly ns: string
  readonly brief_id: string
  readonly run_id: string
  readonly idem: string
  readonly mandate_version: number
  readonly prompt_ref: string
  readonly at: number
}

export interface DispatchLedgerCounters {
  unmandated: number
  malformed: number
  duplicates: number
  briefBusy: number
  policyStale: number
  orphanReports: number
  notHeld: number
}

export interface DispatchLedgerCapacity {
  readonly runs: number
  readonly briefs: number
  readonly runsFull: boolean
  readonly briefsFull: boolean
  readonly full: boolean
  readonly brief?: {
    readonly brief_id: string
    readonly runs: number
    readonly state: BriefState['state']
  }
}

export interface DispatchLedgerState {
  readonly ledger: number
  readonly runs: Readonly<Record<string, LedgerRun>>
  readonly briefs: Readonly<Record<string, BriefState>>
  readonly children: Readonly<Record<string, ChildBinding>>
  readonly pending: Readonly<Record<string, string>>
  readonly counters: DispatchLedgerCounters
}

export interface DispatchLedgerEventLike {
  readonly type?: unknown
  readonly seq?: unknown
  readonly time?: unknown
  readonly data?: unknown
}

export interface DispatchLedgerFoldOptions {
  readonly dispatchTools?: readonly string[]
}

const ATTEMPT_SCHEMA = z.strictObject({
  callId: z.string(),
  ns: z.string(),
  seq: z.number(),
  at: z.number(),
  tool: z.string(),
  outcome: z.enum(['succeeded', 'tool_error', 'guard_denied', 'unknown']),
  denialCode: z.string().optional(),
})

const TOTALS_SCHEMA = z.strictObject({
  total: z.number(),
  succeeded: z.number(),
  unknown: z.number(),
  toolError: z.number(),
  guardDenied: z.number(),
})

const POLICY_REF_SCHEMA = z.strictObject({
  id: z.string(),
  version: z.string(),
  sha256: z.string(),
})

const RUN_SCHEMA = z.strictObject({
  ns: z.string(),
  brief_id: z.string(),
  run_id: z.string(),
  idem: z.string(),
  mandate_version: z.number(),
  prompt_ref: z.string(),
  policy: POLICY_REF_SCHEMA,
  role: z.enum(SUBAGENT_ROLE_IDS).optional(),
  review_chain: z.string().optional(),
  review_target: z.string().optional(),
  review_axis: z.enum(['standards', 'spec']).optional(),
  task: z.array(z.string()),
  boundary: z.array(z.string()),
  followup: z.array(z.string()),
  body_sha256: z.string().optional(),
  tool: z.string(),
  seq: z.number(),
  at: z.number(),
  state: z.enum(['booked', 'completed', 'blocked', 'released', 'denied']),
  release: z.enum(['hand_back', 'failed', 'dropped', 'dispatch_failed']).optional(),
  attempts: z.array(ATTEMPT_SCHEMA),
  attemptTotals: TOTALS_SCHEMA,
  createdByCallId: z.string(),
  report: z.strictObject({ status: z.string(), seq: z.number(), at: z.number() }).optional(),
  parent_run: z.string().optional(),
  releasedHistory: z.array(z.strictObject({
    state: z.enum(['booked', 'completed', 'blocked', 'released', 'denied']),
    release: z.enum(['hand_back', 'failed', 'dropped', 'dispatch_failed']).optional(),
    seq: z.number(),
    at: z.number(),
  })),
})

const BRIEF_SCHEMA = z.strictObject({
  brief_id: z.string(),
  state: z.enum(['occupied', 'closed', 'free']),
  latestRun: z.string().optional(),
  latestSeq: z.number(),
})

const CHILD_SCHEMA = z.strictObject({
  ns: z.string(),
  brief_id: z.string(),
  run_id: z.string(),
  idem: z.string(),
  mandate_version: z.number(),
  prompt_ref: z.string(),
  at: z.number(),
})

const COUNTERS_SCHEMA = z.strictObject({
  unmandated: z.number(),
  malformed: z.number(),
  duplicates: z.number(),
  briefBusy: z.number(),
  policyStale: z.number(),
  orphanReports: z.number(),
  notHeld: z.number(),
})

export const dispatchLedgerStateSchema = z.strictObject({
  ledger: z.literal(DISPATCH_LEDGER_STATE_VERSION),
  runs: z.record(z.string(), RUN_SCHEMA),
  briefs: z.record(z.string(), BRIEF_SCHEMA),
  children: z.record(z.string(), CHILD_SCHEMA),
  pending: z.record(z.string(), z.string()),
  counters: COUNTERS_SCHEMA,
})

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function lookupRun(
  runs: Readonly<Record<string, LedgerRun>>,
  ns: string,
): LedgerRun | undefined {
  return Object.hasOwn(runs, ns) ? runs[ns] : undefined
}

function lookupPending(
  pending: Readonly<Record<string, string>>,
  callId: string,
): string | undefined {
  return Object.hasOwn(pending, callId) ? pending[callId] : undefined
}

function lookupBrief(
  briefs: Readonly<Record<string, BriefState>>,
  brief_id: string,
): BriefState | undefined {
  return Object.hasOwn(briefs, brief_id) ? briefs[brief_id] : undefined
}

function seqOf(event: DispatchLedgerEventLike): number {
  return typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : 0
}

function atOf(event: DispatchLedgerEventLike): number {
  return typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : 0
}

export function initialDispatchLedgerState(): DispatchLedgerState {
  return {
    ledger: DISPATCH_LEDGER_STATE_VERSION,
    runs: {},
    briefs: {},
    children: {},
    pending: {},
    counters: {
      unmandated: 0,
      malformed: 0,
      duplicates: 0,
      briefBusy: 0,
      policyStale: 0,
      orphanReports: 0,
      notHeld: 0,
    },
  }
}

function withCounter(state: DispatchLedgerState, key: keyof DispatchLedgerCounters): DispatchLedgerState {
  return { ...state, counters: { ...state.counters, [key]: state.counters[key] + 1 } }
}

export function trimAttempts(attempts: readonly LedgerAttempt[]): LedgerAttempt[] {
  if (attempts.length <= MAX_ATTEMPTS_SHOWN) return [...attempts]
  const first = attempts[0]
  const recent = attempts.slice(attempts.length - (MAX_ATTEMPTS_SHOWN - 1))
  return [first, ...recent]
}

export function trimReleasedHistory(
  history: readonly { state: RunState; release?: RunRelease; seq: number; at: number }[],
): { state: RunState; release?: RunRelease; seq: number; at: number }[] {
  if (history.length <= MAX_RELEASED_HISTORY) return [...history]
  return history.slice(history.length - MAX_RELEASED_HISTORY)
}

export function classifyToolOutcome(
  isError: boolean,
  content: unknown,
): { outcome: AttemptOutcome; denialCode?: string } {
  if (isError !== true) return { outcome: 'succeeded' }
  const denialCode = detectGuardDenialCode(content)
  if (denialCode !== undefined) return { outcome: 'guard_denied', denialCode }
  return { outcome: 'tool_error' }
}

const GUARD_DENIAL_RE = new RegExp('^(?:Error:\\s*)?' + DISPATCH_GUARD_DENIAL_PREFIX + ':([A-Z_]+)')
const SUBAGENT_SELECTION_DENIAL_RE = new RegExp('^(?:Error:\\s*)?' + SUBAGENT_SELECTION_DENIAL_PREFIX)
const TOOL_ARGUMENT_VALIDATION_RE = /^(?:Error:\s*)?invalid arguments:/

export function detectGuardDenialCode(content: unknown): string | undefined {
  const texts = textBlocksOf(content)
  if (texts.length === 0) return undefined
  const joined = texts.join('\n').trim()
  const match = GUARD_DENIAL_RE.exec(joined)
  if (match?.[1] !== undefined) return match[1]
  // Host argument validation rejects a call before its handler runs: no child was started.
  // Count it as a pre-dispatch denial so the corrected retry can reuse the same mandate ids.
  if (TOOL_ARGUMENT_VALIDATION_RE.test(joined)) return TOOL_ARGUMENT_VALIDATION_DENIAL_CODE
  // Recognize model-selection guard denials so corrected retries are not rejected as MANDATE_DUPLICATE.
  return SUBAGENT_SELECTION_DENIAL_RE.test(joined) ? SUBAGENT_SELECTION_DENIAL_CODE : undefined
}

// 报告是终态；已落地的 released/completed/blocked 不被后续 attempt 改写，denied 则允许按新尝试重算。
export function aggregateRunState(run: LedgerRun, totals: AttemptTotals): RunState {
  if (run.report !== undefined) return run.state
  if (run.state !== 'booked' && run.state !== 'denied') return run.state
  if (totals.succeeded > 0) return 'booked'
  if (totals.unknown > 0) return 'booked'
  if (totals.toolError > 0) return 'released'
  if (totals.total > 0 && totals.guardDenied === totals.total) return 'denied'
  return 'booked'
}

function applyAttemptToRun(run: LedgerRun, attempt: LedgerAttempt): LedgerRun {
  const attempts = trimAttempts([...run.attempts, attempt])
  const totals: AttemptTotals = {
    total: run.attemptTotals.total + 1,
    succeeded: run.attemptTotals.succeeded + (attempt.outcome === 'succeeded' ? 1 : 0),
    unknown: run.attemptTotals.unknown + (attempt.outcome === 'unknown' ? 1 : 0),
    toolError: run.attemptTotals.toolError + (attempt.outcome === 'tool_error' ? 1 : 0),
    guardDenied: run.attemptTotals.guardDenied + (attempt.outcome === 'guard_denied' ? 1 : 0),
  }
  const next: LedgerRun = { ...run, attempts, attemptTotals: totals }
  return settleRunState(next)
}

function settleRunState(run: LedgerRun): LedgerRun {
  const state = aggregateRunState(run, run.attemptTotals)
  if (state === run.state) return run
  if (state === 'released') {
    const { release: _previous, ...rest } = run
    return { ...rest, state, release: 'dispatch_failed' }
  }
  return { ...run, state }
}

function createRun(
  header: MandateHeader,
  attempt: LedgerAttempt,
  tool: string,
  seq: number,
  at: number,
  body: string,
): LedgerRun {
  const run: LedgerRun = {
    ns: attempt.ns,
    brief_id: header.brief_id,
    run_id: header.run_id,
    idem: header.idem,
    mandate_version: header.mandate_version,
    prompt_ref: header.prompt_ref,
    policy: { id: header.policy.id, version: header.policy.version, sha256: header.policy.sha256 },
    ...(header.role === undefined ? {} : { role: header.role }),
    ...(header.review_chain === undefined ? {} : { review_chain: header.review_chain }),
    ...(header.review_target === undefined ? {} : { review_target: header.review_target }),
    ...(header.review_axis === undefined ? {} : { review_axis: header.review_axis }),
    task: [...(header.task ?? [])],
    boundary: [...(header.boundary ?? [])],
    followup: [...(header.followup ?? [])],
    body_sha256: sha256Hex(body),
    tool,
    seq,
    at,
    state: 'booked',
    attempts: [attempt],
    attemptTotals: {
      total: 1,
      succeeded: attempt.outcome === 'succeeded' ? 1 : 0,
      unknown: attempt.outcome === 'unknown' ? 1 : 0,
      toolError: attempt.outcome === 'tool_error' ? 1 : 0,
      guardDenied: attempt.outcome === 'guard_denied' ? 1 : 0,
    },
    createdByCallId: attempt.callId,
    releasedHistory: [],
    ...(header.parent_mandate === undefined || header.parent_mandate === null
      ? {}
      : {
        parent_run: mandateNamespaceKeyOf(
          header.parent_mandate.brief_id,
          header.parent_mandate.run_id,
          header.parent_mandate.idem,
        ),
      }),
  }
  return settleRunState(run)
}

function recordAttempt(
  state: DispatchLedgerState,
  header: MandateHeader,
  callId: string,
  tool: string,
  outcome: AttemptOutcome,
  denialCode: string | undefined,
  seq: number,
  at: number,
  body: string,
): DispatchLedgerState {
  const ns = mandateNamespaceKey(header)
  const attempt: LedgerAttempt = {
    callId,
    ns,
    seq,
    at,
    tool,
    outcome,
    ...(denialCode === undefined ? {} : { denialCode }),
  }
  const existing = lookupRun(state.runs, ns)
  const pending = outcome === 'unknown'
    ? { ...state.pending, [callId]: ns }
    : state.pending
  const boundedPending = boundPending(pending)
  if (existing === undefined) {
    const run = createRun(header, attempt, tool, seq, at, body)
    const runs = { ...state.runs, [ns]: run }
    const counters = {
      ...state.counters,
      ...(briefIsBusy(state, header.brief_id) ? { briefBusy: state.counters.briefBusy + 1 } : {}),
    }
    return refreshLedger({ ...state, runs, pending: boundedPending, counters })
  }
  // 复用一个 denied 运行：它此前的身体一次都没落地，所以账本以**这次**尝试为准——
  // 正文哈希、工具名与 header 版本/prompt_ref 都换成新的，attempts 历史仍然保留。
  const base = existing.state === 'denied'
    ? {
      ...existing,
      mandate_version: header.mandate_version,
      prompt_ref: header.prompt_ref,
      role: header.role,
      review_chain: header.review_chain,
      review_target: header.review_target,
      review_axis: header.review_axis,
      body_sha256: sha256Hex(body),
      tool,
    }
    : existing
  const run = applyAttemptToRun(base, attempt)
  const runs = { ...state.runs, [ns]: run }
  // 在 denied 运行上重试是「修正后重派」，不是重复：它不计数。
  const counters = existing.state === 'denied'
    ? state.counters
    : { ...state.counters, duplicates: state.counters.duplicates + 1 }
  return refreshLedger({ ...state, runs, pending: boundedPending, counters })
}

function boundPending(pending: Record<string, string>): Record<string, string> {
  const keys = Object.keys(pending)
  if (keys.length <= MAX_PENDING_ATTEMPTS) return pending
  const bounded = { ...pending }
  for (const key of keys.slice(0, keys.length - MAX_PENDING_ATTEMPTS)) delete bounded[key]
  return bounded
}

function settleAttempt(
  state: DispatchLedgerState,
  callId: string,
  outcome: AttemptOutcome,
  denialCode: string | undefined,
): DispatchLedgerState {
  // Settling into 'unknown' is a no-op; decrementing unknown without incrementing a terminal bucket breaks total conservation.
  if (outcome === 'unknown') return state
  const ns = lookupPending(state.pending, callId)
  if (ns === undefined) return state
  const pending = { ...state.pending }
  delete pending[callId]
  const run = lookupRun(state.runs, ns)
  if (run === undefined) return { ...state, pending }
  const index = run.attempts.findIndex(attempt => attempt.callId === callId && attempt.outcome === 'unknown')
  const attempts = index >= 0
    ? run.attempts.map((attempt, position) => position === index
      ? { ...attempt, outcome, ...(denialCode === undefined ? {} : { denialCode }) }
      : attempt)
    : run.attempts
  const totals: AttemptTotals = {
    total: run.attemptTotals.total,
    succeeded: run.attemptTotals.succeeded + (outcome === 'succeeded' ? 1 : 0),
    unknown: Math.max(0, run.attemptTotals.unknown - 1),
    toolError: run.attemptTotals.toolError + (outcome === 'tool_error' ? 1 : 0),
    guardDenied: run.attemptTotals.guardDenied + (outcome === 'guard_denied' ? 1 : 0),
  }
  const updated = settleRunState({ ...run, attempts, attemptTotals: totals })
  const runs = { ...state.runs, [ns]: updated }
  return refreshLedger({ ...state, runs, pending })
}

export function rebuildBriefs(runs: Readonly<Record<string, LedgerRun>>): Record<string, BriefState> {
  const briefs: Record<string, BriefState> = {}
  for (const run of Object.values(runs)) {
    const existing = Object.prototype.hasOwnProperty.call(briefs, run.brief_id) ? briefs[run.brief_id] : undefined
    if (existing === undefined) {
      briefs[run.brief_id] = { brief_id: run.brief_id, state: 'free', latestRun: run.ns, latestSeq: run.seq }
      continue
    }
    if (run.seq > existing.latestSeq) {
      briefs[run.brief_id] = { ...existing, latestRun: run.ns, latestSeq: run.seq }
    }
  }
  for (const run of Object.values(runs)) {
    const brief = Object.prototype.hasOwnProperty.call(briefs, run.brief_id) ? briefs[run.brief_id] : undefined
    if (brief === undefined) continue
    if (run.state === 'booked' || run.state === 'blocked') {
      briefs[run.brief_id] = { ...brief, state: 'occupied' }
      continue
    }
    if (run.state === 'completed' && brief.state !== 'occupied') {
      briefs[run.brief_id] = { ...brief, state: 'closed' }
    }
  }
  return briefs
}

function refreshLedger(state: DispatchLedgerState): DispatchLedgerState {
  const runs = state.runs
  const briefs = rebuildBriefs(runs)
  const children: Record<string, ChildBinding> = {}
  for (const [childId, binding] of Object.entries(state.children)) {
    if (lookupRun(runs, binding.ns) === undefined) continue
    children[childId] = binding
  }
  const pending: Record<string, string> = {}
  for (const [callId, ns] of Object.entries(state.pending)) {
    if (lookupRun(runs, ns) === undefined) continue
    pending[callId] = ns
  }
  return { ...state, runs, briefs, children, pending }
}

export function dispatchLedgerCapacity(
  state: DispatchLedgerState,
  briefId?: string,
): DispatchLedgerCapacity {
  const runs = Object.keys(state.runs).length
  const briefs = Object.keys(state.briefs).length
  const brief = briefId === undefined ? undefined : lookupBrief(state.briefs, briefId)
  const briefRuns = briefId === undefined
    ? 0
    : Object.values(state.runs).filter(run => run.brief_id === briefId).length
  const runsFull = runs >= MAX_RUNS_PER_SESSION
  const briefsFull = briefs >= MAX_BRIEFS_PER_SESSION
  return {
    runs,
    briefs,
    runsFull,
    briefsFull,
    // 新的一次派发会被拒：运行总数已满，或者（新建工作项时）工作项数已满。
    full: runsFull || (briefsFull && brief === undefined),
    ...(brief === undefined
      ? {}
      : { brief: { brief_id: brief.brief_id, runs: briefRuns, state: brief.state } }),
  }
}

export function briefIsBusy(
  state: DispatchLedgerState,
  brief_id: string,
  excludeNs?: string,
): boolean {
  return Object.values(state.runs).some(run => run.brief_id === brief_id
    && run.ns !== excludeNs
    && (run.state === 'booked' || run.state === 'blocked'))
}

export function latestRunNsOfBrief(state: DispatchLedgerState, brief_id: string): string | undefined {
  const brief = lookupBrief(state.briefs, brief_id)
  return brief?.latestRun
}

export function briefStateOf(
  state: DispatchLedgerState,
  brief_id: string,
): BriefState['state'] | undefined {
  return lookupBrief(state.briefs, brief_id)?.state
}

export function isNamespaceClaimedByAnother(
  state: DispatchLedgerState,
  ns: string,
  callId: string,
): boolean {
  const run = lookupRun(state.runs, ns)
  if (run === undefined) return false
  return run.createdByCallId !== callId
}

export function runOf(state: DispatchLedgerState, ns: string): LedgerRun | undefined {
  return lookupRun(state.runs, ns)
}

function foldNativeCall(
  state: DispatchLedgerState,
  event: DispatchLedgerEventLike,
  dispatchTools: readonly string[],
): DispatchLedgerState {
  const data = event.data
  if (!isRecord(data)) return state
  const name = asString(data['name'])
  if (name === undefined || !dispatchTools.includes(name)) return state
  const raw = data['arguments']
  if (typeof raw !== 'string') return state
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return state
  }
  if (!isRecord(parsed)) return state
  const prompt = asString(parsed['prompt'])
  if (prompt === undefined) return withCounter(state, 'unmandated')
  const callId = asString(data['callId'])
  if (callId === undefined) return state
  return foldDispatchAttempt(state, prompt, callId, name, 'unknown', undefined, seqOf(event), atOf(event))
}

function foldPtcStart(
  state: DispatchLedgerState,
  event: DispatchLedgerEventLike,
  dispatchTools: readonly string[],
): DispatchLedgerState {
  const data = event.data
  if (!isRecord(data)) return state
  const name = asString(data['name'])
  if (name === undefined || !dispatchTools.includes(name)) return state
  const argumentsValue = data['arguments']
  if (!isRecord(argumentsValue)) return state
  const prompt = asString(argumentsValue['prompt'])
  if (prompt === undefined) return withCounter(state, 'unmandated')
  const callId = asString(data['subCallId'])
  if (callId === undefined) return state
  return foldDispatchAttempt(state, prompt, callId, name, 'unknown', undefined, seqOf(event), atOf(event))
}

function foldPtcSettle(
  state: DispatchLedgerState,
  event: DispatchLedgerEventLike,
  dispatchTools: readonly string[],
): DispatchLedgerState {
  const data = event.data
  if (!isRecord(data)) return state
  const name = asString(data['name'])
  if (name === undefined || !dispatchTools.includes(name)) return state
  const callId = asString(data['subCallId'])
  if (callId === undefined) return state
  const classified = classifyToolOutcome(data['isError'] === true, data['content'])
  if (lookupPending(state.pending, callId) !== undefined) {
    return settleAttempt(state, callId, classified.outcome, classified.denialCode)
  }
  const existing = Object.values(state.runs).find(run => run.createdByCallId === callId)
  if (existing !== undefined) return state
  const argumentsValue = data['arguments']
  if (!isRecord(argumentsValue)) return state
  const prompt = asString(argumentsValue['prompt'])
  if (prompt === undefined) return withCounter(state, 'unmandated')
  return foldDispatchAttempt(
    state, prompt, callId, name, classified.outcome, classified.denialCode, seqOf(event), atOf(event),
  )
}

function foldDispatchAttempt(
  state: DispatchLedgerState,
  prompt: string,
  callId: string,
  tool: string,
  outcome: AttemptOutcome,
  denialCode: string | undefined,
  seq: number,
  at: number,
): DispatchLedgerState {
  const parsed = parseMandateHeader(prompt)
  if (parsed.state === 'none') return withCounter(state, 'unmandated')
  if (parsed.state === 'invalid' || parsed.header === undefined) return withCounter(state, 'malformed')
  const header = parsed.header
  if (header.kind !== 'dispatch') return withCounter(state, 'malformed')
  // 正文由插件自己取、自己算哈希：模型既不提供也不伪造。
  return recordAttempt(state, header, callId, tool, outcome, denialCode, seq, at, parsed.body ?? '')
}

function foldNativeResult(
  state: DispatchLedgerState,
  event: DispatchLedgerEventLike,
): DispatchLedgerState {
  const data = event.data
  if (!isRecord(data)) return state
  const message = data['message']
  if (!isRecord(message)) return state
  const callId = asString(message['toolCallId'])
  if (callId === undefined) return state
  const classified = classifyToolOutcome(message['isError'] === true, message['content'])
  return settleAttempt(state, callId, classified.outcome, classified.denialCode)
}

function reportTransition(
  status: string,
): { state: RunState; release?: RunRelease } {
  switch (status) {
    case 'ready':
      return { state: 'completed' }
    case 'hand_back':
      return { state: 'released', release: 'hand_back' }
    case 'failed':
      return { state: 'released', release: 'failed' }
    case 'dropped':
      return { state: 'released', release: 'dropped' }
    case 'blocked':
      return { state: 'blocked' }
    default:
      return { state: 'blocked' }
  }
}

function foldInboxSplice(
  state: DispatchLedgerState,
  event: DispatchLedgerEventLike,
): DispatchLedgerState {
  const data = event.data
  if (!isRecord(data)) return state
  const inserted = data['inserted']
  if (!Array.isArray(inserted)) return state
  let next = state
  for (const message of inserted) {
    if (!isRecord(message)) continue
    const parsed = mandateFromContent(message['content'])
    if (parsed.state !== 'ok' || parsed.header === undefined) continue
    const header = parsed.header
    if (header.kind !== 'report') continue
    const ns = mandateNamespaceKey(header)
    const run = lookupRun(next.runs, ns)
    if (run === undefined) {
      next = withCounter(next, 'orphanReports')
      continue
    }
    if (run.report !== undefined || run.state === 'denied') {
      next = withCounter(next, 'malformed')
      continue
    }
    if (header.mandate_version !== run.mandate_version || header.prompt_ref !== run.prompt_ref) {
      next = withCounter(next, 'malformed')
      continue
    }
    const status = header.status
    if (status === undefined) {
      next = withCounter(next, 'malformed')
      continue
    }
    const transition = reportTransition(status)
    const releasedHistory = transition.state === 'released'
      ? trimReleasedHistory([
        ...run.releasedHistory,
        {
          state: run.state,
          ...(run.release === undefined ? {} : { release: run.release }),
          seq: seqOf(event),
          at: atOf(event),
        },
      ])
      : run.releasedHistory
    const { release: _previous, ...rest } = run
    const updated: LedgerRun = {
      ...rest,
      state: transition.state,
      ...(transition.release === undefined ? {} : { release: transition.release }),
      report: { status, seq: seqOf(event), at: atOf(event) },
      releasedHistory,
    }
    next = { ...next, runs: { ...next.runs, [ns]: updated } }
  }
  return next === state ? state : refreshLedger(next)
}

export function foldDispatchLedger(
  state: DispatchLedgerState,
  event: DispatchLedgerEventLike,
  options: DispatchLedgerFoldOptions = {},
): DispatchLedgerState {
  if (!isRecord(event)) return state
  const dispatchTools = options.dispatchTools ?? DEFAULT_DISPATCH_TOOLS
  const type = event.type
  if (type === 'tool/call') return foldNativeCall(state, event, dispatchTools)
  if (type === 'tool/ptc-dispatch-start') return foldPtcStart(state, event, dispatchTools)
  if (type === 'tool/ptc-dispatch') return foldPtcSettle(state, event, dispatchTools)
  if (type === 'tool/result') return foldNativeResult(state, event)
  if (type === 'agent/inbox/spliced') return foldInboxSplice(state, event)
  return state
}

export function foldDispatchLedgerEvents(
  events: readonly DispatchLedgerEventLike[],
  options: DispatchLedgerFoldOptions = {},
): DispatchLedgerState {
  let state = initialDispatchLedgerState()
  for (const event of events) state = foldDispatchLedger(state, event, options)
  return state
}

export function bindChildMandates(
  state: DispatchLedgerState,
  parent: SessionLike,
  resolve: (childId: string) => SessionLike | undefined,
  candidates: readonly SessionLike[] = [],
): DispatchLedgerState {
  const parentId = sessionIdOf(parent)
  const children: Record<string, ChildBinding> = { ...state.children }
  let changed = false

  const bind = (session: SessionLike | undefined, childId: string): void => {
    if (session === undefined) return
    // 血缘是硬条件：只有"直接父会话就是它"的会话才是本父的子代理。
    if (parentId === undefined) return
    if (parentSessionIdOfSession(session) !== parentId) return
    for (const header of heldMandatesOfSession(session)) {
      if (header.kind !== 'dispatch') continue
      const ns = mandateNamespaceKey(header)
      const run = state.runs[ns]
      if (run === undefined) continue
      const binding: ChildBinding = {
        ns,
        brief_id: header.brief_id,
        run_id: header.run_id,
        idem: header.idem,
        mandate_version: header.mandate_version,
        prompt_ref: header.prompt_ref,
        at: run.at,
      }
      const existing = children[childId]
      if (existing !== undefined && existing.ns === binding.ns) continue
      children[childId] = binding
      changed = true
    }
  }

  for (const child of catalogChildrenOfSession(parent)) {
    let session: SessionLike | undefined
    try {
      session = resolve(child.childId)
    } catch {
      session = undefined
    }
    bind(session, child.childId)
  }
  for (const session of candidates) {
    const childId = sessionIdOf(session)
    if (childId === undefined) continue
    bind(session, childId)
  }
  return changed ? { ...state, children } : state
}
