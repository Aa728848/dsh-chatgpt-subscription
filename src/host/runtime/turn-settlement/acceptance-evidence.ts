import { currentDoneWhenEntries, type DoneWhenEntry, type GoalLedger } from '../deepseek-v41-flash/goal-intake.ts'
import { appendSessionRecord } from '../session-records.ts'

export const ACCEPTANCE_EVIDENCE_RECORD = 'plugin:dsh-chatgpt-subscription/acceptance-evidence'

export type TurnBlocker = 'credential' | 'user-decision' | 'destructive-confirm' | 'safety' | 'external-env' | 'tool-failure'
export type BusinessAcceptanceStatus = 'verified' | 'unverified' | 'not-applicable'
export type AcceptanceConditionStatus = 'verified' | 'unverified' | 'blocked'

export interface AcceptanceEvidenceRef {
  readonly kind: 'tool-result'
  readonly callId: string
  readonly turn: number
  readonly step: number
}

export interface AcceptanceEvidenceRecordData {
  readonly version: 1
  readonly conditionId: string
  readonly conditionText: string
  readonly sourceTurn: number
  readonly turn: number
  readonly status: AcceptanceConditionStatus
  readonly evidenceRefs: readonly AcceptanceEvidenceRef[]
  readonly blocker?: TurnBlocker
  readonly nextAction?: string
}

export interface AcceptanceConditionObservation extends DoneWhenEntry {
  readonly status: AcceptanceConditionStatus
  readonly evidenceRefs: readonly AcceptanceEvidenceRef[]
  readonly blocker?: TurnBlocker
  readonly nextAction?: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:dsh-chatgpt-subscription/acceptance-evidence': AcceptanceEvidenceRecordData
  }
}

interface EventLike {
  readonly type?: unknown
  readonly data?: unknown
}

interface SessionLike {
  readonly events?: readonly EventLike[]
  snapshotEvents?(): readonly EventLike[]
}

export interface AcceptanceEvidenceInput {
  readonly conditionId: string
  readonly turn: number
  readonly status: AcceptanceConditionStatus
  readonly evidenceRefs?: readonly AcceptanceEvidenceRef[]
  readonly blocker?: TurnBlocker
  readonly nextAction?: string
}

const BLOCKERS = new Set<TurnBlocker>(['credential', 'user-decision', 'destructive-confirm', 'safety', 'external-env', 'tool-failure'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function eventsOf(session: SessionLike): readonly EventLike[] {
  if (Array.isArray(session.events)) return session.events
  try { return session.snapshotEvents?.() ?? [] } catch { return [] }
}

function toolResultCallId(data: Record<string, unknown>): string | undefined {
  const message = isRecord(data['message']) ? data['message'] : undefined
  const source = message !== undefined && isRecord(message['source']) ? message['source'] : undefined
  for (const candidate of [data['callId'], message?.['toolCallId'], source?.['callId']]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

function successfulToolResult(events: readonly EventLike[], ref: AcceptanceEvidenceRef): boolean {
  return events.some(event => {
    if (event.type !== 'tool/result' || !isRecord(event.data)) return false
    const data = event.data
    const message = isRecord(data['message']) ? data['message'] : undefined
    return toolResultCallId(data) === ref.callId
      && data['turn'] === ref.turn
      && data['step'] === ref.step
      && data['error'] === undefined
      && message?.['isError'] !== true
  })
}

function validRef(value: unknown): value is AcceptanceEvidenceRef {
  return isRecord(value)
    && value['kind'] === 'tool-result'
    && typeof value['callId'] === 'string' && value['callId'].length > 0
    && typeof value['turn'] === 'number' && Number.isInteger(value['turn'])
    && typeof value['step'] === 'number' && Number.isInteger(value['step'])
}

function validRefsForEntry(events: readonly EventLike[], entry: DoneWhenEntry, turn: number, refs: readonly unknown[]): AcceptanceEvidenceRef[] | undefined {
  if (refs.length > 16 || !refs.every(validRef)) return undefined
  const unique = new Map<string, AcceptanceEvidenceRef>()
  for (const ref of refs) {
    if (ref.turn < entry.sourceTurn || ref.turn > turn || !successfulToolResult(events, ref)) return undefined
    unique.set(`${ref.callId}:${ref.turn}:${ref.step}`, ref)
  }
  return [...unique.values()]
}

function normalizeNextAction(value: string | undefined): string | undefined {
  const next = value?.trim()
  return next === undefined || next.length === 0 ? undefined : next.slice(0, 500)
}

/** 当前契约的业务验收状态；没有显式条件时不代表“已验证”，而是不适用。 */
export function businessAcceptanceStatus(items: readonly Pick<AcceptanceConditionObservation, 'status'>[]): BusinessAcceptanceStatus {
  if (items.length === 0) return 'not-applicable'
  return items.every(item => item.status === 'verified') ? 'verified' : 'unverified'
}

/** 读取受信证据记录；普通工具结果和助手完成声明不会自动满足任何条件。 */
export function observeAcceptanceConditions(ledger: GoalLedger, events: readonly EventLike[]): AcceptanceConditionObservation[] {
  const entries = currentDoneWhenEntries(ledger)
  const latest = new Map<string, AcceptanceEvidenceRecordData>()
  for (const event of events) {
    if (event.type !== ACCEPTANCE_EVIDENCE_RECORD || !isRecord(event.data)) continue
    const data = event.data
    const entry = entries.find(candidate => candidate.id === data['conditionId'])
    if (entry === undefined || data['version'] !== 1 || data['conditionText'] !== entry.text
      || data['sourceTurn'] !== entry.sourceTurn || typeof data['turn'] !== 'number' || !Number.isInteger(data['turn'])
      || data['turn'] < entry.sourceTurn || !Array.isArray(data['evidenceRefs'])) continue
    const status = data['status']
    if (status !== 'verified' && status !== 'blocked' && status !== 'unverified') continue
    const refs = validRefsForEntry(events, entry, data['turn'], data['evidenceRefs'])
    if (refs === undefined || (status === 'verified' && refs.length === 0)) continue
    const blocker = data['blocker']
    if (status === 'blocked' && (typeof blocker !== 'string' || !BLOCKERS.has(blocker as TurnBlocker))) continue
    latest.set(entry.id, {
      version: 1, conditionId: entry.id, conditionText: entry.text, sourceTurn: entry.sourceTurn, turn: data['turn'], status, evidenceRefs: refs,
      ...(status === 'blocked' ? { blocker: blocker as TurnBlocker } : {}),
      ...(typeof data['nextAction'] === 'string' && normalizeNextAction(data['nextAction']) !== undefined ? { nextAction: normalizeNextAction(data['nextAction'])! } : {}),
    })
  }
  return entries.map(entry => {
    const evidence = latest.get(entry.id)
    if (evidence === undefined) return { ...entry, status: 'unverified', evidenceRefs: [] }
    return {
      ...entry, status: evidence.status, evidenceRefs: evidence.evidenceRefs,
      ...(evidence.blocker === undefined ? {} : { blocker: evidence.blocker }),
      ...(evidence.nextAction === undefined ? {} : { nextAction: evidence.nextAction }),
    }
  })
}

/**
 * 受信验证器写入条件与工具结果的显式绑定。调用方负责语义核对；这里校验身份、时序和工具成功状态。
 * 此接口刻意不暴露为模型工具，避免把模型自报或一次无关成功调用提升为业务验收。
 */
export function appendAcceptanceEvidence(session: unknown, ledger: GoalLedger, input: AcceptanceEvidenceInput): boolean {
  if (!isRecord(session) || !Number.isInteger(input.turn)) return false
  const entry = currentDoneWhenEntries(ledger).find(candidate => candidate.id === input.conditionId)
  if (entry === undefined || input.turn < entry.sourceTurn) return false
  if (input.status === 'blocked' && (input.blocker === undefined || !BLOCKERS.has(input.blocker))) return false
  if (input.status !== 'blocked' && input.blocker !== undefined) return false
  const rawRefs = input.evidenceRefs ?? []
  const events = eventsOf(session as SessionLike)
  const refs = validRefsForEntry(events, entry, input.turn, rawRefs)
  if (refs === undefined || (input.status === 'verified' && refs.length === 0)) return false
  const nextAction = normalizeNextAction(input.nextAction)
  return appendSessionRecord(session, ACCEPTANCE_EVIDENCE_RECORD, {
    version: 1, conditionId: entry.id, conditionText: entry.text, sourceTurn: entry.sourceTurn, turn: input.turn,
    status: input.status, evidenceRefs: refs,
    ...(input.status === 'blocked' ? { blocker: input.blocker! } : {}),
    ...(nextAction === undefined ? {} : { nextAction }),
  } satisfies AcceptanceEvidenceRecordData)
}
