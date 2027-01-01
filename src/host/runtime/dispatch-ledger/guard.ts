// 守卫只走 tools.guard 执行期接缝，不改工具声明；无法证明的违规放行并审计，拒绝前缀供账本折叠识别。

import { isRecord } from '../../common/json-utils.ts'
import {
  DISPATCH_REPAIR_HINT,
  MANDATE_KIND_FIELDS,
  mandateNamespaceKey,
  mandateNamespaceKeyOf,
  parseMandateHeader,
  type MandateHeader,
} from './header.ts'
import {
  heldMandatesOfSession,
  parentSessionIdOfSession,
  sessionIdOf,
  type SessionLike,
} from './binding.ts'
import {
  briefIsBusy,
  foldDispatchLedger,
  initialDispatchLedgerState,
  runOf,
  DISPATCH_GUARD_DENIAL_PREFIX,
  MAX_BRIEFS_PER_SESSION,
  MAX_RUNS_PER_SESSION,
  type DispatchLedgerEventLike,
  type DispatchLedgerFoldOptions,
  type DispatchLedgerState,
  type LedgerRun,
} from './ledger.ts'
import {
  dispatchPolicyDescriptor,
  policyDescriptorsMatch,
  type DispatchPolicyDescriptor,
  type DispatchPolicyRoute,
} from './policy.ts'
import { auditedRoutesOf } from '../guards/subagent-route-audit.ts'

export type DispatchDenialCode =
  | 'MANDATE_MALFORMED'
  | 'MANDATE_KIND'
  | 'MANDATE_TOOL_ARGS_REQUIRED'
  | 'MANDATE_DUPLICATE'
  | 'MANDATE_BRIEF_BUSY'
  | 'MANDATE_REVIEW_TARGET_REQUIRED'
  | 'MANDATE_REVIEW_LIMIT'
  | 'MANDATE_REVIEW_QUOTA_EXHAUSTED'
  | 'MANDATE_LINEAGE_REQUIRED'
  | 'MANDATE_LINEAGE'
  | 'MANDATE_POLICY_STALE'
  | 'MANDATE_VERSION'
  | 'MANDATE_NOT_PARENT'
  | 'MANDATE_NOT_CHILD'
  | 'MANDATE_GRANT_EXCEEDS'
  | 'MANDATE_NOT_HELD'
  | 'MANDATE_LEDGER_FULL'

export interface DispatchGuardExecution {
  readonly name?: unknown
  readonly arguments?: unknown
  readonly agent?: unknown
  readonly callId?: unknown
}

export interface DispatchLedgerSessionLike extends SessionLike {
  readonly seq?: unknown
  eventAt?(seq: number): DispatchLedgerEventLike | undefined
}

export interface DispatchLedgerSessions {
  get(id: string): DispatchLedgerSessionLike | undefined
  list?(): readonly DispatchLedgerSessionLike[]
}

export interface DispatchLedgerGuardOptions {
  readonly enabled?: () => boolean
  readonly sessions?: () => DispatchLedgerSessions | undefined
  readonly policyFor?: (session: DispatchLedgerSessionLike) => DispatchPolicyDescriptor | undefined
  readonly promptRef?: string
  readonly dispatchTools?: readonly string[]
  readonly cache?: DispatchLedgerCache
  readonly now?: () => number
}

export const DEFAULT_GUARD_DISPATCH_TOOLS: readonly string[] = ['subagent', 'subagent_fork']

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function dispatchDenial(code: DispatchDenialCode, detail: string): string {
  return DISPATCH_GUARD_DENIAL_PREFIX + ':' + code + ': ' + detail
}

function sessionOfAgent(agent: unknown): DispatchLedgerSessionLike | undefined {
  if (!isRecord(agent)) return undefined
  const session = agent['session']
  if (!isRecord(session)) return undefined
  return session as DispatchLedgerSessionLike
}

function eventsOfSession(session: DispatchLedgerSessionLike): readonly DispatchLedgerEventLike[] {
  if (Array.isArray(session.events)) return session.events
  const snapshot = session.snapshotEvents
  if (typeof snapshot !== 'function') return []
  try {
    const listed = snapshot.call(session)
    return Array.isArray(listed) ? listed as readonly DispatchLedgerEventLike[] : []
  } catch {
    return []
  }
}

function latestHumanUserSeq(session: DispatchLedgerSessionLike): number {
  const events = eventsOfSession(session)
  let latestUserSeq = -1
  for (const event of events) {
    if (event.type !== 'user/message' || typeof event.seq !== 'number') continue
    if (!isRecord(event.data)) continue
    const message = isRecord(event.data['message']) ? event.data['message'] : event.data
    const source = isRecord(message['source'])
      ? message['source']
      : (isRecord(event.data['source']) ? event.data['source'] : undefined)
    const form = source?.['form']
    const kind = source?.['kind']
    if (form === 'notice' || form === 'snapshot') continue
    if (kind !== undefined && kind !== 'user' && kind !== 'webhook' && kind !== 'user-question-reply') continue
    latestUserSeq = Math.max(latestUserSeq, event.seq)
  }
  return latestUserSeq
}

function reviewBudgetDenial(
  session: DispatchLedgerSessionLike,
  state: DispatchLedgerState,
  header: MandateHeader,
  currentNs: string,
  callId: string | undefined,
): string | undefined {
  if (header.review_chain === undefined || header.review_target === undefined) return undefined
  const afterSeq = latestHumanUserSeq(session)
  const previous: LedgerRun[] = []
  for (const run of Object.values(state.runs)) {
    if (run.role !== 'reviewer' || run.review_chain === undefined) continue
    if (typeof run.seq !== 'number' || run.seq <= afterSeq) continue
    if (run.ns === currentNs && run.createdByCallId === callId) continue
    const ownPending = callId !== undefined && state.pending[callId] === run.ns
    if (!runClaimedByDispatch(run, ownPending)) continue
    previous.push(run)
  }
  const bidirectional = previous.filter(run => run.review_axis !== undefined)
  const unidirectional = previous.filter(run => run.review_axis === undefined)
  if (header.review_axis === undefined) {
    if (bidirectional.length > 0) {
      return dispatchDenial(
        'MANDATE_REVIEW_LIMIT',
        'this user task already uses bidirectional review; a unidirectional reviewer cannot start another chain.'
          + ' Next: finish the allowed bidirectional axes or let Lead verify directly.',
      )
    }
    const targets = new Set(unidirectional.map(run => run.review_target))
    if (targets.size >= 2) {
      return dispatchDenial(
        'MANDATE_REVIEW_QUOTA_EXHAUSTED',
        'this user task already used 2 unidirectional review targets.'
          + ' Next: do not open a new review_chain or dispatch another reviewer; Lead verifies the final diff directly.',
      )
    }
    if (targets.has(header.review_target)
      && unidirectional.some(run => run.review_chain !== header.review_chain)) {
      return dispatchDenial(
        'MANDATE_REVIEW_LIMIT',
        'review target "' + header.review_target + '" was already reviewed under another review_chain.'
          + ' Next: a new chain never resets target identity; use a new immutable target only for the final round.',
      )
    }
    return undefined
  }
  if (unidirectional.length > 0) {
    return dispatchDenial(
      'MANDATE_REVIEW_LIMIT',
      'this user task already uses unidirectional review; a bidirectional axis cannot start another chain.'
        + ' Next: keep one review mode for the user task and let Lead verify directly.',
    )
  }
  if (bidirectional.some(run => run.review_chain !== header.review_chain
    || run.review_target !== header.review_target)) {
    return dispatchDenial(
      'MANDATE_REVIEW_QUOTA_EXHAUSTED',
      'this user task already started its one bidirectional review round.'
        + ' Next: do not open a new review_chain or target; finish the missing axis on the same target, or let Lead verify.',
    )
  }
  return undefined
}

interface LedgerCacheEntry {
  lastSeq: number
  firstSeq: number | undefined
  eventCount: number
  state: DispatchLedgerState
}

// 折叠缓存按会话分键并校验长度与首尾 seq 水位；清空、截断或不连续时整段重折，容量满时淘汰最早写入的会话。
export interface DispatchLedgerCache {
  fold(session: DispatchLedgerSessionLike): DispatchLedgerState
  forget(sessionId: string): void
  clear(): void
  size(): number
}

export function createDispatchLedgerCache(
  limit = 64,
  foldOptions: DispatchLedgerFoldOptions = {},
): DispatchLedgerCache {
  const entries = new Map<string, LedgerCacheEntry>()
  const cap = Math.max(1, limit)
  const remember = (id: string, entry: LedgerCacheEntry): void => {
    entries.delete(id)
    entries.set(id, entry)
    while (entries.size > cap) {
      const oldest = entries.keys().next()
      if (oldest.done === true) break
      entries.delete(oldest.value)
    }
  }
  return {
    fold(session: DispatchLedgerSessionLike): DispatchLedgerState {
      const id = sessionIdOf(session) ?? ''
      const events = eventsOfSession(session)
      const firstSeq = typeof events[0]?.seq === 'number' ? events[0].seq : undefined
      const entry = entries.get(id)
      if (entry !== undefined && events.length >= entry.eventCount) {
        const prefixIntact = entry.eventCount === 0
          ? entry.lastSeq === -1
          : firstSeq === entry.firstSeq && events[entry.eventCount - 1]?.seq === entry.lastSeq
        if (prefixIntact) {
          let continuous = true
          let state = entry.state
          let lastSeq = entry.lastSeq
          for (let index = entry.eventCount; index < events.length; index += 1) {
            const event = events[index]!
            if (typeof event.seq === 'number') {
              if (lastSeq >= 0 && event.seq !== lastSeq + 1) {
                continuous = false
                break
              }
              lastSeq = event.seq
            }
            state = foldDispatchLedger(state, event, foldOptions)
          }
          if (continuous) {
            remember(id, { lastSeq, firstSeq, eventCount: events.length, state })
            return state
          }
        }
      }
      let state = initialDispatchLedgerState()
      let lastSeq = -1
      for (const event of events) {
        state = foldDispatchLedger(state, event, foldOptions)
        if (typeof event.seq === 'number' && event.seq > lastSeq) lastSeq = event.seq
      }
      remember(id, { lastSeq, firstSeq, eventCount: events.length, state })
      return state
    },
    forget(sessionId: string): void {
      entries.delete(sessionId)
    },
    clear(): void {
      entries.clear()
    },
    size(): number {
      return entries.size
    },
  }
}

export function routesForSession(
  session: DispatchLedgerSessionLike | undefined,
  sessions: DispatchLedgerSessions | undefined,
  liveRoutes?: readonly DispatchPolicyRoute[],
): DispatchPolicyRoute[] {
  // Same precedence as the route guard, so the policy fingerprint covers the routes in force.
  if (liveRoutes !== undefined && liveRoutes.length > 0) {
    return liveRoutes.map(route => ({ provider: route.provider, model: route.model }))
  }
  let current = session
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    const audited = auditedRoutesOf(current)
    if (audited !== undefined) {
      return audited.map(route => ({ provider: route.provider, model: route.model }))
    }
    const parentId = parentSessionIdOfSession(current)
    if (parentId === undefined) break
    current = sessions?.get(parentId)
  }
  return []
}

export function policyForSession(
  session: DispatchLedgerSessionLike | undefined,
  sessions: DispatchLedgerSessions | undefined,
  dispatchTools: readonly string[] = DEFAULT_GUARD_DISPATCH_TOOLS,
  liveRoutes?: readonly DispatchPolicyRoute[],
): DispatchPolicyDescriptor {
  return dispatchPolicyDescriptor({ tools: dispatchTools, routes: routesForSession(session, sessions, liveRoutes) })
}

function latestOtherRunOfBrief(
  state: DispatchLedgerState,
  brief_id: string,
  excludeNs: string,
): LedgerRun | undefined {
  let best: LedgerRun | undefined
  for (const run of Object.values(state.runs)) {
    if (run.brief_id !== brief_id || run.ns === excludeNs) continue
    if (best === undefined || run.seq > best.seq) best = run
  }
  return best
}

export function ownMandateOf(session: DispatchLedgerSessionLike | undefined): MandateHeader | undefined {
  if (session === undefined) return undefined
  let found: MandateHeader | undefined
  for (const header of heldMandatesOfSession(session)) {
    if (header.kind !== 'dispatch') continue
    found = header
  }
  return found
}

export const DISPATCH_RESERVATION_TTL_MS = 30 * 60 * 1000

export const MAX_DISPATCH_RESERVATIONS = 256

export interface DispatchLedgerReservation {
  readonly issuer: string
  readonly ns: string
  readonly callId: string
  readonly at: number
}

export interface DispatchLedgerReservations {
  conflicts(issuer: string, ns: string, callId: string): boolean
  holder(issuer: string, ns: string): string | undefined
  reserve(issuer: string, ns: string, callId: string): void
  size(): number
  clear(): void
}

export function createDispatchLedgerReservations(options: {
  readonly limit?: number
  readonly ttlMs?: number
  readonly now?: () => number
} = {}): DispatchLedgerReservations {
  const limit = Math.max(1, options.limit ?? MAX_DISPATCH_RESERVATIONS)
  const ttlMs = Math.max(0, options.ttlMs ?? DISPATCH_RESERVATION_TTL_MS)
  const now = options.now ?? (() => Date.now())
  const entries = new Map<string, DispatchLedgerReservation>()
  const keyOf = (issuer: string, ns: string): string => issuer + '\u0000' + ns
  const prune = (): void => {
    const stamp = now()
    for (const [key, entry] of entries) {
      if (stamp - entry.at >= ttlMs) entries.delete(key)
    }
  }
  return {
    conflicts(issuer: string, ns: string, callId: string): boolean {
      prune()
      const entry = entries.get(keyOf(issuer, ns))
      if (entry === undefined) return false
      return entry.callId !== callId
    },
    holder(issuer: string, ns: string): string | undefined {
      prune()
      return entries.get(keyOf(issuer, ns))?.callId
    },
    reserve(issuer: string, ns: string, callId: string): void {
      prune()
      const key = keyOf(issuer, ns)
      entries.delete(key)
      entries.set(key, { issuer, ns, callId, at: now() })
      while (entries.size > limit) {
        const oldest = entries.keys().next()
        if (oldest.done === true) break
        entries.delete(oldest.value)
      }
    },
    size(): number {
      prune()
      return entries.size
    },
    clear(): void {
      entries.clear()
    },
  }
}

export function dispatchCapacityExcluding(
  state: DispatchLedgerState,
  brief_id: string,
  currentNs: string,
  callId: string | undefined,
): {
  readonly runs: number
  readonly briefs: number
  readonly isNewBrief: boolean
  readonly runsFull: boolean
  readonly briefsFull: boolean
  readonly full: boolean
} {
  const remaining = Object.values(state.runs).filter(run =>
    !(run.ns === currentNs && run.createdByCallId === callId))
  const runs = remaining.length
  const briefIds = new Set(remaining.map(run => run.brief_id))
  const isNewBrief = !briefIds.has(brief_id)
  const briefs = briefIds.size
  const runsFull = runs >= MAX_RUNS_PER_SESSION
  const briefsFull = briefs >= MAX_BRIEFS_PER_SESSION
  return {
    runs,
    briefs,
    isNewBrief,
    runsFull,
    briefsFull,
    // 只有**新建**工作项才占工作项名额；同一个工作项再开一次运行不占。
    full: runsFull || (isNewBrief && briefsFull),
  }
}

function runClaimedByDispatch(run: LedgerRun, ownPending: boolean): boolean {
  const totals = run.attemptTotals
  const unknownOthers = totals.unknown - (ownPending ? 1 : 0)
  return totals.succeeded > 0 || totals.toolError > 0 || unknownOthers > 0
}

function checkReviewMandate(
  header: MandateHeader,
  state: DispatchLedgerState,
  currentNs: string,
  callId: string | undefined,
): string | undefined {
  if (header.role !== 'reviewer') return undefined
  if (header.review_chain === undefined || header.review_target === undefined) {
    return dispatchDenial(
      'MANDATE_REVIEW_TARGET_REQUIRED',
      'a reviewer dispatch must carry review_chain and review_target.'
        + ' Next: reuse review_chain for the whole review loop and set review_target to the immutable diff being reviewed.',
    )
  }
  const previous = Object.values(state.runs).filter((run) => {
    if (run.role !== 'reviewer' || run.review_chain !== header.review_chain) return false
    if (run.ns === currentNs && run.createdByCallId === callId) return false
    const ownPending = callId !== undefined && state.pending[callId] === run.ns
    return runClaimedByDispatch(run, ownPending)
  })
  const usedBidirectional = previous.some(run => run.review_axis !== undefined)
  const usedUnidirectional = previous.some(run => run.review_axis === undefined)
  if ((header.review_axis === undefined && usedBidirectional)
    || (header.review_axis !== undefined && usedUnidirectional)) {
    return dispatchDenial(
      'MANDATE_REVIEW_LIMIT',
      'review chain "' + header.review_chain + '" cannot mix unidirectional and bidirectional reviews.'
        + ' Next: keep one review mode for the chain and let Lead verify the final diff directly.',
    )
  }
  if (header.review_axis === undefined) {
    const targets = new Set(previous.map(run => run.review_target))
    if (targets.size >= 2) {
      return dispatchDenial(
        'MANDATE_REVIEW_QUOTA_EXHAUSTED',
        'review chain "' + header.review_chain + '" already used 2 unidirectional rounds.'
          + ' Next: stop reviewing; Lead verifies the final diff directly.',
      )
    }
    if (targets.has(header.review_target)) {
      return dispatchDenial(
        'MANDATE_REVIEW_LIMIT',
        'review target "' + header.review_target + '" was already reviewed in chain "' + header.review_chain + '".'
          + ' Next: use a new immutable diff target only for the second and final unidirectional round.',
      )
    }
    return undefined
  }
  const targets = new Set(previous.map(run => run.review_target))
  if (targets.size > 0 && !targets.has(header.review_target)) {
    return dispatchDenial(
      'MANDATE_REVIEW_QUOTA_EXHAUSTED',
      'review chain "' + header.review_chain + '" already used its one bidirectional round.'
        + ' Next: stop reviewing; Lead verifies the final diff directly.',
    )
  }
  if (previous.some(run => run.review_axis === header.review_axis)) {
    return dispatchDenial(
      'MANDATE_REVIEW_LIMIT',
      'the ' + header.review_axis + ' axis already reviewed target "' + header.review_target + '".'
        + ' Next: run the other axis once on the same immutable target, or stop and let Lead verify.',
    )
  }
  return undefined
}

export function checkDispatchMandate(
  header: MandateHeader,
  state: DispatchLedgerState,
  callId: string | undefined,
  policy: DispatchPolicyDescriptor | undefined,
  promptRef?: string,
  reserved?: (ns: string) => boolean,
): string | undefined {
  if (policy !== undefined && !policyDescriptorsMatch(policy, header.policy)) {
    return dispatchDenial(
      'MANDATE_POLICY_STALE',
      'the policy block in the header is not the current one (expected id "'
      + policy.id + '" version "' + policy.version + '" sha256 ' + policy.sha256.slice(0, 12)
      + '). Next: refresh policy from dispatch_ledger {action:"self"} and retry with the same IDs.',
    )
  }
  if (promptRef !== undefined && header.prompt_ref !== promptRef) {
    return dispatchDenial(
      'MANDATE_VERSION',
      'the header carries prompt_ref "' + header.prompt_ref + '" but this host runs prompt_ref "'
      + promptRef + '". Next: use that prompt_ref and retry with the same IDs.',
    )
  }
  const ns = mandateNamespaceKey(header)
  // 重复判定先于容量判定：重复的命名空间是最具体的那个错，先说它。
  // `denied` 的运行**不占用**命名空间：它的尝试全部被守卫在派发前拒掉，
  // 没有一次真的派发出去，所以同一套 id 允许接收修正后的重试。真正派发过的
  // 运行（booked / released / completed / blocked）照旧永不可复用。
  const existing = runOf(state, ns)
  // 「本次调用自己那条待结算 attempt」必须排除：宿主先把 tool/call 写进日志，
  // 这条 attempt 会把一条 denied 的运行重新算成 booked，只看 state 就会把
  // 修正后的重试重新判成重复——现场 session-9e27d9f1 的第 2 次尝试正是这样被挡回去的。
  const ownPending = callId !== undefined && state.pending[callId] === ns
  if (
    existing !== undefined
    && existing.createdByCallId !== callId
    && runClaimedByDispatch(existing, ownPending)
  ) {
    return dispatchDenial(
      'MANDATE_DUPLICATE',
      'the namespace (brief_id "' + header.brief_id + '", run_id "' + header.run_id
      + '", idem "' + header.idem + '") is already claimed by call ' + existing.createdByCallId
      + '. A namespace is never reusable: use a NEW run_id AND a NEW idem, and set parent_mandate.',
    )
  }
  // 预约兜底：老代没有 ptc-start 时，本次调用可能还没进账本，账本看不见它。
  if (reserved?.(ns) === true) {
    return dispatchDenial(
      'MANDATE_DUPLICATE',
      'the namespace (brief_id "' + header.brief_id + '", run_id "' + header.run_id
      + '", idem "' + header.idem + '") is reserved by another call in flight.',
    )
  }
  // 容量判定必须**排除本次调用自己**：它已经在日志里了。
  const capacity = dispatchCapacityExcluding(state, header.brief_id, ns, callId)
  if (capacity.full) {
    return dispatchDenial(
      'MANDATE_LEDGER_FULL',
      'the ledger already holds ' + capacity.runs + ' runs and ' + capacity.briefs
      + ' briefs (limits ' + '256' + '/' + '64' + '). Report it instead of reusing an old namespace.',
    )
  }
  if (briefIsBusy(state, header.brief_id, ns)) {
    return dispatchDenial(
      'MANDATE_BRIEF_BUSY',
      'another run of the brief "' + header.brief_id + '" is still booked. Wait for it, or use a new brief_id.',
    )
  }
  const reviewDenial = checkReviewMandate(header, state, ns, callId)
  if (reviewDenial !== undefined) return reviewDenial
  const previous = latestOtherRunOfBrief(state, header.brief_id, ns)
  const parent = header.parent_mandate
  if (previous === undefined) {
    if (parent !== undefined && parent !== null) {
      return dispatchDenial(
        'MANDATE_LINEAGE',
        'the brief "' + header.brief_id + '" has no earlier run, so parent_mandate must be null.',
      )
    }
    return undefined
  }
  if (parent === undefined || parent === null) {
    return dispatchDenial(
      'MANDATE_LINEAGE_REQUIRED',
      'the brief "' + header.brief_id + '" already has run "' + previous.ns.replace(/\u0000/g, '/')
      + '". Set parent_mandate to that run.',
    )
  }
  const pointed = mandateNamespaceKeyOf(parent.brief_id, parent.run_id, parent.idem)
  if (pointed !== previous.ns) {
    return dispatchDenial(
      'MANDATE_LINEAGE',
      'parent_mandate points at "' + pointed.replace(/\u0000/g, '/') + '" but the latest run of the brief is "'
      + previous.ns.replace(/\u0000/g, '/') + '".',
    )
  }
  if (previous.state === 'booked' || previous.state === 'blocked') {
    return dispatchDenial(
      'MANDATE_LINEAGE',
      'the run parent_mandate points at is still ' + previous.state + '; wait for it to settle.',
    )
  }
  return undefined
}

export function checkReportMandate(
  header: MandateHeader,
  senderSession: DispatchLedgerSessionLike | undefined,
  targetId: string,
  targetState: DispatchLedgerState | undefined,
): string | undefined {
  const senderParent = senderSession === undefined ? undefined : parentSessionIdOfSession(senderSession)
  if (senderParent !== targetId) {
    return dispatchDenial(
      'MANDATE_NOT_PARENT',
      'the agent you are reporting to is not your durable parent session (your parentSession is "'
      + (senderParent ?? 'none') + '").',
    )
  }
  const ns = mandateNamespaceKey(header)
  const held = senderSession === undefined ? [] : heldMandatesOfSession(senderSession)
  if (held.length > 0 && !held.some(entry => mandateNamespaceKey(entry) === ns)) {
    return dispatchDenial(
      'MANDATE_NOT_HELD',
      'this session holds other mandates but not (brief_id "' + header.brief_id + '", run_id "'
      + header.run_id + '", idem "' + header.idem + '").',
    )
  }
  if (targetState !== undefined) {
    const run = runOf(targetState, ns)
    if (run !== undefined) {
      if (run.mandate_version !== header.mandate_version) {
        return dispatchDenial(
          'MANDATE_VERSION',
          'the recorded run has mandate_version ' + run.mandate_version + ' but the report says '
          + header.mandate_version + '.',
        )
      }
      if (run.prompt_ref !== header.prompt_ref) {
        return dispatchDenial(
          'MANDATE_VERSION',
          'the recorded run has prompt_ref "' + run.prompt_ref + '" but the report says "'
          + header.prompt_ref + '".',
        )
      }
    }
  }
  return undefined
}

export function checkSteerMandate(
  header: MandateHeader,
  senderSession: DispatchLedgerSessionLike | undefined,
  targetId: string,
  targetSession: DispatchLedgerSessionLike | undefined,
  senderState: DispatchLedgerState,
): string | undefined {
  const senderId = senderSession === undefined ? undefined : sessionIdOf(senderSession)
  if (targetSession === undefined) {
    // 读不到收件方 ⇒ 证明不了越权 ⇒ 放行（审计）。
    return undefined
  }
  if (parentSessionIdOfSession(targetSession) !== senderId) {
    return dispatchDenial(
      'MANDATE_NOT_CHILD',
      'the agent "' + targetId + '" is not a direct child of this session.',
    )
  }
  const ns = mandateNamespaceKey(header)
  const run = runOf(senderState, ns)
  if (run === undefined) {
    return dispatchDenial(
      'MANDATE_NOT_HELD',
      'this session holds no run (brief_id "' + header.brief_id + '", run_id "' + header.run_id
      + '", idem "' + header.idem + '").',
    )
  }
  if (run.mandate_version !== header.mandate_version) {
    return dispatchDenial(
      'MANDATE_VERSION',
      'the recorded run has mandate_version ' + run.mandate_version + ' but the message says '
      + header.mandate_version + '.',
    )
  }
  if (run.prompt_ref !== header.prompt_ref) {
    return dispatchDenial(
      'MANDATE_VERSION',
      'the recorded run has prompt_ref "' + run.prompt_ref + '" but the message says "'
      + header.prompt_ref + '".',
    )
  }
  if (run.state !== 'booked' && run.state !== 'blocked') {
    return dispatchDenial(
      'MANDATE_NOT_HELD',
      'the run is ' + run.state + '; it cannot be steered any more.',
    )
  }
  const grant = header.grant
  if (grant !== undefined && grant !== null) {
    for (const item of grant.context) {
      if (!run.followup.includes(item)) {
        return dispatchDenial(
          'MANDATE_GRANT_EXCEEDS',
          'grant.context asks for "' + item + '", which is not in the followup this run was granted ('
          + (run.followup.length === 0 ? 'empty' : run.followup.join(', ')) + ').',
        )
      }
    }
  }
  const held = heldMandatesOfSession(targetSession)
  if (held.length > 0 && !held.some(entry => mandateNamespaceKey(entry) === ns)) {
    return dispatchDenial(
      'MANDATE_NOT_HELD',
      'the target session holds other mandates but not (brief_id "' + header.brief_id + '", run_id "'
      + header.run_id + '", idem "' + header.idem + '").',
    )
  }
  return undefined
}

export function createDispatchLedgerGuard(
  options: DispatchLedgerGuardOptions,
): (execution: DispatchGuardExecution) => string | undefined {
  const dispatchTools = options.dispatchTools ?? DEFAULT_GUARD_DISPATCH_TOOLS
  const cache = options.cache ?? createDispatchLedgerCache(64, { dispatchTools })
  const enabled = options.enabled ?? (() => true)
  const sessionsOf = options.sessions ?? (() => undefined)
  const now = options.now ?? (() => Date.now())
  const reservations = createDispatchLedgerReservations({ now })

  return (execution: DispatchGuardExecution): string | undefined => {
    if (typeof enabled === 'function') {
      try {
        if (enabled() === false) return undefined
      } catch {
        // 开关读失败按**开启**处理：保护不该因为一次读失败而失效。
      }
    }
    const toolName = asString(execution?.name)
    if (toolName === undefined) return undefined
    const isDispatch = dispatchTools.includes(toolName)
    const isMessage = toolName === 'send_message'
    if (!isDispatch && !isMessage) return undefined
    const args = isRecord(execution?.arguments) ? execution.arguments : undefined
    if (args === undefined) return undefined
    const text = isDispatch ? asString(args['prompt']) : asString(args['message'])
    if (text === undefined) return undefined
    const parsed = parseMandateHeader(text)
    if (parsed.state === 'none') return undefined
    if (parsed.state === 'invalid' || parsed.header === undefined) {
      return dispatchDenial(
        'MANDATE_MALFORMED',
        (parsed.reason ?? 'invalid mandate header') + '. '
        + (isDispatch ? DISPATCH_REPAIR_HINT : 'Next: repair this message header using the existing run IDs; do not dispatch a new child. For steer, include grant (null for no grant).'),
      )
    }
    const header = parsed.header
    if (isDispatch) {
      if (header.kind !== 'dispatch') {
        return dispatchDenial(
          'MANDATE_KIND',
          'a dispatch call must carry a kind "dispatch" header. A dispatch header carries exactly: '
          + MANDATE_KIND_FIELDS.dispatch + '. Next: use dispatch_base from dispatch_ledger {action:"self"} for a new brief.',
        )
      }
      if (header.role !== undefined) {
        const firstLine = (parsed.body ?? '').split(/\r?\n/, 1)[0]
        if (firstLine !== `Role: ${header.role}`) {
          return dispatchDenial(
            'MANDATE_MALFORMED',
            `dispatch role ${header.role} requires the first body line to be exactly "Role: ${header.role}". ` + DISPATCH_REPAIR_HINT,
          )
        }
      }
      if (!asString(args['description'])?.trim()) {
        return dispatchDenial(
          'MANDATE_TOOL_ARGS_REQUIRED',
          toolName + ' was not dispatched: the host requires a non-empty description string for display. '
          + 'Next: retry the same call with description: "<3-5 word task label>" and the same header and ids.',
        )
      }
      const session = sessionOfAgent(execution?.agent)
      const state = session === undefined ? initialDispatchLedgerState() : cache.fold(session)
      const policy = options.policyFor?.(session ?? { id: '' })
      const callId = asString(execution?.callId)
      const issuer = session === undefined ? undefined : sessionIdOf(session)
      const ns = mandateNamespaceKey(header)
      if (header.role === 'reviewer' && session !== undefined) {
        const budgetDenial = reviewBudgetDenial(session, state, header, ns, callId)
        if (budgetDenial !== undefined) return budgetDenial
      }
      const denial = checkDispatchMandate(
        header,
        state,
        callId,
        policy,
        options.promptRef,
        issuer === undefined ? undefined : (key: string) => {
          if (!reservations.conflicts(issuer, key, callId ?? '')) return false
          // 预约来自一次已被派发前拒绝的调用：它从未落地，只留下这条预约。
          // 不能让这条预约挡住修正后的重试（TTL 是 30 分钟，足以重演整轮失败）。
          const holder = reservations.holder(issuer, key)
          const heldRun = runOf(state, key)
          const ownPendingForHeld = callId !== undefined && state.pending[callId] === key
          if (holder !== undefined && heldRun !== undefined && heldRun.createdByCallId === holder
            && !runClaimedByDispatch(heldRun, ownPendingForHeld)) {
            return false
          }
          return true
        },
      )
      // **只有所有校验都通过**才预约：被拒的调用不占预约。
      if (denial === undefined && issuer !== undefined && callId !== undefined) {
        reservations.reserve(issuer, ns, callId)
      }
      return denial
    }
    if (header.kind === 'dispatch') {
      return dispatchDenial(
        'MANDATE_KIND',
        'a dispatch header belongs to the delegation tool, not send_message. Next: use report or steer. '
        + 'A report header carries exactly: ' + MANDATE_KIND_FIELDS.report + '; a steer header exactly: ' + MANDATE_KIND_FIELDS.steer + '.',
      )
    }
    const targetId = asString(args['agent_id'])
    if (targetId === undefined) return undefined
    const sessions = sessionsOf()
    const senderSession = sessionOfAgent(execution?.agent)
    if (header.kind === 'report') {
      const target = sessions?.get(targetId)
      const targetState = target === undefined ? undefined : cache.fold(target)
      return checkReportMandate(header, senderSession, targetId, targetState)
    }
    const target = sessions?.get(targetId)
    const senderState = senderSession === undefined
      ? initialDispatchLedgerState()
      : cache.fold(senderSession)
    return checkSteerMandate(header, senderSession, targetId, target, senderState)
  }
}

function toolsOf(ctx: unknown): { guard?: (guard: (execution: DispatchGuardExecution) => string | undefined) => (() => void) | undefined } | undefined {
  if (!isRecord(ctx)) return undefined
  let tools: unknown
  try {
    tools = ctx['tools']
  } catch {
    tools = undefined
  }
  if (!isRecord(tools)) {
    const reader = (ctx as { get?: (name: string) => unknown }).get
    if (typeof reader !== 'function') return undefined
    try {
      tools = reader.call(ctx, 'tools')
    } catch {
      return undefined
    }
  }
  return isRecord(tools) ? tools as { guard?: (guard: (execution: DispatchGuardExecution) => string | undefined) => (() => void) | undefined } : undefined
}

export function installDispatchLedgerGuard(
  ctx: unknown,
  options: DispatchLedgerGuardOptions = {},
): () => void {
  const tools = toolsOf(ctx)
  const register = tools?.guard
  if (typeof register !== 'function') return () => undefined
  const guard = createDispatchLedgerGuard(options)
  const dispose = register.call(tools, guard)
  return typeof dispose === 'function' ? dispose : () => undefined
}
