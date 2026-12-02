/** Append-only reverse graph, claims, evidence and recovery protocols. @module */
import { appendFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

import { computeFrontier, type FrontierOptions } from './frontier.ts'
import { actionId as makeActionId, cellId, findingId, functionId, sha256Hex, shortHash } from './ids.ts'
import { indexArtifact, type ArtifactIndexInput } from './indexer.ts'
import { assertPathScope, assertResourceScope, assertSameCell } from './policy.ts'
import { goalFromTemplate } from './templates.ts'
import {
  emptyReverseState, ReverseError,
  type ReverseAction, type ReverseBudget, type ReverseClaim, type ReverseEdge, type ReverseEvent,
  type ReverseEventKind, type ReverseEvidence, type ReverseFinish, type ReverseHandoff,
  type ReverseLease, type ReverseMember, type ReverseNode, type ReverseNodeKind,
  type ReverseNodeStatus, type ReversePlane, type ReverseReport, type ReverseScope,
  type ReverseState, type ReverseWatchdog,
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
  readonly artifacts?: readonly ReverseArtifactInput[]
  readonly budget?: ReverseBudget
}

export interface ReverseRecordInput {
  readonly node?: Partial<ReverseNode> & { readonly id?: string; readonly kind: ReverseNodeKind }
  readonly edge?: Partial<ReverseEdge> & { readonly from: string; readonly to: string; readonly kind: string }
}

export interface ReverseEvidenceInput {
  readonly findingId: string
  readonly tool: string
  readonly command: string
  readonly toolVersion?: string
  readonly inputHash: string
  readonly outputHash?: string
  readonly offset?: string
  readonly artifactPath?: string
  readonly content?: string
  readonly reproduction?: readonly string[]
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

const CLAIM_HANDOFF_AFTER_MS = 10 * 60_000

interface FrontierView {
  readonly actions: ReverseAction[]
  readonly available: number
  readonly activeClaims: ReverseClaim[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function dshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

function safeSegment(value: string): string {
  const text = value.trim()
  if (text.length === 0) throw new ReverseError('NO_SESSION', 'id must not be empty')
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
    await writeFile(path, body, { encoding: 'utf8', flag: 'wx' })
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
  await writeFile(path, body, { encoding: 'utf8', flag: 'wx' })
}

/** Fold one event into state; this pure function is the rebuild contract. */
export function foldReverseEvent(state: ReverseState, event: ReverseEvent): ReverseState {
  let next: ReverseState = { ...state, seq: event.seq, lastHash: event.hash }
  const payload = event.payload
  if (event.kind === 'node' || event.kind === 'edge' || event.kind === 'evidence') next = { ...next, lastFactSeq: event.seq }
  if (event.kind === 'goal' && isRecord(payload.goal)) next = { ...next, goal: payload.goal as unknown as ReverseState['goal'] }
  else if (event.kind === 'scope' && isRecord(payload.scope)) next = { ...next, scope: payload.scope as unknown as ReverseScope }
  else if (event.kind === 'budget' && isRecord(payload.budget)) next = { ...next, budget: payload.budget as unknown as ReverseBudget }
  else if (event.kind === 'node' && isRecord(payload.node) && typeof payload.node.id === 'string') {
    const node = payload.node as unknown as ReverseNode
    next = { ...next, nodes: { ...next.nodes, [node.id]: node } }
    if (node.kind === 'Finding' && node.status === 'verified') {
      const routeId = makeActionId('verify', node.id, { nodeId: node.id })
      const old = next.routes[routeId] ?? { attempts: 0, successes: 0 }
      next = { ...next, routes: { ...next.routes, [routeId]: { ...old, successes: old.successes + 1 } } }
    }
  } else if (event.kind === 'edge' && isRecord(payload.edge) && typeof payload.edge.id === 'string') {
    const edge = payload.edge as unknown as ReverseEdge
    next = { ...next, edges: { ...next.edges, [edge.id]: edge } }
  } else if ((event.kind === 'claim' || event.kind === 'release') && isRecord(payload.claim) && typeof payload.claim.actionId === 'string') {
    const claim = payload.claim as unknown as ReverseClaim
    next = { ...next, claims: { ...next.claims, [claim.actionId]: claim } }
    if (event.kind === 'claim' && payload.operation === 'acquire') {
      const old = next.routes[claim.actionId] ?? { attempts: 0, successes: 0 }
      next = { ...next, routes: { ...next.routes, [claim.actionId]: { ...old, attempts: old.attempts + 1 } } }
    }
  } else if (event.kind === 'lease' && isRecord(payload.lease) && typeof payload.lease.resource === 'string') {
    const lease = payload.lease as unknown as ReverseLease
    next = { ...next, leases: { ...next.leases, [lease.resource]: lease } }
  } else if (event.kind === 'member' && isRecord(payload.member) && typeof payload.member.actor === 'string') {
    const member = payload.member as unknown as ReverseMember
    next = { ...next, members: { ...next.members, [member.actor]: member } }
  } else if (event.kind === 'handoff' && isRecord(payload.handoff) && typeof payload.handoff.id === 'string') {
    const handoff = payload.handoff as unknown as ReverseHandoff
    next = { ...next, handoffs: { ...next.handoffs, [handoff.id]: handoff } }
  } else if (event.kind === 'watchdog' && isRecord(payload.watchdog)) {
    next = { ...next, watchdog: payload.watchdog as unknown as ReverseWatchdog }
  } else if (event.kind === 'evidence' && isRecord(payload.evidence) && typeof payload.evidence.id === 'string') {
    const item = payload.evidence as unknown as ReverseEvidence
    const finding = next.nodes[item.findingId]
    const nodes = finding === undefined ? next.nodes : {
      ...next.nodes,
      [item.findingId]: {
        ...finding,
        evidenceIds: finding.evidenceIds.includes(item.id) ? finding.evidenceIds : [...finding.evidenceIds, item.id],
        status: finding.status === 'proposed' || finding.status === 'queued' ? 'observed' : finding.status,
      },
    }
    next = { ...next, nodes, evidence: { ...next.evidence, [item.id]: item } }
  } else if (event.kind === 'finish' && isRecord(payload.finish)) {
    next = { ...next, finish: payload.finish as unknown as ReverseFinish }
  } else if (event.kind === 'merge') {
    const from = String(payload.from ?? '')
    const to = String(payload.to ?? '')
    if (from && to) {
      const nodes = Object.fromEntries(Object.entries(next.nodes).map(([id, node]) => [id, String(node.attrs.cell ?? 'root') === from
        ? { ...node, attrs: { ...node.attrs, cell: to }, revision: node.revision + 1 }
        : node]))
      next = { ...next, nodes }
    }
  }
  if (next.finish?.status === 'proposed' && event.seq > next.finish.proposedSeq
    && (event.kind === 'node' || event.kind === 'edge' || event.kind === 'evidence')) {
    next = { ...next, finish: { ...next.finish, status: 'invalidated' } }
  }
  return next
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
    await Promise.all(['cells', 'evidence', 'briefs'].map(dir => mkdir(join(root, dir), { recursive: true })))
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
      if (event.v !== 1 || typeof event.seq !== 'number' || event.seq !== events.length + 1) {
        throw new ReverseError('CORRUPT_GRAPH', `invalid event sequence at line ${events.length + 1}`)
      }
      const { hash: _hash, ...unsigned } = event
      if (event.hash !== eventHash(unsigned) || event.prev !== state.lastHash) {
        throw new ReverseError('CORRUPT_GRAPH', `hash-chain mismatch at event ${event.seq}`)
      }
      state = foldReverseEvent(state, event)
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
      v: 1 as const, seq: this.stateValue.seq + 1, time: new Date().toISOString(), runId: this.runId,
      ...(cell === undefined ? {} : { cell }), actor, kind, payload, prev: this.stateValue.lastHash,
    }
    const event: ReverseEvent = { ...base, hash: eventHash(base) }
    const line = JSON.stringify(event) + '\n'
    await appendFile(this.eventsPath, line, 'utf8')
    if (cell !== undefined) await appendFile(join(this.root, 'cells', `${safeSegment(cell)}.jsonl`), line, 'utf8')
    if (kind === 'claim' || kind === 'release') await appendFile(join(this.root, 'claims.jsonl'), line, 'utf8')
    if (kind === 'lease') await appendFile(join(this.root, 'leases.jsonl'), line, 'utf8')
    if (kind === 'denied' || kind === 'handoff' || kind === 'watchdog') await appendFile(join(this.root, 'audit.jsonl'), line, 'utf8')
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
      const scope: ReverseScope = {
        authorization: input.authorization,
        roots: (input.roots ?? []).map(root => resolve(root)),
        resources: input.resources ?? [],
        deny: (input.deny ?? []).map(root => resolve(root)),
      }
      const artifacts: ReverseNode[] = []
      for (const artifact of input.artifacts ?? []) {
        if (typeof artifact.attrs?.path === 'string') assertPathScope(scope, artifact.attrs.path)
        artifacts.push(await indexArtifact(artifact, 'root'))
      }
      await this.appendUnlocked('goal', { goal }, actor)
      await this.appendUnlocked('scope', { scope }, actor)
      if (input.budget !== undefined) await this.appendUnlocked('budget', { budget: input.budget }, actor)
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
      if (existing !== undefined) {
        if (existing.plane !== plane) throw new ReverseError('PLANE_CHANGED', `actor is already bound as ${existing.plane}`)
        if (requestedCell !== undefined) assertSameCell(existing.cell, requestedCell)
        return existing
      }
      let cell = 'root'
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
      }
      const members = Object.values(this.stateValue.members)
      if (plane === 'cell') {
        const cells = new Set(members.filter(item => item.plane === 'cell').map(item => item.cell))
        if (!cells.has(cell) && cells.size >= 3) throw new ReverseError('CELL_LIMIT', 'at most three Cells may be active in one run')
      }
      const maxAgents = this.stateValue.budget?.maxAgents
      if (plane !== 'steward' && maxAgents !== undefined && members.filter(item => item.plane !== 'steward').length >= maxAgents) {
        throw new ReverseError('AGENT_BUDGET', `maxAgents=${maxAgents} reached; stop or release an agent before binding another`)
      }
      const member: ReverseMember = { actor, plane, cell, ...(parentActor === undefined ? {} : { parentActor }), boundAt: new Date().toISOString() }
      await this.appendUnlocked('member', { member }, actor, cell)
      return member
    })
  }

  private cellFor(actor: string): string { return this.stateValue.members[actor]?.cell ?? 'root' }

  frontier(options: FrontierOptions = {}): ReverseAction[] { return computeFrontier(this.stateValue, options) }

  frontierView(options: FrontierOptions = {}): FrontierView {
    const now = options.now ?? Date.now()
    const projected = computeFrontier(this.stateValue, { ...options, limit: 1000, eliteCap: 1000, excludeClaimed: false })
    const actionIds = new Set(projected.map(action => action.actionId))
    const activeClaims = Object.values(this.stateValue.claims)
      .filter(claim => actionIds.has(claim.actionId) && claim.status === 'active' && claim.expiresAt > now)
    const available = projected.filter((action) => {
      const claim = this.stateValue.claims[action.actionId]
      return claim === undefined || claim.status !== 'active' || claim.expiresAt <= now
    })
    return {
      actions: computeFrontier(this.stateValue, { ...options, excludeClaimed: true, now }),
      available: available.length,
      activeClaims,
    }
  }

  async claim(actionId: string | undefined, actor: string, ttlSeconds = 900, operation: ClaimOperation = 'acquire', token?: string,
    filters: Pick<FrontierOptions, 'posture' | 'island'> = {}): Promise<ReverseClaim> {
    return this.withLock(async () => {
      const cell = this.cellFor(actor)
      const now = Date.now()
      if (operation === 'renew' || operation === 'release') {
        if (actionId === undefined) throw new ReverseError('INVALID_INPUT', `${operation} needs actionId`)
        const existing = this.stateValue.claims[actionId]
        if (existing === undefined || existing.token !== token || existing.actor !== actor) throw new ReverseError('CLAIM_NOT_HELD', 'claim token does not match this actor/action')
        if (operation === 'renew' && (existing.status !== 'active' || existing.expiresAt <= now)) throw new ReverseError('CLAIM_EXPIRED', 'expired claims must be reacquired, not renewed')
        const claim: ReverseClaim = operation === 'renew'
          ? { ...existing, expiresAt: now + this.ttl(ttlSeconds) }
          : { ...existing, status: 'released' }
        await this.appendUnlocked(operation === 'release' ? 'release' : 'claim', { claim, operation }, actor, cell)
        return claim
      }
      const maxActions = this.stateValue.budget?.maxActions
      const usedActions = Object.values(this.stateValue.routes).reduce((sum, route) => sum + route.attempts, 0)
      if (maxActions !== undefined && usedActions >= maxActions) throw new ReverseError('BUDGET_EXHAUSTED', `maxActions=${maxActions} reached`)
      let targetId = actionId
      let action: ReverseAction | undefined
      if (operation === 'next') {
        const candidates = computeFrontier(this.stateValue, {
          ...filters, cell, limit: 1000, eliteCap: 1000, excludeClaimed: true, now,
        })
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
      if (action.actionType === 'verify') {
        const finding = this.stateValue.nodes[action.targetId]
        if (finding?.attrs.producedBy === actor) throw new ReverseError('VERIFIER_INDEPENDENCE', 'the producer cannot claim verification of its own finding')
      }
      const existing = this.stateValue.claims[targetId!]
      if (existing?.status === 'active' && existing.expiresAt > now) {
        throw new ReverseError('CLAIM_CONFLICT', `held by ${existing.actor} until ${new Date(existing.expiresAt).toISOString()}; do not wait for expiry, refresh frontier and choose an unclaimed action, or stop/handoff`)
      }
      const fencing = (existing?.fencing ?? 0) + 1
      const claim: ReverseClaim = {
        actionId: targetId!, actor, cell, fencing, expiresAt: now + this.ttl(ttlSeconds), createdAt: now,
        status: 'active', token: `claim:${targetId}:${fencing}:${actor}`,
      }
      await this.appendUnlocked('claim', { claim, operation: operation === 'next' ? 'acquire' : operation }, actor, cell)
      return claim
    })
  }

  async claimNext(actor: string, ttlSeconds = 900, filters: Pick<FrontierOptions, 'posture' | 'island'> = {}): Promise<ReverseClaim> {
    return this.claim(undefined, actor, ttlSeconds, 'next', undefined, filters)
  }

  private ttl(seconds: number): number {
    return Math.max(10, Math.min(86_400, Math.trunc(seconds))) * 1000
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

  private findingTransition(node: ReverseNode, existing: ReverseNode | undefined, actor: string): void {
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
    }
  }

  async record(token: string, actor: string, input: ReverseRecordInput): Promise<ReverseState> {
    return this.withLock(async () => {
      const claim = this.activeClaim(token, actor)
      const cell = claim.cell
      if (input.node === undefined && input.edge === undefined) throw new ReverseError('INVALID_INPUT', 'record needs a node or edge')
      if (input.node !== undefined) {
        const source = input.node
        const key = source.key ?? source.id ?? source.label ?? ''
        const id = source.id ?? (source.kind === 'Function'
          ? functionId(cell, String(source.attrs?.address ?? ''))
          : source.kind === 'Finding' ? findingId(cell, key)
            : source.kind === 'Cell' ? cellId(key)
              : `${source.kind.toLowerCase()}:${cell}:${shortHash(key)}`)
        const existing = this.stateValue.nodes[id]
        if (existing !== undefined && existing.kind !== source.kind) throw new ReverseError('NODE_KIND_MISMATCH', `node ${id} is already ${existing.kind}`)
        if (typeof source.attrs?.path === 'string') assertPathScope(this.stateValue.scope, source.attrs.path)
        if (source.attrs?.cell !== undefined) assertSameCell(cell, String(source.attrs.cell))
        if (existing !== undefined && existing.attrs.cell !== undefined) assertSameCell(cell, String(existing.attrs.cell))
        const status = (source.status ?? existing?.status ?? 'proposed') as ReverseNodeStatus
        const attrs: Record<string, unknown> = { ...(existing?.attrs ?? {}), ...(source.attrs ?? {}), cell }
        if (source.kind === 'Finding' && existing === undefined) attrs.producedBy = actor
        const node: ReverseNode = {
          id, kind: source.kind, key: source.key ?? existing?.key ?? id,
          label: source.label ?? existing?.label ?? source.key ?? id, status, attrs,
          evidenceIds: source.evidenceIds ?? existing?.evidenceIds ?? [], revision: (existing?.revision ?? 0) + 1,
        }
        if (source.kind === 'Finding') this.findingTransition(node, existing, actor)
        await this.appendUnlocked('node', { node }, actor, cell)
      }
      if (input.edge !== undefined) {
        const edge = input.edge
        if (this.stateValue.nodes[edge.from] === undefined || this.stateValue.nodes[edge.to] === undefined) {
          throw new ReverseError('EDGE_ENDPOINT_MISSING', 'both edge endpoints must already exist')
        }
        const record: ReverseEdge = {
          id: edge.id ?? `edge:${shortHash(`${edge.from}|${edge.kind}|${edge.to}`)}`,
          from: edge.from, to: edge.to, kind: edge.kind, confidence: edge.confidence ?? 0.5, evidenceIds: edge.evidenceIds ?? [],
        }
        await this.appendUnlocked('edge', { edge: record }, actor, cell)
      }
      return this.stateValue
    })
  }

  async evidence(token: string, actor: string, input: ReverseEvidenceInput): Promise<ReverseEvidence> {
    return this.withLock(async () => {
      const claim = this.activeClaim(token, actor)
      const finding = this.stateValue.nodes[input.findingId]
      if (finding === undefined || finding.kind !== 'Finding') throw new ReverseError('FINDING_NOT_FOUND', 'evidence must reference an existing Finding')
      assertSameCell(claim.cell, String(finding.attrs.cell ?? 'root'))
      if (!input.tool.trim() || !input.command.trim() || !input.inputHash.trim()) throw new ReverseError('INVALID_INPUT', 'evidence needs tool, command and inputHash')
      if (input.content === undefined && !input.outputHash?.trim()) throw new ReverseError('INVALID_INPUT', 'evidence needs outputHash or content')
      if (input.artifactPath !== undefined) assertPathScope(this.stateValue.scope, input.artifactPath)
      const content = input.content
      if (content !== undefined && Buffer.byteLength(content, 'utf8') > 4 * 1024 * 1024) throw new ReverseError('EVIDENCE_TOO_LARGE', 'inline evidence content is capped at 4 MiB')
      const id = `evidence:${shortHash(JSON.stringify([input.findingId, actor, input.tool, input.command, input.inputHash, input.outputHash, content]))}`
      let contentPath: string | undefined
      if (content !== undefined) {
        const filename = `${safeSegment(id)}.txt`
        await writeFile(join(this.root, 'evidence', filename), content, { encoding: 'utf8', flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
        contentPath = `evidence/${filename}`
      }
      const producer = String(finding.attrs.producedBy ?? '')
      const item: ReverseEvidence = {
        id, findingId: input.findingId, tool: input.tool, command: input.command, toolVersion: input.toolVersion ?? '',
        inputHash: input.inputHash, outputHash: content === undefined ? input.outputHash! : `sha256:${sha256Hex(content)}`,
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        ...(input.artifactPath === undefined ? {} : { artifactPath: resolve(input.artifactPath) }),
        ...(contentPath === undefined ? {} : { contentPath }),
        sizeBytes: content === undefined ? 0 : Buffer.byteLength(content, 'utf8'), reproduction: input.reproduction ?? [],
        producer: actor, ...(producer !== actor ? { verifier: actor } : {}), createdAt: new Date().toISOString(),
      }
      await this.appendUnlocked('evidence', { evidence: item }, actor, claim.cell)
      return item
    })
  }

  async cell(operation: 'open' | 'close' | 'merge', cell: string, actor: string, targetCell?: string, brief?: string): Promise<ReverseState> {
    return this.withLock(async () => {
      const member = this.stateValue.members[actor]
      if (member?.plane === 'cell') assertSameCell(member.cell, cell)
      const id = cellId(cell)
      const existing = this.stateValue.nodes[id]
      if (operation === 'close') {
        const active = Object.values(this.stateValue.claims).some(claim => claim.cell === cell && claim.status === 'active' && claim.expiresAt > Date.now())
        if (active) throw new ReverseError('CELL_BUSY', 'close requires all active claims to be released or expired')
      }
      if (operation === 'merge') {
        if (targetCell === undefined || this.stateValue.nodes[cellId(targetCell)]?.status !== 'open') throw new ReverseError('CELL_NOT_OPEN', 'merge needs an open targetCell')
        await this.appendUnlocked('merge', { from: cell, to: targetCell }, actor, cell)
      }
      const node: ReverseNode = {
        id, kind: 'Cell', key: cell, label: cell,
        status: operation === 'open' ? 'open' : operation === 'merge' ? 'merged' : 'closed',
        attrs: { ...(existing?.attrs ?? {}), cell, ...(operation === 'merge' ? { mergedInto: targetCell } : {}) },
        evidenceIds: existing?.evidenceIds ?? [], revision: (existing?.revision ?? 0) + 1,
      }
      await this.appendUnlocked('node', { node }, actor, cell)
      const markdown = brief ?? [`# Cell ${cell}`, '', `Goal: ${this.stateValue.goal?.text ?? ''}`, `Status: ${node.status}`, ''].join('\n')
      await writeFile(join(this.root, 'briefs', `${safeSegment(cell)}.md`), markdown, 'utf8')
      return this.stateValue
    })
  }

  async lease(operation: LeaseOperation, resource: string, actor: string, ttlSeconds = 600, token?: string): Promise<ReverseLease> {
    return this.withLock(async () => {
      assertResourceScope(this.stateValue.scope, resource)
      const cell = this.cellFor(actor)
      const now = Date.now()
      const existing = this.stateValue.leases[resource]
      if (operation === 'acquire') {
        if (existing?.status === 'active' && existing.expiresAt > now) throw new ReverseError('LEASE_BUSY', `held by ${existing.actor} until ${new Date(existing.expiresAt).toISOString()}`)
        const fencing = (existing?.fencing ?? 0) + 1
        const lease: ReverseLease = {
          resource, actor, cell, fencing, expiresAt: now + this.ttl(ttlSeconds), createdAt: now, status: 'active',
          token: `lease:${resource}:${fencing}:${actor}`,
        }
        await this.appendUnlocked('lease', { lease, operation }, actor, cell)
        return lease
      }
      if (existing === undefined || existing.token !== token || existing.actor !== actor) throw new ReverseError('LEASE_NOT_HELD', 'resource lease token does not match this actor')
      if (existing.status !== 'active' || existing.expiresAt <= now) throw new ReverseError('LEASE_EXPIRED', 'resource lease expired')
      const lease: ReverseLease = operation === 'renew'
        ? { ...existing, expiresAt: now + this.ttl(ttlSeconds) }
        : { ...existing, status: 'released' }
      await this.appendUnlocked('lease', { lease, operation }, actor, cell)
      return lease
    })
  }

  async finish(operation: 'propose' | 'settle', actor: string, findingIds: readonly string[] = [], note = ''): Promise<ReverseFinish> {
    return this.withLock(async () => {
      if (operation === 'propose') {
        if (findingIds.length === 0) throw new ReverseError('INVALID_INPUT', 'finish needs at least one finding id')
        for (const id of findingIds) {
          const node = this.stateValue.nodes[id]
          if (node === undefined || node.kind !== 'Finding') throw new ReverseError('FINDING_NOT_FOUND', `no finding ${id}`)
          if (node.status !== 'verified') throw new ReverseError('FINDING_NOT_READY', `finding ${id} is ${node.status}, not verified`)
        }
        const finish: ReverseFinish = { status: 'proposed', findingIds, note, proposedSeq: this.stateValue.seq + 1, proposedBy: actor }
        await this.appendUnlocked('finish', { finish }, actor, this.cellFor(actor))
        return finish
      }
      const current = this.stateValue.finish
      if (current === undefined || current.status !== 'proposed') throw new ReverseError('FINISH_NOT_PROPOSED', `finish is ${current?.status ?? 'absent'}`)
      if (this.stateValue.lastFactSeq > current.proposedSeq) throw new ReverseError('FINISH_INVALIDATED', 'later facts invalidated finish; propose again')
      const activeClaims = Object.values(this.stateValue.claims)
        .filter(claim => claim.status === 'active' && claim.expiresAt > Date.now())
      if (activeClaims.length > 0) {
        throw new ReverseError('CLAIMS_ACTIVE', `settle needs active claims released or expired: ${activeClaims.map(claim => claim.actionId).join(', ')}`)
      }
      const finish: ReverseFinish = { ...current, status: 'settled', settledSeq: this.stateValue.seq + 1 }
      await this.appendUnlocked('finish', { finish }, actor)
      return finish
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

  async watchdog(actor: string): Promise<{
    watchdog: ReverseWatchdog
    requests: ReverseHandoff[]
    claims: Array<{ actionId: string; actor: string; cell: string; ageSeconds: number; expiresAt: string }>
  }> {
    return this.withLock(async () => {
      const now = Date.now()
      const previous = this.stateValue.watchdog
      const noProgress = this.stateValue.lastFactSeq === previous.lastProgressSeq
      let rotations = noProgress ? previous.rotationsWithoutProgress + 1 : 0
      let attempts = noProgress ? previous.recoveryAttempts : 0
      const requests: ReverseHandoff[] = []
      const activeClaims = Object.values(this.stateValue.claims)
        .filter(claim => claim.status === 'active' && claim.expiresAt > now)
      const staleClaims = activeClaims.filter(claim => now - claim.createdAt >= CLAIM_HANDOFF_AFTER_MS)
      if ((rotations >= 3 || staleClaims.length > 0) && attempts < 2) {
        const targets = rotations >= 3 ? activeClaims : staleClaims
        for (const claim of targets) {
          if (claim.status !== 'active') continue
          const pending = Object.values(this.stateValue.handoffs).some(item => item.actionId === claim.actionId && item.status === 'requested')
          if (pending) continue
          const handoff: ReverseHandoff = {
            id: `handoff:${shortHash(`${claim.actionId}:${claim.fencing}:${this.stateValue.seq + 1}`)}`,
            actionId: claim.actionId, actor: claim.actor, cell: claim.cell, status: 'requested',
            note: 'watchdog: three rotations without graph progress; steer or hand off', factsWritten: [], leases: [], nextStep: '', safeToStop: false, requestedAt: new Date().toISOString(),
          }
          await this.appendUnlocked('handoff', { handoff }, actor, claim.cell)
          requests.push(handoff)
        }
        if (requests.length > 0) {
          attempts += 1
          rotations = 0
        }
      }
      const watchdog: ReverseWatchdog = {
        lastProgressSeq: this.stateValue.lastFactSeq, rotationsWithoutProgress: rotations,
        recoveryAttempts: attempts, needsHuman: noProgress && attempts >= 2,
      }
      await this.appendUnlocked('watchdog', { watchdog, requestIds: requests.map(item => item.id) }, actor)
      return {
        watchdog, requests,
        claims: activeClaims.map(claim => ({
          actionId: claim.actionId, actor: claim.actor, cell: claim.cell,
          ageSeconds: Math.floor((now - claim.createdAt) / 1000), expiresAt: new Date(claim.expiresAt).toISOString(),
        })),
      }
    })
  }

  async denied(actor: string, action: string, code: string, message: string): Promise<void> {
    await this.append('denied', { action, code, message }, actor, this.cellFor(actor))
  }

  reportData(): ReverseReport {
    const state = this.stateValue
    const nodes = Object.values(state.nodes)
    const pendingHandoffs = Object.values(state.handoffs).filter(item => item.status === 'requested')
    const openQuestions = nodes.filter(node => node.kind === 'Question' && node.status !== 'closed' && node.status !== 'cancelled')
    const residualRisk: string[] = []
    if (nodes.filter(node => node.kind === 'Finding' && node.status === 'verified').length === 0) residualRisk.push('no independently verified findings')
    if (pendingHandoffs.length > 0) residualRisk.push(`${pendingHandoffs.length} pending handoff(s)`)
    if (openQuestions.length > 0) residualRisk.push(`${openQuestions.length} open question(s)`)
    const activeClaims = Object.values(state.claims).filter(claim => claim.status === 'active' && claim.expiresAt > Date.now())
    if (activeClaims.length > 0) residualRisk.push(`${activeClaims.length} active claim(s)`)
    if (state.watchdog.needsHuman) residualRisk.push('watchdog exhausted two recovery attempts')
    return {
      runId: this.runId, goal: state.goal, status: state.finish?.status ?? 'open',
      cells: nodes.filter(node => node.kind === 'Cell'),
      findings: nodes.filter(node => node.kind === 'Finding' && node.status === 'verified'),
      deadEnds: nodes.filter(node => node.kind === 'DeadEnd'), openQuestions,
      evidence: Object.values(state.evidence), pendingHandoffs, watchdog: state.watchdog, residualRisk,
    }
  }

  report(format: 'markdown' | 'json' = 'markdown'): string | ReverseReport {
    const data = this.reportData()
    if (format === 'json') return data
    return [
      `# Reverse run ${this.runId}`, '', `Goal: ${data.goal?.text ?? '(not initialized)'}`,
      `Acceptance: ${data.goal?.acceptance ?? ''}`, `Engagement: ${data.goal?.engagement ?? 'reverse'}`,
      ...(data.goal?.flagFormat === undefined ? [] : [`Flag format: ${data.goal.flagFormat}`]),
      `State: ${data.status}`, '', '## Cells', ...(data.cells.length === 0 ? ['- none'] : data.cells.map(node => `- ${node.id}: ${node.status}`)),
      '', '## Verified findings', ...(data.findings.length === 0 ? ['- none'] : data.findings.map(node => `- ${node.id}: ${node.label}`)),
      '', '## Evidence', ...(data.evidence.length === 0 ? ['- none'] : data.evidence.map(item => `- ${item.id} -> ${item.findingId}: ${item.outputHash} (${item.contentPath ?? 'external hash'})`)),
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
