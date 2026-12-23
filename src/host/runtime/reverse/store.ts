import { isRecord } from '../../common/json-utils.ts'
import { access, appendFile, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

import { computeFrontier, type FrontierOptions } from './frontier.ts'
import { actionId as makeActionId, cellId, findingId, functionId, sha256Hex, shortHash } from './ids.ts'
import { hashArtifactFile, indexArtifact, type ArtifactIndexInput } from './indexer.ts'
import {
  normalizeReverseLocation, normalizeReversePermissions, REVERSE_EVIDENCE_EFFECTS, REVERSE_EVIDENCE_MODES,
  type ReverseEvidenceEffect, type ReverseEvidenceMode, type ReverseLocation,
} from './tool-contract.ts'
import { assertEvidenceAuthorization, assertPathScope, assertResourceScope, assertRouteAuthorization, assertSameCell } from './policy.ts'
import { acceptanceCoverage, missingRequiredCriteria, validateJeopardySubmission } from './acceptance.ts'
import { advanceProgress, advanceProgressInPlace } from './progress.ts'
import { emptyRouteStat, normalizeRouteContract, routeContractsEqual, routeForNode } from './route-policy.ts'
import { goalFromTemplate, withGoalCriteria } from './templates.ts'
import {
  emptyReverseState, ReverseError,
  type ReverseAcceptanceCoverage, type ReverseAction, type ReverseBudget, type ReverseBudgetUse, type ReverseClaim, type ReverseEdge, type ReverseEvent,
  type ReverseEventKind, type ReverseEvidence, type ReverseFinish, type ReverseHandoff,
  type ReverseLease, type ReverseMember, type ReverseNode, type ReverseNodeKind,
  type ReverseCriterion, type ReverseMetrics, type ReverseNodeStatus, type ReversePlane, type ReverseReport, type ReverseRouteContract, type ReverseRouteReport,
  type ReverseRouteStat, type ReverseScope, type ReverseState, type ReverseStop, type ReverseStopReason, type ReverseWatchdog,
} from './types.ts'

export type ReverseArtifactInput = ArtifactIndexInput

export interface ReverseInitInput {
  readonly goal: string
  readonly acceptance?: string
  readonly engagement?: 'reverse' | 'jeopardy'
  readonly flagFormat?: string
  readonly authorization: string
  readonly roots?: readonly string[]
  readonly resources?: readonly string[]
  readonly deny?: readonly string[]
  readonly permissions?: readonly import('./tool-contract.ts').ReversePermission[]
  readonly artifacts?: readonly ReverseArtifactInput[]
  readonly budget?: ReverseBudget
  readonly criteria?: readonly { readonly id?: string, readonly text?: string, readonly required?: boolean, readonly proof?: ReverseCriterion['proof'] }[]
}

export interface ReverseRecordInput {
  readonly node?: Partial<ReverseNode> & { readonly id?: string; readonly kind: ReverseNodeKind }
  readonly edge?: Partial<ReverseEdge> & { readonly from: string; readonly to: string; readonly kind: string }
}

export interface ReverseEvidenceInput {
  readonly targetId: string
  readonly tool: string
  readonly command: string
  readonly toolVersion?: string
  readonly inputHash: string
  readonly outputHash?: string
  readonly offset?: string
  readonly artifactPath?: string
  readonly rawOutputPath?: string
  readonly content?: string
  readonly reproduction?: readonly string[]
  readonly provider?: string
  readonly operation?: string
  readonly mode?: ReverseEvidenceMode
  readonly effect?: ReverseEvidenceEffect
  readonly location?: ReverseLocation
  readonly coverage?: string
  readonly limitations?: readonly string[] | string
  readonly mutation?: string
}

export interface ReverseCellInput {
  readonly operation: 'open' | 'close' | 'merge'
  readonly cell: string
  readonly targetCell?: string
  readonly brief?: string
  readonly route?: unknown
}

export interface ReverseHandoffInput {
  readonly note?: string
  readonly factsWritten?: readonly string[]
  readonly leases?: readonly string[]
  readonly nextStep?: string
  readonly safeToStop: boolean
}

export type ClaimOperation = 'acquire' | 'next' | 'renew' | 'release'
export type LeaseOperation = 'acquire' | 'renew' | 'release'

const DEFAULT_DIVERSITY_RESERVE = 0.2
const PROGRESS_STALL_AFTER_MS = 2 * 60_000
const PRIVATE_DIR_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600
const MAX_MEMBER_LOOKUP_DIRS = 128
const MAX_EVIDENCE_LIMITATIONS = 16

function optionalEvidenceText(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ReverseError('INVALID_INPUT', `${field} must be a string`)
  const text = value.trim()
  if (text.length === 0 || text.length > maxLength) throw new ReverseError('INVALID_INPUT', `${field} must contain 1..${maxLength} characters`)
  return text
}

function optionalEvidenceEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw new ReverseError('INVALID_INPUT', `${field} has an unsupported value`)
  return value as T
}

function evidenceLimitations(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined
  // A single plain-language limitation is common in tool calls; keep the stored
  // report shape uniform without rejecting an otherwise complete evidence item.
  if (typeof value === 'string') return [optionalEvidenceText(value, 'limitations', 1000)!]
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE_LIMITATIONS) {
    throw new ReverseError('INVALID_INPUT', `limitations must be an array with at most ${MAX_EVIDENCE_LIMITATIONS} entries`)
  }
  return value.map((item, index) => optionalEvidenceText(item, `limitations[${index}]`, 1000)!)
}

function countEvidence(values: readonly ReverseEvidence[], select: (item: ReverseEvidence) => string): Record<string, number> {
  const result: Record<string, number> = {}
  const counts = new Map<string, number>()
  for (const item of values) {
    const key = select(item)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const key of [...counts.keys()].sort()) result[key] = counts.get(key)!
  return result
}

interface FrontierView {
  readonly actions: ReverseAction[]
  readonly available: number
  readonly activeClaims: ReverseClaim[]
  readonly criteria: readonly ReverseCriterion[]
}

function positiveInteger(value: unknown, key: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ReverseError('INVALID_BUDGET', `budget.${key} must be a positive integer`)
  }
  return value
}

function normalizeBudget(value: ReverseBudget | undefined): ReverseBudget | undefined {
  if (value === undefined) return undefined
  const deadline = typeof value.deadline === 'string' && value.deadline.trim().length > 0 ? value.deadline.trim() : undefined
  if (deadline !== undefined && !Number.isFinite(Date.parse(deadline))) {
    throw new ReverseError('INVALID_BUDGET', 'budget.deadline must be an ISO-8601 timestamp')
  }
  const reserve = value.diversityReserve ?? DEFAULT_DIVERSITY_RESERVE
  if (typeof reserve !== 'number' || !Number.isFinite(reserve) || reserve < 0 || reserve > 0.5) {
    throw new ReverseError('INVALID_BUDGET', 'budget.diversityReserve must be between 0 and 0.5')
  }
  const maxActions = positiveInteger(value.maxActions, 'maxActions')
  const maxAgents = positiveInteger(value.maxAgents, 'maxAgents')
  return {
    ...(deadline === undefined ? {} : { deadline }),
    ...(maxActions === undefined ? {} : { maxActions }),
    ...(maxAgents === undefined ? {} : { maxAgents }),
    diversityReserve: reserve,
  }
}

function routeStat(state: ReverseState, routeId: string): ReverseRouteStat {
  const existing = state.routes[routeId]
  return existing === undefined ? emptyRouteStat() : { ...emptyRouteStat(), ...existing }
}

function setEntry<T>(
  record: Readonly<Record<string, T>>,
  key: string,
  value: T,
  mutate: boolean,
): Record<string, T> {
  if (mutate) {
    (record as Record<string, T>)[key] = value
    return record as Record<string, T>
  }
  return { ...record, [key]: value }
}

function withRouteStat(
  state: ReverseState,
  routeId: string,
  update: (stat: ReverseRouteStat) => ReverseRouteStat,
  mutate = false,
): ReverseState {
  const routes = setEntry(state.routes, routeId, update(routeStat(state, routeId)), mutate)
  if (mutate) {
    (state as { routes: Record<string, ReverseRouteStat> }).routes = routes
    return state
  }
  return { ...state, routes }
}

function sameStringArray(left: unknown, right: unknown): boolean {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  return left.every((item, index) => item === right[index])
}

function dshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

function safeSegment(value: string): string {
  const text = value.trim()
  if (text.length === 0 || text === '.' || text === '..') {
    throw new ReverseError('NO_SESSION', 'id must be a valid path segment')
  }
  return encodeURIComponent(text)
}

function eventHash(event: Omit<ReverseEvent, 'hash'>): string {
  return `sha256:${sha256Hex(JSON.stringify(event))}`
}

function claimFromEvent(event: ReverseEvent): ReverseClaim | undefined {
  const claim = event.payload.claim
  return isRecord(claim) ? claim as unknown as ReverseClaim : undefined
}

async function acquireRunLock(root: string): Promise<void> {
  const path = join(root, 'run.lock')
  const body = JSON.stringify({ pid: process.pid, time: new Date().toISOString() }) + '\n'
  try {
    await writeFile(path, body, { encoding: 'utf8', flag: 'wx', mode: PRIVATE_FILE_MODE })
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  let pid = 0
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown }
    pid = typeof parsed.pid === 'number' ? parsed.pid : 0
  } catch {
    throw new ReverseError('RUN_LOCKED', `cannot validate ${path}; inspect it before retrying`)
  }
  if (pid === process.pid) return
  let alive = pid > 0
  if (alive) {
    try { process.kill(pid, 0) } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  }
  if (alive) throw new ReverseError('RUN_LOCKED', `run is owned by live pid ${pid}`)
  await unlink(path)
  await writeFile(path, body, { encoding: 'utf8', flag: 'wx', mode: PRIVATE_FILE_MODE })
}

function foldReverseEventCore(state: ReverseState, event: ReverseEvent, mutate: boolean): ReverseState {
  const progress = mutate
    ? (advanceProgressInPlace(state, event, state.progress.seen as Record<string, true>) ?? state.progress)
    : advanceProgress(state, event)
  type MutableState = { -readonly [K in keyof ReverseState]: ReverseState[K] }
  let next: MutableState = mutate
    ? Object.assign(state as MutableState, { seq: event.seq, lastHash: event.hash })
    : { ...state, seq: event.seq, lastHash: event.hash }
  const payload = event.payload
  if (event.kind === 'node' || event.kind === 'edge' || event.kind === 'evidence') next.lastFactSeq = event.seq
  if (event.kind === 'goal' && isRecord(payload.goal)) {
    next.goal = withGoalCriteria(payload.goal as unknown as Omit<NonNullable<ReverseState['goal']>, 'criteria'> & { readonly criteria?: NonNullable<ReverseState['goal']>['criteria'] })
  }
  else if (event.kind === 'scope' && isRecord(payload.scope)) next.scope = payload.scope as unknown as ReverseScope
  else if (event.kind === 'budget' && isRecord(payload.budget)) {
    const budget = payload.budget as unknown as ReverseBudget
    next.budget = { ...budget, diversityReserve: budget.diversityReserve ?? DEFAULT_DIVERSITY_RESERVE }
  }
  else if (event.kind === 'node' && isRecord(payload.node) && typeof payload.node.id === 'string') {
    let node = payload.node as unknown as ReverseNode
    const legacyCriteria = next.goal?.criteria ?? []
    if (node.kind === 'Finding' && !Array.isArray(node.attrs.criteriaIds) && legacyCriteria.length === 1) {
      node = { ...node, attrs: { ...node.attrs, criteriaIds: [legacyCriteria[0]!.id] } }
    }
    const previous = next.nodes[node.id]
    next.nodes = setEntry(next.nodes, node.id, node, mutate)
    if (previous?.status !== node.status) {
      const statField =
        node.kind === 'Finding' && node.status === 'verified' ? 'successes'
        : node.kind === 'Hypothesis' && (node.status === 'supported' || node.status === 'refuted' || node.status === 'inconclusive') ? node.status
        : node.kind === 'Experiment' && node.status === 'completed'
          && (node.attrs.outcome === 'supported' || node.attrs.outcome === 'refuted' || node.attrs.outcome === 'inconclusive') ? node.attrs.outcome
        : undefined
      if (statField !== undefined) {
        const routeId = typeof node.attrs.routeId === 'string' ? node.attrs.routeId : routeForNode(node, next).id
        next = withRouteStat(next, routeId, stat => ({ ...stat, [statField]: stat[statField] + 1, lastProgressAt: event.time }), mutate) as MutableState
      }
    }
  } else if (event.kind === 'edge' && isRecord(payload.edge) && typeof payload.edge.id === 'string') {
    const edge = payload.edge as unknown as ReverseEdge
    next.edges = setEntry(next.edges, edge.id, edge, mutate)
  } else if ((event.kind === 'claim' || event.kind === 'release') && isRecord(payload.claim) && typeof payload.claim.actionId === 'string') {
    const claim = payload.claim as unknown as ReverseClaim
    const previousClaim = next.claims[claim.actionId]
    const projectedAction = event.kind === 'claim' && payload.operation === 'acquire'
      && (claim.routeId === undefined || claim.actionType === undefined || claim.targetId === undefined)
      ? computeFrontier(next, { limit: 1000, eliteCap: 1000 }).find(action => action.actionId === claim.actionId)
      : undefined
    const routeId = claim.routeId ?? previousClaim?.routeId ?? projectedAction?.routeId ?? `legacy:${claim.actionId}`
    const normalizedClaim: ReverseClaim = {
      ...claim,
      routeId,
      ...(claim.actionType === undefined && (previousClaim?.actionType ?? projectedAction?.actionType) !== undefined
        ? { actionType: previousClaim?.actionType ?? projectedAction?.actionType }
        : {}),
      ...(claim.targetId === undefined && (previousClaim?.targetId ?? projectedAction?.targetId) !== undefined
        ? { targetId: previousClaim?.targetId ?? projectedAction?.targetId }
        : {}),
    }
    next.claims = setEntry(next.claims, claim.actionId, normalizedClaim, mutate)
    if (event.kind === 'claim' && payload.operation === 'acquire') {
      next = withRouteStat(next, routeId, stat => ({ ...stat, attempts: stat.attempts + 1, lastAttemptAt: event.time }), mutate) as MutableState
    }
    if (event.kind === 'release' && previousClaim?.status !== 'released') {
      const releasedAt = Date.parse(event.time)
      const elapsed = Number.isFinite(releasedAt) ? Math.max(0, Math.min(releasedAt, claim.expiresAt) - claim.createdAt) : 0
      next = withRouteStat(next, routeId, stat => ({ ...stat, elapsedMs: stat.elapsedMs + (Number.isFinite(elapsed) ? elapsed : 0) }), mutate) as MutableState
    }
  } else if (event.kind === 'lease' && isRecord(payload.lease) && typeof payload.lease.resource === 'string') {
    const lease = payload.lease as unknown as ReverseLease
    next.leases = setEntry(next.leases, lease.resource, lease, mutate)
  } else if (event.kind === 'member' && isRecord(payload.member) && typeof payload.member.actor === 'string') {
    const member = payload.member as unknown as ReverseMember
    next.members = setEntry(next.members, member.actor, member, mutate)
  } else if (event.kind === 'handoff' && isRecord(payload.handoff) && typeof payload.handoff.id === 'string') {
    const handoff = payload.handoff as unknown as ReverseHandoff
    next.handoffs = setEntry(next.handoffs, handoff.id, handoff, mutate)
  } else if (event.kind === 'watchdog' && isRecord(payload.watchdog)) {
    next.watchdog = payload.watchdog as unknown as ReverseWatchdog
  } else if (event.kind === 'evidence' && isRecord(payload.evidence) && typeof payload.evidence.id === 'string') {
    const raw = payload.evidence as unknown as ReverseEvidence & { readonly findingId?: string }
    const targetId = raw.targetId ?? raw.findingId ?? ''
    const item: ReverseEvidence = {
      ...raw,
      targetId,
      targetKind: raw.targetKind ?? 'Finding',
      ...(raw.targetKind === 'Finding' || raw.targetKind === undefined ? { findingId: targetId } : {}),
    }
    if (next.evidence[item.id] === undefined && targetId.length > 0) {
      const node = item.targetKind === 'Edge' ? undefined : next.nodes[targetId]
      const edge = item.targetKind === 'Edge' ? next.edges[targetId] : undefined
      if (node !== undefined) {
        next.nodes = setEntry(next.nodes, targetId, {
          ...node,
          evidenceIds: node.evidenceIds.includes(item.id) ? node.evidenceIds : [...node.evidenceIds, item.id],
          status: (node.kind === 'Finding' || node.kind === 'Fact') && (node.status === 'proposed' || node.status === 'queued') ? 'observed' : node.status,
        }, mutate)
      }
      if (edge !== undefined) {
        next.edges = setEntry(next.edges, targetId, {
          ...edge,
          evidenceIds: edge.evidenceIds.includes(item.id) ? edge.evidenceIds : [...edge.evidenceIds, item.id],
        }, mutate)
      }
      next.evidence = setEntry(next.evidence, item.id, item, mutate)
      const routeId = item.routeId ?? (node === undefined ? undefined : routeForNode(node, next).id)
      if (routeId !== undefined) next = withRouteStat(next, routeId, stat => ({ ...stat, evidence: stat.evidence + 1, lastProgressAt: event.time }), mutate) as MutableState
    }
  } else if (event.kind === 'finish' && isRecord(payload.finish)) {
    next.finish = payload.finish as unknown as ReverseFinish
  } else if (event.kind === 'stop' && isRecord(payload.stop)) {
    next.stop = payload.stop as unknown as ReverseStop
    if (next.finish?.status === 'proposed') next.finish = { ...next.finish, status: 'invalidated' }
  } else if (event.kind === 'merge') {
    const from = String(payload.from ?? '')
    const to = String(payload.to ?? '')
    if (from && to) {
      if (mutate) {
        const map = next.nodes as Record<string, ReverseNode>
        for (const id of Object.keys(map)) {
          const node = map[id]!
          if (String(node.attrs.cell ?? 'root') === from) {
            map[id] = { ...node, attrs: { ...node.attrs, cell: to }, revision: node.revision + 1 }
          }
        }
      } else {
        next.nodes = Object.fromEntries(Object.entries(next.nodes).map(([id, node]) => [id, String(node.attrs.cell ?? 'root') === from
          ? { ...node, attrs: { ...node.attrs, cell: to }, revision: node.revision + 1 }
          : node]))
      }
    }
  }
  if (next.finish?.status === 'proposed' && event.seq > next.finish.proposedSeq
    && (event.kind === 'node' || event.kind === 'edge' || event.kind === 'evidence')) {
    next.finish = { ...next.finish, status: 'invalidated' }
  }
  if (progress.lastSeq === event.seq) {
    next.progress = progress
    const routeId = typeof payload.routeId === 'string' ? payload.routeId : undefined
    if (routeId !== undefined) next = withRouteStat(next, routeId, stat => ({ ...stat, lastProgressAt: event.time }), mutate) as MutableState
  }
  return next
}

export function foldReverseEvent(state: ReverseState, event: ReverseEvent): ReverseState {
  return foldReverseEventCore(state, event, false)
}

/** O(E) batch event replay into a freshly allocated `ReverseState` without per-event object copies. */
export function replayReverseEvents(runId: string, events: readonly ReverseEvent[]): ReverseState {
  let state = emptyReverseState(runId)
  for (let i = 0; i < events.length; i++) {
    state = foldReverseEventCore(state, events[i]!, true)
  }
  return state
}

export class ReverseStore {
  readonly runId: string
  private readonly root: string
  private readonly eventsPath: string
  private stateValue: ReverseState
  private readonly eventsValue: ReverseEvent[]
  private chain: Promise<unknown> = Promise.resolve()

  private constructor(runId: string, root: string, state: ReverseState, events: ReverseEvent[]) {
    this.runId = runId
    this.root = root
    this.eventsPath = join(root, 'graph.jsonl')
    this.stateValue = state
    this.eventsValue = events
  }

  static async open(runId: string, baseDir?: string): Promise<ReverseStore> {
    const root = join(baseDir ?? join(dshHome(), 'reverse'), safeSegment(runId))
    await Promise.all(['cells', 'evidence', 'briefs'].map(dir => mkdir(join(root, dir), { recursive: true, mode: PRIVATE_DIR_MODE })))
    await acquireRunLock(root)
    let raw = ''
    try { raw = await readFile(join(root, 'graph.jsonl'), 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    let state = emptyReverseState(runId)
    const events: ReverseEvent[] = []
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      let event: ReverseEvent
      try { event = JSON.parse(line) as ReverseEvent } catch {
        throw new ReverseError('CORRUPT_GRAPH', 'graph.jsonl contains a non-JSON line')
      }
      if ((event.v !== 1 && event.v !== 2) || typeof event.seq !== 'number' || event.seq !== events.length + 1) {
        throw new ReverseError('CORRUPT_GRAPH', `invalid event sequence at line ${events.length + 1}`)
      }
      const { hash: _hash, ...unsigned } = event
      if (event.hash !== eventHash(unsigned) || event.prev !== state.lastHash) {
        throw new ReverseError('CORRUPT_GRAPH', `hash-chain mismatch at event ${event.seq}`)
      }
      state = foldReverseEventCore(state, event, true)
      events.push(event)
    }
    const evidenceRoot = resolve(root, 'evidence') + sep
    for (const item of Object.values(state.evidence)) {
      if (item.contentPath === undefined) continue
      const path = resolve(root, item.contentPath)
      if (!path.startsWith(evidenceRoot)) throw new ReverseError('CORRUPT_EVIDENCE', `evidence path escapes its directory: ${item.id}`)
      try {
        const content = await readFile(path, 'utf8')
        if (Buffer.byteLength(content, 'utf8') !== item.sizeBytes || `sha256:${sha256Hex(content)}` !== item.outputHash) {
          throw new ReverseError('CORRUPT_EVIDENCE', `evidence hash mismatch: ${item.id}`)
        }
      } catch (error) {
        if (error instanceof ReverseError) throw error
        throw new ReverseError('CORRUPT_EVIDENCE', `evidence content is unreadable: ${item.id}`)
      }
    }
    return new ReverseStore(runId, root, state, events)
  }

  get state(): ReverseState { return this.stateValue }
  get events(): readonly ReverseEvent[] { return this.eventsValue }

  private async withLock<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.chain
    let release!: () => void
    this.chain = new Promise<void>(resolvePromise => { release = resolvePromise })
    await previous.catch(() => undefined)
    try { return await run() } finally { release() }
  }

  private async append(kind: ReverseEventKind, payload: Record<string, unknown>, actor: string, cell?: string): Promise<ReverseEvent> {
    return this.withLock(() => this.appendUnlocked(kind, payload, actor, cell))
  }

  private async appendUnlocked(kind: ReverseEventKind, payload: Record<string, unknown>, actor: string, cell?: string): Promise<ReverseEvent> {
    const base = {
      v: 2 as const, seq: this.stateValue.seq + 1, time: new Date().toISOString(), runId: this.runId,
      ...(cell === undefined ? {} : { cell }), actor, kind, payload, prev: this.stateValue.lastHash,
    }
    const event: ReverseEvent = { ...base, hash: eventHash(base) }
    const line = JSON.stringify(event) + '\n'
    await appendFile(this.eventsPath, line, { encoding: 'utf8', mode: PRIVATE_FILE_MODE })
    if (cell !== undefined) await appendFile(join(this.root, 'cells', `${safeSegment(cell)}.jsonl`), line, { encoding: 'utf8', mode: PRIVATE_FILE_MODE })
    if (kind === 'claim' || kind === 'release') await appendFile(join(this.root, 'claims.jsonl'), line, { encoding: 'utf8', mode: PRIVATE_FILE_MODE })
    if (kind === 'lease') await appendFile(join(this.root, 'leases.jsonl'), line, { encoding: 'utf8', mode: PRIVATE_FILE_MODE })
    if (kind === 'denied' || kind === 'handoff' || kind === 'watchdog' || kind === 'stop') await appendFile(join(this.root, 'audit.jsonl'), line, { encoding: 'utf8', mode: PRIVATE_FILE_MODE })
    this.eventsValue.push(event)
    this.stateValue = foldReverseEvent(this.stateValue, event)
    return event
  }

  async init(input: ReverseInitInput, actor: string): Promise<ReverseState> {
    return this.withLock(async () => {
      if (this.stateValue.goal !== undefined) throw new ReverseError('ALREADY_INITIALIZED', 'this run already has a goal')
      if ((input.goal ?? '').trim().length === 0) throw new ReverseError('INVALID_INPUT', 'goal must not be empty')
      if ((input.authorization ?? '').trim().length === 0) throw new ReverseError('SCOPE_REQUIRED', 'init needs an explicit authorization reference')
      const goal = goalFromTemplate(input)
      const budget = normalizeBudget(input.budget)
      const scope: ReverseScope = {
        authorization: input.authorization,
        roots: (input.roots ?? []).map(root => resolve(root)),
        resources: input.resources ?? [],
        deny: (input.deny ?? []).map(root => resolve(root)),
        permissions: normalizeReversePermissions(input.permissions),
      }
      const artifacts: ReverseNode[] = []
      for (const artifact of input.artifacts ?? []) {
        const artifactPath = typeof artifact.attrs?.path === 'string' ? artifact.attrs.path : typeof artifact.path === 'string' ? artifact.path : undefined
        if (artifactPath !== undefined) assertPathScope(scope, artifactPath)
        artifacts.push(await indexArtifact(artifact, 'root'))
      }
      await this.appendUnlocked('goal', { goal }, actor)
      await this.appendUnlocked('scope', { scope }, actor)
      if (budget !== undefined) await this.appendUnlocked('budget', { budget }, actor)
      const rootCell: ReverseNode = { id: cellId('root'), kind: 'Cell', key: 'root', label: 'root cell', status: 'open', attrs: { cell: 'root' }, evidenceIds: [], revision: 1 }
      await this.appendUnlocked('node', { node: rootCell }, actor, 'root')
      const steward: ReverseMember = { actor, plane: 'steward', cell: 'root', boundAt: new Date().toISOString() }
      await this.appendUnlocked('member', { member: steward }, actor)
      for (const node of artifacts) await this.appendUnlocked('node', { node }, actor, 'root')
      return this.stateValue
    })
  }

  async bindMember(actor: string, plane: ReversePlane, parentActor?: string, requestedCell?: string): Promise<ReverseMember> {
    return this.withLock(async () => {
      const existing = this.stateValue.members[actor]
      let rebindBeforeWork = false
      if (existing !== undefined) {
        if (existing.plane !== plane) throw new ReverseError('PLANE_CHANGED', `actor is already bound as ${existing.plane}`)
        const hasClaimHistory = Object.values(this.stateValue.claims).some(claim => claim.actor === actor)
        const mayCorrectCell = plane === 'cell' && !hasClaimHistory && requestedCell !== undefined && requestedCell !== existing.cell
        if (mayCorrectCell) {
          const target = this.stateValue.nodes[cellId(requestedCell)]
          if (target === undefined || target.kind !== 'Cell' || target.status !== 'open') {
            throw new ReverseError('CELL_NOT_OPEN', `cell ${requestedCell} does not exist or is not open`)
          }
        }
        this.assertCellOpen(existing.cell)
        if (existing.releasedAt === undefined) {
          if (requestedCell === undefined || requestedCell === existing.cell) return existing
          if (mayCorrectCell) {
            // A first frontier call without `cell` defaults to root. Let a Cell
            // correct that implicit choice until it actually claims work.
            rebindBeforeWork = true
          } else {
            assertSameCell(existing.cell, requestedCell)
          }
        } else if (requestedCell !== undefined && requestedCell !== existing.cell) {
          if (mayCorrectCell) rebindBeforeWork = true
          else assertSameCell(existing.cell, requestedCell)
        }
      }
      let cell = existing?.cell ?? 'root'
      if (existing === undefined) {
        if (plane === 'cell') {
          cell = requestedCell ?? 'root'
          const target = this.stateValue.nodes[cellId(cell)]
          if (target === undefined || target.kind !== 'Cell' || target.status !== 'open') {
            throw new ReverseError('CELL_NOT_OPEN', `cell ${cell} does not exist or is not open`)
          }
        } else if (plane === 'worker' || plane === 'subworker') {
          const parent = parentActor === undefined ? undefined : this.stateValue.members[parentActor]
          if (parent === undefined) throw new ReverseError('CELL_UNKNOWN', 'parent must bind to a Cell before spawning a worker')
          cell = parent.cell
          this.assertCellOpen(cell)
        }
      }
      if (rebindBeforeWork && requestedCell !== undefined) cell = requestedCell
      const members = Object.values(this.stateValue.members)
      const activeMembers = members.filter((item) => {
        if (item.releasedAt !== undefined) return false
        try { return this.stateValue.nodes[cellId(item.cell)]?.status === 'open' } catch { return true }
      })
      const competingMembers = activeMembers.filter(item => !rebindBeforeWork || item.actor !== actor)
      if (plane === 'cell') {
        const cells = new Set(competingMembers.filter(item => item.plane === 'cell' && item.cell !== 'root').map(item => item.cell))
        if (!cells.has(cell) && cells.size >= 3) throw new ReverseError('CELL_LIMIT', 'at most three Cells may be active in one run')
      }
      const maxAgents = this.stateValue.budget?.maxAgents
      if (plane !== 'steward' && maxAgents !== undefined && competingMembers.filter(item => item.plane !== 'steward').length >= maxAgents) {
        const holders = competingMembers.filter(item => item.plane !== 'steward').map(item => `${item.actor}@${item.cell}`).join(', ')
        throw new ReverseError('AGENT_BUDGET', `maxAgents=${maxAgents} reached by ${holders}; inspect activeMembers with reverse_board {action:"watchdog"}, release an idle agent via reverse_board {action:"member", operation:"release", targetActor} or close a Cell before binding another`)
      }
      const effectiveParent = existing?.parentActor ?? parentActor
      const member: ReverseMember = {
        actor,
        plane,
        cell,
        ...(effectiveParent === undefined ? {} : { parentActor: effectiveParent }),
        boundAt: existing?.boundAt ?? new Date().toISOString(),
      }
      await this.appendUnlocked('member', { member }, actor, cell)
      return member
    })
  }

  /**
   * Mark a bound non-steward member as released so finished short-lived actors
   * return their `maxAgents` slot without closing the whole Cell.
   */
  async releaseMember(requester: string, targetActor?: string): Promise<ReverseMember> {
    return this.withLock(async () => {
      const targetId = targetActor !== undefined && targetActor.trim().length > 0 ? targetActor.trim() : requester
      const target = this.stateValue.members[targetId]
      if (target === undefined) throw new ReverseError('MEMBER_NOT_FOUND', `member ${targetId} is not bound in this run`)
      if (target.plane === 'steward') throw new ReverseError('PLANE_DENIED', 'the steward member cannot be released')
      if (requester !== targetId) {
        const caller = this.stateValue.members[requester]
        if (caller === undefined) throw new ReverseError('PLANE_DENIED', 'only steward, the same Cell, or the member itself may release a member')
        if (caller.plane === 'cell') {
          assertSameCell(caller.cell, target.cell)
        } else if (caller.plane !== 'steward') {
          throw new ReverseError('PLANE_DENIED', `the ${caller.plane} plane cannot release another member`)
        }
      }
      if (target.releasedAt !== undefined) return target
      const now = Date.now()
      const hasClaim = Object.values(this.stateValue.claims).some(claim => claim.actor === targetId && claim.status === 'active' && claim.expiresAt > now)
      if (hasClaim) throw new ReverseError('MEMBER_BUSY', `member ${targetId} still holds an active claim; release it before releasing the member`)
      const hasLease = Object.values(this.stateValue.leases).some(lease => lease.actor === targetId && lease.status === 'active' && lease.expiresAt > now)
      if (hasLease) throw new ReverseError('MEMBER_BUSY', `member ${targetId} still holds an active lease; release it before releasing the member`)
      const released: ReverseMember = { ...target, releasedAt: new Date(now).toISOString() }
      await this.appendUnlocked('member', { member: released }, requester, target.cell)
      return released
    })
  }

  private cellFor(actor: string): string { return this.stateValue.members[actor]?.cell ?? 'root' }

  private assertRouteClaim(route: ReverseRouteContract, actor: string, cell: string, now: number): void {
    assertRouteAuthorization(this.stateValue.scope, route)
    for (const resource of route.resources ?? []) {
      const lease = this.stateValue.leases[resource]
      if (lease === undefined || lease.actor !== actor || lease.cell !== cell || lease.status !== 'active' || lease.expiresAt <= now) {
        throw new ReverseError('ROUTE_LEASE_REQUIRED', `route requires an active ${resource} lease held by ${actor} in ${cell}`)
      }
    }
  }

  frontier(options: FrontierOptions = {}): ReverseAction[] { return computeFrontier(this.stateValue, options) }

  frontierView(options: FrontierOptions = {}): FrontierView {
    if (options.cell !== undefined) this.assertCellOpen(options.cell)
    const now = options.now ?? Date.now()
    const projected = computeFrontier(this.stateValue, { ...options, limit: 1000, eliteCap: 1000, excludeClaimed: false })
    const actionIds = new Set(projected.map(action => action.actionId))
    const activeClaims = Object.values(this.stateValue.claims)
      .filter(claim => actionIds.has(claim.actionId) && claim.status === 'active' && claim.expiresAt > now)
    const claimable = this.withDiversityReserve(computeFrontier(this.stateValue, { ...options, limit: 1000, excludeClaimed: true, now }))
    const limit = Math.max(1, Math.min(1000, Math.trunc(options.limit ?? 20)))
    return {
      actions: claimable.slice(0, limit),
      available: claimable.length,
      activeClaims,
      criteria: this.stateValue.goal?.criteria ?? [],
    }
  }

  async claim(actionId: string | undefined, actor: string, ttlSeconds = 900, operation: ClaimOperation = 'acquire', token?: string,
    filters: Pick<FrontierOptions, 'posture' | 'island'> = {}): Promise<ReverseClaim> {
    return this.withLock(async () => {
      const cell = this.cellFor(actor)
      const now = Date.now()
      if (operation === 'renew' || operation === 'release') {
        if (actionId === undefined) {
          const held = Object.values(this.stateValue.claims).filter(claim => claim.actor === actor && claim.token === token)
          if (held.length === 1) actionId = held[0]!.actionId
        }
        if (actionId === undefined) throw new ReverseError('INVALID_INPUT', `${operation} needs actionId or claimToken`)
        const existing = this.stateValue.claims[actionId]
        if (existing === undefined || existing.token !== token || existing.actor !== actor) throw new ReverseError('CLAIM_NOT_HELD', 'claim token does not match this actor/action')
        if (operation === 'release' && existing.status === 'released') throw new ReverseError('CLAIM_NOT_HELD', 'claim is already released')
        if (operation === 'renew') {
          this.assertNewWork('renew a claim')
          if (existing.deadlineAt !== undefined && existing.deadlineAt <= now) throw new ReverseError('TIMEBOX_EXPIRED', 'the route timebox expired; release or hand off instead of renewing')
          if (existing.status !== 'active' || existing.expiresAt <= now) throw new ReverseError('CLAIM_EXPIRED', 'expired claims must be reacquired, not renewed')
        }
        const runDeadline = this.runDeadlineAt()
        const deadlineAt = existing.deadlineAt ?? runDeadline
        const claim: ReverseClaim = operation === 'renew'
          ? { ...existing, expiresAt: Math.min(now + this.ttl(ttlSeconds), deadlineAt ?? Number.POSITIVE_INFINITY), ...(deadlineAt === undefined ? {} : { deadlineAt }) }
          : { ...existing, status: 'released' }
        await this.appendUnlocked(operation === 'release' ? 'release' : 'claim', { claim, operation }, actor, cell)
        return claim
      }
      this.assertCellOpen(cell)
      this.assertNewWork('claim an action')
      const maxActions = this.stateValue.budget?.maxActions
      const usedActions = this.actionsUsed()
      if (maxActions !== undefined && usedActions >= maxActions) throw new ReverseError('BUDGET_EXHAUSTED', `maxActions=${maxActions} reached`)
      let targetId = actionId
      let action: ReverseAction | undefined
      if (operation === 'next') {
        const candidates = this.withDiversityReserve(computeFrontier(this.stateValue, {
          ...filters, cell, limit: 1000, excludeClaimed: true, now,
        }))
        action = candidates.find((item) => {
          const finding = this.stateValue.nodes[item.targetId]
          return item.actionType !== 'verify' || finding?.attrs.producedBy !== actor
        })
        if (action === undefined) {
          throw new ReverseError('NO_ACTION', 'no unclaimed action is available; do not poll or wait for a TTL, stop or hand off')
        }
        targetId = action.actionId
      } else {
        if (targetId === undefined) throw new ReverseError('INVALID_INPUT', `${operation} needs actionId`)
        action = computeFrontier(this.stateValue, { cell, limit: 1000, eliteCap: 1000 }).find(item => item.actionId === targetId)
      }
      if (action === undefined) throw new ReverseError('ACTION_NOT_FOUND', `action is not in the frontier for cell ${cell}`)
      this.assertRouteClaim(action.route, actor, cell, now)
      if (action.actionType === 'verify') {
        const finding = this.stateValue.nodes[action.targetId]
        if (finding?.attrs.producedBy === actor) throw new ReverseError('VERIFIER_INDEPENDENCE', 'the producer cannot claim verification of its own finding')
      }
      const existing = this.stateValue.claims[targetId!]
      if (existing?.status === 'active' && existing.expiresAt > now) {
        throw new ReverseError('CLAIM_CONFLICT', `held by ${existing.actor} until ${new Date(existing.expiresAt).toISOString()}; do not wait for expiry, refresh frontier and choose an unclaimed action, or stop/handoff`)
      }
      if (operation !== 'next') {
        const claimable = computeFrontier(this.stateValue, { cell, limit: 1000, excludeClaimed: true, now })
        const reserved = this.withDiversityReserve(claimable)
        if (reserved.length < claimable.length && !reserved.some(item => item.actionId === targetId)) {
          throw new ReverseError('DIVERSITY_RESERVE', 'the remaining action budget is reserved for an unexplored route; claim one of those routes or stop')
        }
      }
      const fencing = (existing?.fencing ?? 0) + 1
      const routeDeadline = now + action.route.timeboxSeconds * 1000
      // The run deadline stops new claims and renewals; an already-running attempt may
      // still persist its result until its own route timebox or TTL.
      const deadlineAt = routeDeadline
      const claim: ReverseClaim = {
        actionId: targetId!, actor, cell, fencing, expiresAt: Math.min(now + this.ttl(ttlSeconds), deadlineAt), createdAt: now,
        status: 'active', token: `claim:${targetId}:${fencing}:${actor}`,
        routeId: action.routeId,
        actionType: action.actionType,
        targetId: action.targetId,
        deadlineAt,
      }
      await this.appendUnlocked('claim', { claim, operation: operation === 'next' ? 'acquire' : operation, routeId: action.routeId }, actor, cell)
      return claim
    })
  }

  async claimNext(actor: string, ttlSeconds = 900, filters: Pick<FrontierOptions, 'posture' | 'island'> = {}): Promise<ReverseClaim> {
    return this.claim(undefined, actor, ttlSeconds, 'next', undefined, filters)
  }

  /** Steward-only recovery: retire active claims whose TTL already elapsed. */
  async expireClaims(actor: string): Promise<ReverseClaim[]> {
    return this.withLock(async () => {
      const now = Date.now()
      const expired = Object.values(this.stateValue.claims)
        .filter(claim => claim.status === 'active' && claim.expiresAt <= now)
      for (const claim of expired) {
        await this.appendUnlocked('release', { claim: { ...claim, status: 'expired' }, operation: 'expire' }, actor, claim.cell)
      }
      return expired.map(claim => ({ ...claim, status: 'expired' as const }))
    })
  }

  private ttl(seconds: number): number {
    const safe = Number.isFinite(seconds) ? Math.trunc(seconds) : 900
    return Math.max(10, Math.min(86_400, safe)) * 1000
  }

  private runDeadlineAt(): number | undefined {
    const deadline = this.stateValue.budget?.deadline
    if (deadline === undefined) return undefined
    const parsed = Date.parse(deadline)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  private actionsUsed(): number {
    return Object.values(this.stateValue.routes).reduce((sum, route) => sum + route.attempts, 0)
  }

  private assertNewWork(operation: string): void {
    if (this.stateValue.stop !== undefined) throw new ReverseError('RUN_STOPPED', `cannot ${operation}: the run is stopped`)
    const deadline = this.runDeadlineAt()
    if (deadline !== undefined && Date.now() >= deadline) throw new ReverseError('DEADLINE_EXCEEDED', `cannot ${operation}: the run deadline has passed`)
  }

  private withDiversityReserve(actions: ReverseAction[]): ReverseAction[] {
    const budget = this.stateValue.budget
    if (budget?.maxActions === undefined) return actions
    const reserve = budget.diversityReserve ?? DEFAULT_DIVERSITY_RESERVE
    const threshold = budget.maxActions - Math.ceil(budget.maxActions * reserve)
    if (this.actionsUsed() < threshold) return actions
    const unexplored = actions.filter(action => (this.stateValue.routes[action.routeId]?.attempts ?? 0) === 0)
    return unexplored.length > 0 ? unexplored : actions
  }

  private activeClaim(token: string, actor: string): ReverseClaim {
    const current = Object.values(this.stateValue.claims).find(item => item.token === token)
    if (current === undefined) {
      const historic = this.eventsValue.map(claimFromEvent).find(claim => claim?.token === token)
      if (historic !== undefined) {
        const latest = this.stateValue.claims[historic.actionId]
        if (latest !== undefined && latest.fencing > historic.fencing) throw new ReverseError('STALE_FENCING', 'a newer fencing token owns this action')
      }
      throw new ReverseError('CLAIM_NOT_HELD', 'claim token does not belong to this run')
    }
    if (current.actor !== actor) throw new ReverseError('CLAIM_NOT_HELD', 'claim belongs to another actor')
    if (current.status !== 'active') throw new ReverseError('CLAIM_NOT_HELD', `claim is ${current.status}`)
    if (current.expiresAt <= Date.now()) throw new ReverseError('CLAIM_EXPIRED', 'claim expired; reacquire it before writing')
    return current
  }

  private assertCellOpen(cell: string): void {
    let node: ReverseNode | undefined
    try { node = this.stateValue.nodes[cellId(cell)] } catch { return }
    if (node !== undefined && node.status !== 'open') throw new ReverseError('CELL_CLOSED', `cell ${cell} is ${node.status}; open a route Cell before doing more work`)
  }

  private assertRouteContractCompatible(contract: ReverseRouteContract): void {
    for (const node of Object.values(this.stateValue.nodes)) {
      if (node.attrs.route === undefined) continue
      let existing: ReverseRouteContract
      try { existing = normalizeRouteContract(node.attrs.route) } catch { continue }
      if (existing.id === contract.id && !routeContractsEqual(existing, contract)) {
        throw new ReverseError('ROUTE_CONTRACT_CONFLICT', `route tuple ${contract.id} already uses a different timebox, attempt budget, artifact or stop condition`)
      }
    }
  }

  private findingTransition(node: ReverseNode, existing: ReverseNode | undefined, actor: string): void {
    this.validateFindingCriteria(node)
    if (existing === undefined) {
      if (node.status !== 'proposed' && node.status !== 'queued') throw new ReverseError('EVIDENCE_REQUIRED', 'a new Finding starts as proposed/queued; use evidence to observe it')
      return
    }
    if (node.status === existing.status) return
    if (node.status === 'observed') throw new ReverseError('USE_EVIDENCE', 'Finding observed status is written by the evidence action')
    if (node.status === 'reproduced') {
      if (existing.status !== 'observed' || existing.evidenceIds.length === 0) throw new ReverseError('EVIDENCE_REQUIRED', 'reproduce requires an observed Finding with evidence')
      return
    }
    if (node.status === 'verified') {
      if (existing.status !== 'reproduced') throw new ReverseError('EVIDENCE_REQUIRED', 'verify requires a reproduced Finding')
      const producer = String(existing.attrs.producedBy ?? '')
      if (producer === actor) throw new ReverseError('VERIFIER_INDEPENDENCE', 'the Finding producer cannot verify it')
      const independent = existing.evidenceIds.some(id => {
        const item = this.stateValue.evidence[id]
        return item?.producer === actor && item.verifier === actor && item.reproduction.length > 0
      })
      if (!independent) throw new ReverseError('VERIFIER_INDEPENDENCE', 'verification needs independent evidence with reproduction steps from this actor')
      return
    }
    if (node.status === 'cancelled') {
      if (existing.status === 'verified') throw new ReverseError('INVALID_TRANSITION', 'a verified Finding cannot be cancelled; supersede it with evidence instead')
      return
    }
    if (node.status === 'superseded') {
      if (node.evidenceIds.length === 0) throw new ReverseError('EVIDENCE_REQUIRED', 'superseding a Finding requires evidence')
      return
    }
    throw new ReverseError('INVALID_TRANSITION', `Finding cannot move from ${existing.status} to ${node.status}`)
  }

  private validateFindingCriteria(node: ReverseNode): void {
    const known = new Set((this.stateValue.goal?.criteria ?? []).map(criterion => criterion.id))
    const validCriteria = [...known].sort().join(', ') || '(none)'
    const ids = node.attrs.criteriaIds
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new ReverseError('CRITERIA_REQUIRED', `a Finding must name at least one Goal criterion in attrs.criteriaIds; valid criteria: ${validCriteria}`)
    }
    for (const id of ids) {
      if (typeof id !== 'string' || !known.has(id)) {
        throw new ReverseError('CRITERIA_UNKNOWN', `Finding criterion ${String(id)} is not part of the Goal; valid criteria: ${validCriteria}`)
      }
    }
  }

  private factTransition(node: ReverseNode, existing: ReverseNode | undefined): void {
    if (existing === undefined) {
      if (node.status !== 'proposed' && node.status !== 'queued') throw new ReverseError('EVIDENCE_REQUIRED', 'a new Fact starts as proposed/queued; attach evidence to observe it')
      return
    }
    if (node.status === existing.status) return
    if (node.status === 'observed') throw new ReverseError('USE_EVIDENCE', 'Fact observed status is written by the evidence action')
    if (node.status !== 'superseded' && node.status !== 'cancelled') throw new ReverseError('INVALID_TRANSITION', `Fact cannot move from ${existing.status} to ${node.status}`)
  }

  private hypothesisTransition(node: ReverseNode, existing: ReverseNode | undefined): void {
    if (existing === undefined) {
      if (node.status !== 'proposed' && node.status !== 'queued') throw new ReverseError('INVALID_TRANSITION', 'a new Hypothesis starts as proposed/queued')
      return
    }
    if (node.status === existing.status) return
    if (node.status === 'running') {
      if (existing.status !== 'proposed' && existing.status !== 'queued') throw new ReverseError('INVALID_TRANSITION', `Hypothesis cannot move from ${existing.status} to running`)
      return
    }
    if (node.status === 'supported' || node.status === 'refuted' || node.status === 'inconclusive') {
      if (existing.status !== 'running') throw new ReverseError('INVALID_TRANSITION', `Hypothesis outcome requires running status, not ${existing.status}`)
      if (node.evidenceIds.length === 0) throw new ReverseError('EVIDENCE_REQUIRED', 'a Hypothesis outcome requires evidence attached to that Hypothesis')
      return
    }
    if (node.status === 'exhausted' || node.status === 'cancelled') {
      if (existing.status === 'supported' || existing.status === 'refuted' || existing.status === 'inconclusive') throw new ReverseError('INVALID_TRANSITION', `a concluded Hypothesis cannot become ${node.status}`)
      return
    }
    throw new ReverseError('INVALID_TRANSITION', `Hypothesis cannot move from ${existing.status} to ${node.status}`)
  }

  private experimentTransition(node: ReverseNode, existing: ReverseNode | undefined): void {
    if (existing === undefined) {
      if (node.status !== 'proposed' && node.status !== 'queued') throw new ReverseError('INVALID_TRANSITION', 'a new Experiment starts as proposed/queued')
      return
    }
    if (node.status === existing.status) return
    if (node.status === 'running') {
      if (existing.status !== 'proposed' && existing.status !== 'queued') throw new ReverseError('INVALID_TRANSITION', `Experiment cannot move from ${existing.status} to running`)
      return
    }
    if (node.status === 'completed') {
      if (existing.status !== 'running') throw new ReverseError('INVALID_TRANSITION', `Experiment completion requires running status, not ${existing.status}`)
      if (node.evidenceIds.length === 0) throw new ReverseError('EVIDENCE_REQUIRED', 'a completed Experiment requires evidence attached to that Experiment')
      const outcome = node.attrs.outcome
      if (outcome !== 'supported' && outcome !== 'refuted' && outcome !== 'inconclusive') {
        throw new ReverseError('OUTCOME_REQUIRED', 'a completed Experiment needs attrs.outcome=supported|refuted|inconclusive')
      }
      return
    }
    if (node.status === 'failed' || node.status === 'cancelled') {
      if (existing.status !== 'running' && existing.status !== 'proposed' && existing.status !== 'queued') throw new ReverseError('INVALID_TRANSITION', `Experiment cannot move from ${existing.status} to ${node.status}`)
      if (node.status === 'failed' && node.evidenceIds.length === 0) throw new ReverseError('EVIDENCE_REQUIRED', 'a failed Experiment requires its failure output as evidence')
      return
    }
    throw new ReverseError('INVALID_TRANSITION', `Experiment cannot move from ${existing.status} to ${node.status}`)
  }

  async record(token: string, actor: string, input: ReverseRecordInput): Promise<ReverseState> {
    return this.withLock(async () => {
      const claim = this.activeClaim(token, actor)
      this.assertCellOpen(claim.cell)
      const cell = claim.cell
      if (input.node === undefined && input.edge === undefined) throw new ReverseError('INVALID_INPUT', 'record needs a node or edge')
      if (input.node !== undefined) {
        const source = input.node
        if (source.kind === 'Cell') throw new ReverseError('CELL_MUTATION', 'use the cell action to open, close or merge Cells')
        const key = source.key ?? source.id ?? source.label ?? ''
        const id = source.id ?? (source.kind === 'Function'
          ? functionId(cell, String(source.attrs?.address ?? ''))
          : source.kind === 'Finding' ? findingId(cell, key)
            : `${source.kind.toLowerCase()}:${cell}:${shortHash(key)}`)
        const existing = this.stateValue.nodes[id]
        if (existing !== undefined && existing.kind !== source.kind) throw new ReverseError('NODE_KIND_MISMATCH', `node ${id} is already ${existing.kind}`)
        if (typeof source.attrs?.path === 'string') assertPathScope(this.stateValue.scope, source.attrs.path)
        if (source.attrs?.cell !== undefined) assertSameCell(cell, String(source.attrs.cell))
        if (existing !== undefined && existing.attrs.cell !== undefined) assertSameCell(cell, String(existing.attrs.cell))
        const status = (source.status ?? existing?.status ?? 'proposed') as ReverseNodeStatus
        if (source.kind === 'Finding' && existing !== undefined) {
          if (source.attrs?.producedBy !== undefined && source.attrs.producedBy !== existing.attrs.producedBy) {
            throw new ReverseError('IDENTITY_IMMUTABLE', 'a Finding producer cannot be rewritten')
          }
          if (source.attrs?.criteriaIds !== undefined && !sameStringArray(source.attrs.criteriaIds, existing.attrs.criteriaIds)
            && (existing.evidenceIds.length > 0 || (existing.status !== 'proposed' && existing.status !== 'queued'))) {
            throw new ReverseError('CRITERIA_IMMUTABLE', 'Finding criteria cannot change after evidence or observation')
          }
          const frozen = existing.evidenceIds.length > 0 || (existing.status !== 'proposed' && existing.status !== 'queued')
          if (frozen && ((source.attrs?.submission !== undefined && source.attrs.submission !== existing.attrs.submission)
            || (source.attrs?.flag !== undefined && source.attrs.flag !== existing.attrs.flag))) {
            throw new ReverseError('SUBMISSION_IMMUTABLE', 'a Finding submission cannot change after evidence or observation')
          }
        }
        const attrs: Record<string, unknown> = { ...(existing?.attrs ?? {}), ...(source.attrs ?? {}), cell }
        if (source.attrs?.route !== undefined) {
          let cellNode: ReverseNode | undefined
          try { cellNode = this.stateValue.nodes[cellId(cell)] } catch { cellNode = undefined }
          if (cellNode?.attrs.route !== undefined) throw new ReverseError('ROUTE_OVERRIDE', 'nodes in a route Cell inherit its contract and cannot override the route')
          const explicit = normalizeRouteContract(source.attrs.route)
          this.assertRouteContractCompatible(explicit)
          attrs.route = explicit
        }
        if (source.evidenceIds !== undefined && source.evidenceIds.length > 0) throw new ReverseError('USE_EVIDENCE', 'evidenceIds are written only by the evidence action')
        if (source.kind === 'Finding' && existing === undefined) attrs.producedBy = actor
        if (source.kind === 'Finding' && existing !== undefined) attrs.producedBy = existing.attrs.producedBy
        const provisional: ReverseNode = {
          id, kind: source.kind, key: source.key ?? existing?.key ?? id,
          label: source.label ?? existing?.label ?? source.key ?? id, status, attrs,
          evidenceIds: existing?.evidenceIds ?? [], revision: (existing?.revision ?? 0) + 1,
        }
        const route = routeForNode(provisional, this.stateValue)
        if (existing !== undefined && typeof existing.attrs.routeId === 'string' && existing.attrs.routeId !== route.id) {
          throw new ReverseError('ROUTE_CHANGED', `node ${id} cannot move from route ${existing.attrs.routeId} to ${route.id}`)
        }
        if (!route.id.startsWith('legacy:')) attrs.route = route
        attrs.routeId = route.id
        const node: ReverseNode = { ...provisional, attrs }
        if (source.kind === 'Finding' && status === 'verified' && (claim.actionType !== 'verify' || claim.targetId !== id)) {
          throw new ReverseError('VERIFY_CLAIM_REQUIRED', 'recording verified requires the active verify action for that Finding')
        }
        if (source.kind === 'Finding') this.findingTransition(node, existing, actor)
        if (source.kind === 'Fact') this.factTransition(node, existing)
        if (source.kind === 'Hypothesis') this.hypothesisTransition(node, existing)
        if (source.kind === 'Experiment') this.experimentTransition(node, existing)
        await this.appendUnlocked('node', { node, routeId: route.id }, actor, cell)
      }
      if (input.edge !== undefined) {
        const edge = input.edge
        if (this.stateValue.nodes[edge.from] === undefined || this.stateValue.nodes[edge.to] === undefined) {
          throw new ReverseError('EDGE_ENDPOINT_MISSING', 'both edge endpoints must already exist')
        }
        assertSameCell(cell, String(this.stateValue.nodes[edge.from]!.attrs.cell ?? 'root'))
        assertSameCell(cell, String(this.stateValue.nodes[edge.to]!.attrs.cell ?? 'root'))
        if (edge.evidenceIds !== undefined && edge.evidenceIds.length > 0) throw new ReverseError('USE_EVIDENCE', 'edge evidenceIds are written only by the evidence action')
        const existingEdge = this.stateValue.edges[edge.id ?? `edge:${shortHash(`${edge.from}|${edge.kind}|${edge.to}`)}`]
        if (existingEdge !== undefined && (existingEdge.from !== edge.from || existingEdge.to !== edge.to || existingEdge.kind !== edge.kind)) {
          throw new ReverseError('EDGE_IMMUTABLE', 'an existing edge id cannot change its endpoints or kind')
        }
        const record: ReverseEdge = {
          id: edge.id ?? `edge:${shortHash(`${edge.from}|${edge.kind}|${edge.to}`)}`,
          from: edge.from, to: edge.to, kind: edge.kind, confidence: edge.confidence ?? existingEdge?.confidence ?? 0.5, evidenceIds: existingEdge?.evidenceIds ?? [],
        }
        await this.appendUnlocked('edge', { edge: record }, actor, cell)
      }
      return this.stateValue
    })
  }

  async evidence(token: string, actor: string, input: ReverseEvidenceInput): Promise<ReverseEvidence> {
    return this.withLock(async () => {
      const claim = this.activeClaim(token, actor)
      this.assertCellOpen(claim.cell)
      const node = this.stateValue.nodes[input.targetId]
      const edge = this.stateValue.edges[input.targetId]
      if (node === undefined && edge === undefined) throw new ReverseError('TARGET_NOT_FOUND', 'evidence must reference an existing node or edge')
      if (node !== undefined) assertSameCell(claim.cell, String(node.attrs.cell ?? 'root'))
      if (node?.kind === 'Finding' && String(node.attrs.producedBy ?? '') !== actor
        && (claim.actionType !== 'verify' || claim.targetId !== node.id)) {
        throw new ReverseError('VERIFY_CLAIM_REQUIRED', 'independent Finding evidence requires the active verify action for that Finding')
      }
      if (edge !== undefined) {
        const from = this.stateValue.nodes[edge.from]
        const to = this.stateValue.nodes[edge.to]
        assertSameCell(claim.cell, String(from?.attrs.cell ?? 'root'))
        assertSameCell(claim.cell, String(to?.attrs.cell ?? 'root'))
      }
      if (!input.tool.trim() || !input.command.trim() || !input.inputHash.trim()) throw new ReverseError('INVALID_INPUT', 'evidence needs tool, command and inputHash')
      if (input.content === undefined && input.rawOutputPath === undefined && !input.outputHash?.trim()) {
        throw new ReverseError('INVALID_INPUT', 'evidence needs outputHash, content or rawOutputPath')
      }
      if (input.artifactPath !== undefined) assertPathScope(this.stateValue.scope, input.artifactPath)
      const content = input.content
      if (content !== undefined && Buffer.byteLength(content, 'utf8') > 4 * 1024 * 1024) throw new ReverseError('EVIDENCE_TOO_LARGE', 'inline evidence content is capped at 4 MiB')
      const provider = optionalEvidenceText(input.provider, 'provider', 128)
      const operation = optionalEvidenceText(input.operation, 'operation', 128)
      const mode = optionalEvidenceEnum(input.mode, REVERSE_EVIDENCE_MODES, 'mode')
      const effect = optionalEvidenceEnum(input.effect, REVERSE_EVIDENCE_EFFECTS, 'effect')
      assertEvidenceAuthorization(this.stateValue.scope, effect)
      const coverage = optionalEvidenceText(input.coverage, 'coverage', 4000)
      const mutation = optionalEvidenceText(input.mutation, 'mutation', 4000)
      const limitations = evidenceLimitations(input.limitations)
      const location = input.location === undefined ? undefined : normalizeReverseLocation(input.location)
      if (node?.kind === 'Artifact' && location !== undefined && typeof node.attrs.sha256 === 'string' && node.attrs.sha256 !== location.artifactSha256) {
        throw new ReverseError('EVIDENCE_ARTIFACT_MISMATCH', 'location artifact hash does not match the target Artifact')
      }
      let rawOutputPath: string | undefined
      let rawOutputHash: string | undefined
      let rawOutputSizeBytes: number | undefined
      if (input.rawOutputPath !== undefined) {
        assertPathScope(this.stateValue.scope, input.rawOutputPath)
        rawOutputPath = resolve(input.rawOutputPath)
        const info = await stat(rawOutputPath)
        if (!info.isFile()) throw new ReverseError('INVALID_INPUT', 'rawOutputPath must name a file')
        rawOutputHash = `sha256:${await hashArtifactFile(rawOutputPath)}`
        rawOutputSizeBytes = info.size
        const digest = (value: string): string => value.trim().toLowerCase().replace(/^sha256:/, '')
        const declaredOutputHash = input.outputHash?.trim()
        if (content === undefined && declaredOutputHash && digest(declaredOutputHash) !== digest(rawOutputHash)) {
          throw new ReverseError('EVIDENCE_HASH_MISMATCH', 'outputHash does not match rawOutputPath content')
        }
      }
      if (content === undefined && rawOutputHash === undefined && !input.outputHash?.trim()) throw new ReverseError('INVALID_INPUT', 'evidence needs outputHash, rawOutputPath or content')
      const enriched = provider !== undefined || operation !== undefined || mode !== undefined || effect !== undefined || coverage !== undefined
        || mutation !== undefined || limitations !== undefined || location !== undefined || rawOutputPath !== undefined
      const identity: unknown[] = [input.targetId, actor, input.tool, input.command, input.inputHash, input.outputHash, content]
      if (enriched) identity.push({ provider, operation, mode, effect, coverage, mutation, limitations, location, rawOutputPath, rawOutputHash })
      const id = `evidence:${shortHash(JSON.stringify(identity))}`
      const duplicate = this.stateValue.evidence[id]
      if (duplicate !== undefined) return duplicate
      let contentPath: string | undefined
      if (content !== undefined) {
        const filename = `${safeSegment(id)}.txt`
        await writeFile(join(this.root, 'evidence', filename), content, { encoding: 'utf8', flag: 'wx', mode: PRIVATE_FILE_MODE }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
        contentPath = `evidence/${filename}`
      }
      const targetKind = node?.kind ?? 'Edge'
      const producer = node?.kind === 'Finding' ? String(node.attrs.producedBy ?? '') : ''
      // Attribute evidence to the target's route, not the claim that carried it: one
      // root planning claim may legitimately create several routes.
      const routeId = node === undefined ? claim.routeId : routeForNode(node, this.stateValue).id
      const item: ReverseEvidence = {
        id, targetId: input.targetId, targetKind, ...(targetKind === 'Finding' ? { findingId: input.targetId } : {}),
        ...(routeId === undefined ? {} : { routeId }), tool: input.tool, command: input.command, toolVersion: input.toolVersion ?? '',
        inputHash: input.inputHash, outputHash: content === undefined ? rawOutputHash ?? input.outputHash! : `sha256:${sha256Hex(content)}`,
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        ...(input.artifactPath === undefined ? {} : { artifactPath: resolve(input.artifactPath) }),
        ...(rawOutputPath === undefined ? {} : { rawOutputPath, rawOutputHash, rawOutputSizeBytes }),
        ...(contentPath === undefined ? {} : { contentPath }),
        sizeBytes: content === undefined ? 0 : Buffer.byteLength(content, 'utf8'), reproduction: input.reproduction ?? [],
        ...(provider === undefined ? {} : { provider }), ...(operation === undefined ? {} : { operation }),
        ...(mode === undefined ? {} : { mode }), ...(effect === undefined ? {} : { effect }),
        ...(location === undefined ? {} : { location }), ...(coverage === undefined ? {} : { coverage }),
        ...(limitations === undefined ? {} : { limitations }), ...(mutation === undefined ? {} : { mutation }),
        producer: actor, ...(targetKind === 'Finding' && producer !== actor ? { verifier: actor } : {}), createdAt: new Date().toISOString(),
      }
      await this.appendUnlocked('evidence', { evidence: item, routeId }, actor, claim.cell)
      return item
    })
  }

  async cell(operation: 'open' | 'close' | 'merge', cell: string, actor: string, targetCell?: string, brief?: string, routeInput?: unknown): Promise<ReverseState> {
    return this.withLock(async () => {
      const member = this.stateValue.members[actor]
      if (member?.plane === 'cell') assertSameCell(member.cell, cell)
      const id = cellId(cell)
      const existing = this.stateValue.nodes[id]
      if (operation === 'open') {
        this.assertNewWork('open a Cell')
      }
      const route = operation === 'open' ? normalizeRouteContract(routeInput) : undefined
      if (route !== undefined) assertRouteAuthorization(this.stateValue.scope, route)
      if (operation === 'open') {
        this.assertRouteContractCompatible(route!)
        if (existing?.status === 'open') throw new ReverseError('CELL_EXISTS', `cell ${cell} is already open`)
        const activeRouteCells = Object.values(this.stateValue.nodes).filter(node => node.kind === 'Cell' && node.status === 'open' && node.key !== 'root').length
        if (activeRouteCells >= 3) throw new ReverseError('CELL_LIMIT', 'at most three route Cells may be active in one run')
        const duplicate = Object.values(this.stateValue.nodes).find(node => node.kind === 'Cell' && node.status === 'open' && node.id !== id && node.attrs.routeId === route?.id)
        if (duplicate !== undefined) throw new ReverseError('ROUTE_DUPLICATE', `route ${route?.id} is already active in ${duplicate.key}`)
      }
      if (operation === 'close') {
        const active = Object.values(this.stateValue.claims).some(claim => claim.cell === cell && claim.status === 'active' && claim.expiresAt > Date.now())
        if (active) throw new ReverseError('CELL_BUSY', 'close requires all active claims to be released or expired')
      }
      if (operation === 'merge') {
        this.assertNewWork('merge a Cell')
        const active = Object.values(this.stateValue.claims).some(claim => claim.cell === cell && claim.status === 'active' && claim.expiresAt > Date.now())
        if (active) throw new ReverseError('CELL_BUSY', 'merge requires all active claims in the source Cell to be released or expired')
        if (targetCell === undefined || targetCell === cell || this.stateValue.nodes[cellId(targetCell)]?.status !== 'open') {
          throw new ReverseError('CELL_NOT_OPEN', 'merge needs a distinct open targetCell')
        }
        await this.appendUnlocked('merge', { from: cell, to: targetCell }, actor, cell)
      }
      const node: ReverseNode = {
        id, kind: 'Cell', key: cell, label: cell,
        status: operation === 'open' ? 'open' : operation === 'merge' ? 'merged' : 'closed',
        attrs: { ...(existing?.attrs ?? {}), cell, ...(route === undefined ? {} : { route, routeId: route.id }), ...(operation === 'merge' ? { mergedInto: targetCell } : {}) },
        evidenceIds: existing?.evidenceIds ?? [], revision: (existing?.revision ?? 0) + 1,
      }
      await this.appendUnlocked('node', { node }, actor, cell)
      const markdown = brief ?? [
        `# Cell ${cell}`, '', `Goal: ${this.stateValue.goal?.text ?? ''}`, `Status: ${node.status}`,
        ...(route === undefined ? [] : [
          `Route: ${route.id}`,
          `Surface: ${route.surface}`,
          `Method: ${route.method}`,
          `Tool family: ${route.toolFamily}`,
          `Expected artifact: ${route.expectedArtifact}`,
          `Stop when: ${route.stopWhen}`,
          `Timebox seconds: ${route.timeboxSeconds}`,
          `Max attempts: ${route.maxAttempts}`,
        ]),
        '',
      ].join('\n')
      await writeFile(join(this.root, 'briefs', `${safeSegment(cell)}.md`), markdown, { encoding: 'utf8', mode: PRIVATE_FILE_MODE })
      return this.stateValue
    })
  }

  async lease(operation: LeaseOperation, resource: string, actor: string, ttlSeconds = 600, token?: string): Promise<ReverseLease> {
    return this.withLock(async () => {
      assertResourceScope(this.stateValue.scope, resource)
      const cell = this.cellFor(actor)
      if (operation !== 'release') this.assertCellOpen(cell)
      const now = Date.now()
      const existing = this.stateValue.leases[resource]
      if (operation === 'acquire') {
        this.assertNewWork('acquire a lease')
        if (existing?.status === 'active' && existing.expiresAt > now) throw new ReverseError('LEASE_BUSY', `held by ${existing.actor} until ${new Date(existing.expiresAt).toISOString()}`)
        const fencing = (existing?.fencing ?? 0) + 1
        const lease: ReverseLease = {
          resource, actor, cell, fencing, expiresAt: Math.min(now + this.ttl(ttlSeconds), this.runDeadlineAt() ?? Number.POSITIVE_INFINITY), createdAt: now, status: 'active',
          token: `lease:${resource}:${fencing}:${actor}`,
        }
        await this.appendUnlocked('lease', { lease, operation }, actor, cell)
        return lease
      }
      if (existing === undefined || existing.token !== token || existing.actor !== actor) throw new ReverseError('LEASE_NOT_HELD', 'resource lease token does not match this actor')
      if (existing.status !== 'active' || existing.expiresAt <= now) throw new ReverseError('LEASE_EXPIRED', 'resource lease expired')
      if (operation === 'renew') this.assertNewWork('renew a lease')
      const lease: ReverseLease = operation === 'renew'
        ? { ...existing, expiresAt: Math.min(now + this.ttl(ttlSeconds), this.runDeadlineAt() ?? Number.POSITIVE_INFINITY) }
        : { ...existing, status: 'released' }
      await this.appendUnlocked('lease', { lease, operation }, actor, cell)
      return lease
    })
  }

  async finish(operation: 'propose' | 'settle', actor: string, findingIds: readonly string[] = [], note = ''): Promise<ReverseFinish> {
    return this.withLock(async () => {
      if (operation === 'propose') {
        if (this.stateValue.stop !== undefined) throw new ReverseError('RUN_STOPPED', 'a stopped run cannot propose finish')
        if (findingIds.length === 0) throw new ReverseError('INVALID_INPUT', 'finish needs at least one finding id')
        for (const id of findingIds) {
          const node = this.stateValue.nodes[id]
          if (node === undefined || node.kind !== 'Finding') throw new ReverseError('FINDING_NOT_FOUND', `no finding ${id}`)
          if (node.status !== 'verified') throw new ReverseError('FINDING_NOT_READY', `finding ${id} is ${node.status}, not verified`)
        }
        const missing = missingRequiredCriteria(this.stateValue, findingIds)
        if (missing.length > 0) throw new ReverseError('ACCEPTANCE_INCOMPLETE', `verified Findings do not cover required criteria: ${missing.join(', ')}`)
        validateJeopardySubmission(this.stateValue, findingIds)
        const finish: ReverseFinish = { status: 'proposed', findingIds, note, proposedSeq: this.stateValue.seq + 1, proposedBy: actor }
        await this.appendUnlocked('finish', { finish }, actor, this.cellFor(actor))
        return finish
      }
      if (this.stateValue.stop !== undefined) throw new ReverseError('RUN_STOPPED', 'a stopped run cannot be settled')
      const current = this.stateValue.finish
      if (current === undefined || current.status !== 'proposed') throw new ReverseError('FINISH_NOT_PROPOSED', `finish is ${current?.status ?? 'absent'}`)
      if (this.stateValue.lastFactSeq > current.proposedSeq) throw new ReverseError('FINISH_INVALIDATED', 'later facts invalidated finish; propose again')
      const missing = missingRequiredCriteria(this.stateValue, current.findingIds)
      if (missing.length > 0) throw new ReverseError('ACCEPTANCE_INCOMPLETE', `verified Findings no longer cover required criteria: ${missing.join(', ')}`)
      validateJeopardySubmission(this.stateValue, current.findingIds)
      const activeClaims = Object.values(this.stateValue.claims)
        .filter(claim => claim.status === 'active' && claim.expiresAt > Date.now())
      if (activeClaims.length > 0) {
        throw new ReverseError('CLAIMS_ACTIVE', `settle needs active claims released or expired: ${activeClaims.map(claim => claim.actionId).join(', ')}`)
      }
      const activeLeases = Object.values(this.stateValue.leases)
        .filter(lease => lease.status === 'active' && lease.expiresAt > Date.now())
      if (activeLeases.length > 0) {
        throw new ReverseError('LEASES_ACTIVE', `settle needs active leases released or expired: ${activeLeases.map(lease => lease.resource).join(', ')}`)
      }
      const finish: ReverseFinish = { ...current, status: 'settled', settledSeq: this.stateValue.seq + 1 }
      await this.appendUnlocked('finish', { finish }, actor)
      return finish
    })
  }

  async stop(reason: ReverseStopReason, actor: string, note = ''): Promise<ReverseStop> {
    return this.withLock(async () => {
      if (this.stateValue.stop !== undefined) throw new ReverseError('ALREADY_STOPPED', 'the run is already stopped')
      if (this.stateValue.finish?.status === 'settled') throw new ReverseError('RUN_SETTLED', 'a settled run cannot be stopped')
      const stop: ReverseStop = {
        status: 'stopped', reason, note, stoppedSeq: this.stateValue.seq + 1, stoppedBy: actor, stoppedAt: new Date().toISOString(),
      }
      await this.appendUnlocked('stop', { stop }, actor)
      return stop
    })
  }

  async requestHandoff(actionId: string, actor: string, note = ''): Promise<ReverseHandoff> {
    return this.withLock(async () => {
      const claim = this.stateValue.claims[actionId]
      if (claim === undefined || claim.status !== 'active') throw new ReverseError('CLAIM_NOT_HELD', 'handoff needs an active claim')
      const handoff: ReverseHandoff = {
        id: `handoff:${shortHash(`${actionId}:${claim.fencing}:${this.stateValue.seq + 1}`)}`,
        actionId, actor: claim.actor, cell: claim.cell, status: 'requested', note,
        factsWritten: [], leases: [], nextStep: '', safeToStop: false, requestedAt: new Date().toISOString(),
      }
      await this.appendUnlocked('handoff', { handoff }, actor, claim.cell)
      return handoff
    })
  }

  async completeHandoff(token: string, actor: string, input: ReverseHandoffInput): Promise<ReverseHandoff> {
    return this.withLock(async () => {
      const claim = Object.values(this.stateValue.claims).find(item => item.token === token)
      if (claim === undefined || claim.actor !== actor) throw new ReverseError('CLAIM_NOT_HELD', 'only the latest claim holder can complete handoff')
      if (claim.status !== 'active') throw new ReverseError('CLAIM_NOT_HELD', 'a released claim cannot complete handoff')
      if (claim.expiresAt <= Date.now()) throw new ReverseError('CLAIM_EXPIRED', 'an expired claim cannot complete handoff; reacquire it first')
      const requested = Object.values(this.stateValue.handoffs).find(item => item.actionId === claim.actionId && item.actor === actor && item.status === 'requested')
      if (requested === undefined) throw new ReverseError('HANDOFF_NOT_REQUESTED', 'completeHandoff needs a pending request')
      const handoff: ReverseHandoff = {
        ...requested, status: 'completed', note: input.note ?? requested.note, factsWritten: input.factsWritten ?? [],
        leases: input.leases ?? [], nextStep: input.nextStep ?? '', safeToStop: input.safeToStop, completedAt: new Date().toISOString(),
      }
      await this.appendUnlocked('handoff', { handoff }, actor, claim.cell)
      await this.appendUnlocked('release', { claim: { ...claim, status: 'released' }, operation: 'release' }, actor, claim.cell)
      return handoff
    })
  }

  /** Steward-only cleanup for a handoff whose holder will never complete it. */
  async cancelHandoff(handoffId: string, actor: string, note = ''): Promise<ReverseHandoff> {
    return this.withLock(async () => {
      const requested = this.stateValue.handoffs[handoffId]
      if (requested === undefined) throw new ReverseError('HANDOFF_NOT_FOUND', 'no handoff with that id')
      if (requested.status !== 'requested') throw new ReverseError('HANDOFF_NOT_PENDING', `handoff is ${requested.status}`)
      const handoff: ReverseHandoff = {
        ...requested,
        status: 'cancelled',
        note: note === '' ? requested.note : note,
        completedAt: new Date().toISOString(),
      }
      await this.appendUnlocked('handoff', { handoff }, actor, requested.cell)
      return handoff
    })
  }

  async watchdog(_actor: string): Promise<{
    watchdog: ReverseWatchdog
    claims: Array<{ actionId: string; actor: string; cell: string; ageSeconds: number; expiresAt: string }>
    expiredClaims: Array<{ actionId: string; actor: string; cell: string; ageSeconds: number; expiresAt: string }>
    activeMembers: Array<{ actor: string; plane: ReversePlane; cell: string; boundAt: string; activeClaims: number; activeLeases: number }>
    handoffs: Array<{ id: string; actionId: string; actor: string; cell: string; requestedAt: string; note: string }>
    stalled: boolean
    secondsSinceProgress: number
    deadlineExceeded: boolean
    budgetExhausted: boolean
  }> {
    return this.withLock(async () => {
      const now = Date.now()
      const progressAt = Date.parse(this.stateValue.progress.lastAt)
      const startedAt = Date.parse(this.eventsValue[0]?.time ?? '')
      const activeClaims = Object.values(this.stateValue.claims)
        .filter(claim => claim.status === 'active' && claim.expiresAt > now)
      const expiredClaims = Object.values(this.stateValue.claims)
        .filter(claim => claim.status === 'active' && claim.expiresAt <= now)
      const claimProgressAt = (claim: ReverseClaim): number => Number.isFinite(progressAt) ? Math.max(claim.createdAt, progressAt) : claim.createdAt
      const stalledClaims = activeClaims.filter(claim => now - claimProgressAt(claim) >= PROGRESS_STALL_AFTER_MS)
      const fallbackProgressAt = Number.isFinite(progressAt) ? progressAt : Number.isFinite(startedAt) ? startedAt : now
      const secondsSinceProgress = activeClaims.length > 0
        ? Math.max(0, Math.floor(Math.max(...activeClaims.map(claim => now - claimProgressAt(claim))) / 1000))
        : Math.max(0, Math.floor((now - fallbackProgressAt) / 1000))
      const stalled = stalledClaims.length > 0
      const watchdog: ReverseWatchdog = { lastProgressSeq: this.stateValue.progress.lastSeq }
      const activeMembers = Object.values(this.stateValue.members)
        .filter(member => member.plane !== 'steward' && member.releasedAt === undefined
          && this.stateValue.nodes[cellId(member.cell)]?.status === 'open')
        .map(member => ({
          actor: member.actor, plane: member.plane, cell: member.cell, boundAt: member.boundAt,
          activeClaims: activeClaims.filter(claim => claim.actor === member.actor).length,
          activeLeases: Object.values(this.stateValue.leases).filter(lease => lease.actor === member.actor && lease.status === 'active' && lease.expiresAt > now).length,
        }))
      return {
        watchdog,
        claims: activeClaims.map(claim => ({
          actionId: claim.actionId, actor: claim.actor, cell: claim.cell,
          ageSeconds: Math.floor((now - claim.createdAt) / 1000), expiresAt: new Date(claim.expiresAt).toISOString(),
        })),
        expiredClaims: expiredClaims.map(claim => ({
          actionId: claim.actionId, actor: claim.actor, cell: claim.cell,
          ageSeconds: Math.floor((now - claim.createdAt) / 1000), expiresAt: new Date(claim.expiresAt).toISOString(),
        })),
        activeMembers,
        handoffs: Object.values(this.stateValue.handoffs)
          .filter(item => item.status === 'requested')
          .map(item => ({
            id: item.id, actionId: item.actionId, actor: item.actor, cell: item.cell,
            requestedAt: item.requestedAt, note: item.note,
          })),
        stalled,
        secondsSinceProgress,
        deadlineExceeded: this.runDeadlineAt() !== undefined && now >= this.runDeadlineAt()!,
        budgetExhausted: this.stateValue.budget?.maxActions !== undefined && this.actionsUsed() >= this.stateValue.budget.maxActions,
      }
    })
  }

  async denied(actor: string, action: string, code: string, message: string): Promise<void> {
    await this.append('denied', { action, code, message }, actor, this.cellFor(actor))
  }

  private routeAccounting(now: number): { elapsed: Map<string, number>, switches: number } {
    const elapsed = new Map<string, number>()
    const current = new Map<string, ReverseClaim>()
    let replay = emptyReverseState(this.runId)
    let switches = 0
    let previousRoute: string | undefined
    const add = (claim: ReverseClaim, until: number): void => {
      if (claim.routeId === undefined) return
      const duration = Math.max(0, until - claim.createdAt)
      elapsed.set(claim.routeId, (elapsed.get(claim.routeId) ?? 0) + duration)
    }
    for (const event of this.eventsValue) {
      const payloadClaim = event.payload.claim as { actionId?: unknown } | undefined
      const actionId = typeof payloadClaim?.actionId === 'string' ? payloadClaim.actionId : undefined
      const eventTime = Date.parse(event.time)
      const before = actionId === undefined ? undefined : current.get(actionId)
      if (actionId !== undefined && before !== undefined && Number.isFinite(eventTime)) {
        if (event.kind === 'release' && before.status === 'active') add(before, Math.min(eventTime, before.expiresAt))
        if (event.kind === 'claim' && event.payload.operation === 'acquire' && before.status === 'active' && before.expiresAt <= eventTime) add(before, before.expiresAt)
      }
      replay = foldReverseEvent(replay, event)
      if (actionId === undefined) continue
      const after = replay.claims[actionId]
      if (after === undefined) continue
      current.set(actionId, after)
      if (event.kind === 'claim' && event.payload.operation === 'acquire' && after.routeId !== undefined) {
        if (previousRoute !== undefined && previousRoute !== after.routeId) switches += 1
        previousRoute = after.routeId
      }
    }
    for (const claim of current.values()) {
      if (claim.status === 'active') add(claim, Math.min(now, claim.expiresAt))
    }
    return { elapsed, switches }
  }

  reportData(): ReverseReport {
    const state = this.stateValue
    const nodes = Object.values(state.nodes)
    const evidence = Object.values(state.evidence)
    const pendingHandoffs = Object.values(state.handoffs).filter(item => item.status === 'requested')
    const openQuestions = nodes.filter(node => node.kind === 'Question' && node.status !== 'closed' && node.status !== 'cancelled')
    const hypotheses = nodes.filter(node => node.kind === 'Hypothesis')
    const experiments = nodes.filter(node => node.kind === 'Experiment')
    const unobservedFacts = nodes.filter(node => node.kind === 'Fact' && node.status !== 'observed' && node.status !== 'superseded' && node.status !== 'cancelled')
    const acceptance = acceptanceCoverage(state)
    const contracts = new Map<string, ReverseRouteContract>()
    for (const node of nodes) {
      const route = routeForNode(node, state)
      contracts.set(route.id, route)
    }
    const now = Date.now()
    const accounting = this.routeAccounting(now)
    const routeStats: ReverseRouteReport[] = Object.entries(state.routes).map(([routeId, stat]) => ({
      routeId,
      ...(contracts.has(routeId) ? { route: contracts.get(routeId) } : {}),
      stat: { ...stat, elapsedMs: accounting.elapsed.get(routeId) ?? 0 },
    }))
    const startedAt = Date.parse(this.eventsValue[0]?.time ?? '')
    const elapsedSeconds = Number.isFinite(startedAt) ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0
    const hours = elapsedSeconds > 0 ? elapsedSeconds / 3600 : 0
    const acquires = this.eventsValue.filter(event => event.kind === 'claim' && event.payload.operation === 'acquire')
    const uniqueActions = new Set(acquires.map(event => String((event.payload.claim as { actionId?: unknown } | undefined)?.actionId ?? '')))
    let replay = emptyReverseState(this.runId)
    let factEvents = 0
    let progressEvents = 0
    for (const event of this.eventsValue) {
      if (event.kind === 'node' || event.kind === 'edge' || event.kind === 'evidence') factEvents += 1
      replay = foldReverseEventCore(replay, event, true)
      if (replay.progress.lastSeq === event.seq) progressEvents += 1
    }
    const metrics: ReverseMetrics = {
      elapsedSeconds,
      independentHypothesesPerHour: hours === 0 ? 0 : new Set(hypotheses.map(node => node.key)).size / hours,
      evidencePerHour: hours === 0 ? 0 : Object.keys(state.evidence).length / hours,
      routeSwitches: accounting.switches,
      repeatedActionRate: acquires.length === 0 ? 0 : (acquires.length - uniqueActions.size) / acquires.length,
      nonProgressFactRate: factEvents === 0 ? 0 : Math.max(0, factEvents - progressEvents) / factEvents,
      evidenceBearingExperiments: experiments.filter(node => node.evidenceIds.length > 0).length,
      verifiedFindings: nodes.filter(node => node.kind === 'Finding' && node.status === 'verified').length,
    }
    const deadline = this.runDeadlineAt()
    const actionsUsed = this.actionsUsed()
    const budgetUse: ReverseBudgetUse = {
      actionsUsed,
      ...(state.budget?.maxActions === undefined ? {} : { actionsRemaining: Math.max(0, state.budget.maxActions - actionsUsed) }),
      agents: Object.values(state.members).filter(member => member.plane !== 'steward' && member.releasedAt === undefined).length,
      ...(state.budget?.deadline === undefined ? {} : { deadline: state.budget.deadline }),
      deadlineExceeded: deadline !== undefined && now >= deadline,
      diversityReserve: state.budget?.diversityReserve ?? DEFAULT_DIVERSITY_RESERVE,
    }
    const residualRisk: string[] = []
    if (nodes.filter(node => node.kind === 'Finding' && node.status === 'verified').length === 0) residualRisk.push('no independently verified findings')
    const unverifiedFindings = nodes.filter(node => node.kind === 'Finding' && (node.status === 'observed' || node.status === 'reproduced')).length
    if (unverifiedFindings > 0) residualRisk.push(`${unverifiedFindings} Finding(s) awaiting reproduce/verify`)
    const missing = acceptance.filter(item => item.criterion.required && !item.covered).map(item => item.criterion.id)
    if (missing.length > 0) residualRisk.push(`required criteria not covered: ${missing.join(', ')}`)
    if (unobservedFacts.length > 0) residualRisk.push(`${unobservedFacts.length} Fact node(s) have no evidence`)
    if (pendingHandoffs.length > 0) residualRisk.push(`${pendingHandoffs.length} pending handoff(s)`)
    if (openQuestions.length > 0) residualRisk.push(`${openQuestions.length} open question(s)`)
    const locationRequired = evidence.filter(item => item.targetKind === 'Function' || item.targetKind === 'Symbol' || item.targetKind === 'Segment')
    const missingLocation = locationRequired.filter(item => item.location === undefined).length
    if (missingLocation > 0) residualRisk.push(`${missingLocation} location-sensitive evidence record(s) have no normalized location`)
    const enriched = evidence.filter(item => item.provider !== undefined || item.mode !== undefined || item.location !== undefined)
    const missingLimitations = enriched.filter(item => item.limitations === undefined || item.limitations.length === 0).length
    if (missingLimitations > 0) residualRisk.push(`${missingLimitations} enriched evidence record(s) have no explicit limitations`)
    const externalOnly = evidence.filter(item => item.contentPath === undefined && item.rawOutputPath === undefined).length
    if (externalOnly > 0) residualRisk.push(`${externalOnly} evidence record(s) retain only an external output hash`)
    const activeClaims = Object.values(state.claims).filter(claim => claim.status === 'active' && claim.expiresAt > Date.now())
    if (activeClaims.length > 0) residualRisk.push(`${activeClaims.length} active claim(s)`)
    const activeLeases = Object.values(state.leases).filter(lease => lease.status === 'active' && lease.expiresAt > Date.now())
    if (activeLeases.length > 0) residualRisk.push(`${activeLeases.length} active lease(s)`)
    if (budgetUse.deadlineExceeded) residualRisk.push('run deadline exceeded')
    if (state.budget?.maxActions !== undefined && actionsUsed >= state.budget.maxActions) residualRisk.push('action budget exhausted')
    for (const item of routeStats) {
      if (item.route !== undefined && item.route.maxAttempts > 0 && item.stat.attempts >= item.route.maxAttempts) residualRisk.push(`route ${item.routeId} exhausted its attempt budget`)
    }
    return {
      runId: this.runId, goal: state.goal, status: state.stop?.status ?? state.finish?.status ?? 'open',
      cells: nodes.filter(node => node.kind === 'Cell'),
      findings: nodes.filter(node => node.kind === 'Finding' && node.status === 'verified'),
      deadEnds: nodes.filter(node => node.kind === 'DeadEnd'), openQuestions,
      evidence,
      evidenceSummary: {
        total: evidence.length,
        withLocation: evidence.filter(item => item.location !== undefined).length,
        retainedOutput: evidence.filter(item => item.contentPath !== undefined || item.rawOutputPath !== undefined).length,
        byProvider: countEvidence(evidence, item => item.provider ?? 'unspecified'),
        byMode: countEvidence(evidence, item => item.mode ?? 'unspecified'),
      },
      hypotheses, experiments, unobservedFacts, acceptance, routeStats,
      ...(state.budget === undefined ? {} : { budget: state.budget }), budgetUse, progress: state.progress,
      ...(state.stop === undefined ? {} : { stop: state.stop }), metrics,
      pendingHandoffs, watchdog: state.watchdog, residualRisk,
    }
  }

  report(format: 'json'): ReverseReport
  report(format?: 'markdown'): string
  report(format: 'markdown' | 'json' = 'markdown'): string | ReverseReport {
    const data = this.reportData()
    if (format === 'json') return data
    return [
      `# Reverse run ${this.runId}`, '', `Goal: ${data.goal?.text ?? '(not initialized)'}`,
      `Acceptance: ${data.goal?.acceptance ?? ''}`, `Engagement: ${data.goal?.engagement ?? 'reverse'}`,
      ...(data.goal?.flagFormat === undefined ? [] : [`Flag format: ${data.goal.flagFormat}`]),
      `State: ${data.status}`, '', '## Cells', ...(data.cells.length === 0 ? ['- none'] : data.cells.map(node => `- ${node.id}: ${node.status}`)),
      '', '## Acceptance coverage', ...(data.acceptance.length === 0 ? ['- none'] : data.acceptance.map(item => `- ${item.criterion.id}: ${item.covered ? 'covered' : 'missing'} (${item.criterion.text})`)),
      '', '## Verified findings', ...(data.findings.length === 0 ? ['- none'] : data.findings.map(node => `- ${node.id}: ${node.label}`)),
      '', '## Hypotheses', ...(data.hypotheses.length === 0 ? ['- none'] : data.hypotheses.map(node => `- ${node.id}: ${node.status} ${node.label}`)),
      '', '## Experiments', ...(data.experiments.length === 0 ? ['- none'] : data.experiments.map(node => `- ${node.id}: ${node.status} ${node.label}`)),
      '', '## Evidence', ...(data.evidence.length === 0 ? ['- none'] : data.evidence.map(item => `- ${item.id} -> ${item.targetId}: ${item.outputHash} (${item.contentPath ?? item.rawOutputPath ?? 'external hash'})`)),
      '', '## Evidence summary', `- total: ${data.evidenceSummary.total}`, `- with normalized location: ${data.evidenceSummary.withLocation}`,
      `- retained output: ${data.evidenceSummary.retainedOutput}`, `- providers: ${JSON.stringify(data.evidenceSummary.byProvider)}`, `- modes: ${JSON.stringify(data.evidenceSummary.byMode)}`,
      '', '## Routes', ...(data.routeStats.length === 0 ? ['- none'] : data.routeStats.map(item => `- ${item.routeId}: attempts=${item.stat.attempts} evidence=${item.stat.evidence} supported=${item.stat.supported} refuted=${item.stat.refuted} inconclusive=${item.stat.inconclusive} verified=${item.stat.successes} elapsedMs=${item.stat.elapsedMs}`)),
      '', '## Budget', `- actions used: ${data.budgetUse.actionsUsed}`, ...(data.budgetUse.actionsRemaining === undefined ? [] : [`- actions remaining: ${data.budgetUse.actionsRemaining}`]), `- agents: ${data.budgetUse.agents}`, `- deadline exceeded: ${data.budgetUse.deadlineExceeded}`, `- diversity reserve: ${data.budgetUse.diversityReserve}`,
      '', '## Metrics', `- elapsed seconds: ${data.metrics.elapsedSeconds}`, `- independent hypotheses/hour: ${data.metrics.independentHypothesesPerHour.toFixed(2)}`, `- evidence/hour: ${data.metrics.evidencePerHour.toFixed(2)}`, `- route switches: ${data.metrics.routeSwitches}`, `- repeated action rate: ${data.metrics.repeatedActionRate.toFixed(3)}`, `- non-progress fact rate: ${data.metrics.nonProgressFactRate.toFixed(3)}`, `- evidence-bearing experiments: ${data.metrics.evidenceBearingExperiments}`,
      ...(data.stop === undefined ? [] : ['', '## Stop', `- reason: ${data.stop.reason}`, `- note: ${data.stop.note}`, `- stopped by: ${data.stop.stoppedBy}`]),
      '', '## Dead ends', ...(data.deadEnds.length === 0 ? ['- none'] : data.deadEnds.map(node => `- ${node.id}: ${node.label}`)),
      '', '## Open questions', ...(data.openQuestions.length === 0 ? ['- none'] : data.openQuestions.map(node => `- ${node.id}: ${node.label}`)),
      '', '## Residual risk', ...(data.residualRisk.length === 0 ? ['- none'] : data.residualRisk.map(item => `- ${item}`)), '',
    ].join('\n')
  }

  audit(limit = 50): ReverseEvent[] {
    return this.eventsValue.slice(-Math.max(1, Math.min(1000, Math.trunc(limit))))
  }
}

const registry = new Map<string, Promise<ReverseStore>>()

export function openReverseStore(runId: string, baseDir?: string): Promise<ReverseStore> {
  const root = resolve(baseDir ?? join(dshHome(), 'reverse'), safeSegment(runId))
  const existing = registry.get(root)
  if (existing !== undefined) return existing
  const opened = ReverseStore.open(runId, baseDir).catch(error => { registry.delete(root); throw error })
  registry.set(root, opened)
  return opened
}

export function clearReverseStoreRegistry(): void { registry.clear() }

export async function reverseRunExists(runId: string, baseDir?: string): Promise<boolean> {
  try {
    await access(join(baseDir ?? join(dshHome(), 'reverse'), safeSegment(runId), 'graph.jsonl'))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Locate the owning run and plane for a previously bound actor when host session
 * lookup cannot walk past an unloaded parent session after a restart.
 */
export async function findReverseRunByMember(
  actor: string,
  baseDir?: string,
): Promise<{ readonly runId: string; readonly plane: ReversePlane } | undefined> {
  if (actor.length === 0) return undefined
  const expectedBase = baseDir === undefined ? undefined : resolve(baseDir)
  for (const [root, pending] of registry.entries()) {
    if (expectedBase !== undefined && !root.startsWith(expectedBase + sep)) continue
    try {
      const store = await pending
      const member = store.state.members[actor]
      if (member !== undefined) return { runId: store.runId, plane: member.plane }
    } catch {
      // Ignore failed store handles while scanning active runs.
    }
  }
  const rootDir = baseDir ?? join(dshHome(), 'reverse')
  let entries: string[]
  try {
    entries = await readdir(rootDir)
  } catch {
    return undefined
  }
  const needle = JSON.stringify(actor)
  for (const entry of entries.slice(0, MAX_MEMBER_LOOKUP_DIRS)) {
    const graphPath = join(rootDir, entry, 'graph.jsonl')
    let raw: string
    try {
      raw = await readFile(graphPath, 'utf8')
    } catch {
      continue
    }
    if (!raw.includes(needle)) continue
    let matched: { readonly runId: string; readonly plane: ReversePlane } | undefined
    for (const line of raw.split('\n')) {
      if (!line.includes('"member"') || !line.includes(needle)) continue
      try {
        const event = JSON.parse(line) as { kind?: unknown; runId?: unknown; payload?: { member?: { actor?: unknown; plane?: unknown } } }
        if (event.kind !== 'member') continue
        const member = event.payload?.member
        if (member?.actor !== actor) continue
        const plane = member.plane
        if (plane === 'steward' || plane === 'cell' || plane === 'worker' || plane === 'subworker') {
          const runId = typeof event.runId === 'string' && event.runId.length > 0 ? event.runId : decodeURIComponent(entry)
          matched = { runId, plane }
        }
      } catch {
        // Skip malformed lines; full store validation runs on open().
      }
    }
    if (matched !== undefined) return matched
  }
  return undefined
}
