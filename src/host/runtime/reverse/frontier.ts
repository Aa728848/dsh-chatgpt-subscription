import { actionId as makeActionId, cellId } from './ids.ts'
import { routeForNode, scoreRoute } from './route-policy.ts'
import { recommendedSkillForFormat } from './tool-contract.ts'
import type { ReverseAction, ReverseNode, ReverseState } from './types.ts'

export interface FrontierOptions {
  readonly cell?: string
  readonly posture?: string
  readonly island?: string
  readonly limit?: number
  readonly eliteCap?: number
  /** Hide actions holding a live claim; claim arbitration still uses the full projection. */
  readonly excludeClaimed?: boolean
  readonly now?: number
}

interface Draft {
  readonly type: string
  readonly posture: string
  readonly priority: number
  readonly why: readonly string[]
  readonly expectedEvidence: string
  readonly params?: Readonly<Record<string, unknown>>
}

function draftFor(node: ReverseNode): Draft | undefined {
  const queued = node.status === 'queued' || node.status === 'proposed'
  if (node.kind === 'Artifact' && queued) return { type: 'ingest', posture: 'toolwright', priority: 90, why: ['artifact is ready to ingest'], expectedEvidence: 'artifact hash, format and intake notes' }
  if (node.kind === 'Artifact' && node.status === 'observed') return { type: 'enumerate', posture: 'toolwright', priority: 80, why: ['artifact ingested; enumerate entries and symbols'], expectedEvidence: 'entry/symbol inventory artifact' }
  if (node.kind === 'Function' && queued) return { type: 'decompile', posture: 'deepdive', priority: 75, why: ['function is queued'], expectedEvidence: 'decompiler output or disassembly with offsets' }
  if (node.kind === 'Hypothesis' && queued) return { type: 'experiment', posture: 'adversary', priority: 70, why: ['hypothesis is queued'], expectedEvidence: 'experiment result with command and hash' }
  if (node.kind === 'Finding' && node.status === 'observed') return { type: 'reproduce', posture: 'adversary', priority: 82, why: ['finding is observed; reproduce and record status reproduced before independent verify'], expectedEvidence: 'reproduction steps and recorded reproduced status' }
  if (node.kind === 'Finding' && node.status === 'reproduced') return { type: 'verify', posture: 'weaver', priority: 85, why: ['finding needs independent reproduction'], expectedEvidence: 'independent reproduction artifact' }
  if ((node.kind === 'Step' || node.kind === 'Fact') && queued) {
    const requested = typeof node.attrs.actionType === 'string' ? node.attrs.actionType : 'trace'
    return { type: requested, posture: typeof node.attrs.posture === 'string' ? node.attrs.posture : 'shortest', priority: 65, why: ['step/fact is queued'], expectedEvidence: 'command, input/output hashes and reproduction notes', params: { requestedAction: requested } }
  }
  return undefined
}

function cellAcceptsWork(state: ReverseState, cell: string): boolean {
  try {
    const node = state.nodes[cellId(cell)]
    return node === undefined || node.status === 'open'
  } catch {
    return true
  }
}

function project(node: ReverseNode, state: ReverseState, totalAttempts: number): ReverseAction[] {
  const draft = draftFor(node)
  if (draft === undefined) return []
  const cell = String(node.attrs.cell ?? 'root')
  const route = routeForNode(node, state)
  const stat = state.routes[route.id]
  if (route.maxAttempts > 0 && (stat?.attempts ?? 0) >= route.maxAttempts) return []
  const params = { nodeId: node.id, ...(route.id.startsWith('legacy:') ? {} : { routeId: route.id }), ...(draft.params ?? {}) }
  const id = makeActionId(draft.type, node.id, params)
  const score = scoreRoute(node, stat, totalAttempts, route)
  const format = typeof node.attrs.format === 'string' ? node.attrs.format : undefined
  const architecture = typeof node.attrs.architecture === 'string' ? node.attrs.architecture : undefined
  const managed = typeof node.attrs.managed === 'boolean' || node.attrs.managed === 'unknown' ? node.attrs.managed : undefined
  return [{
    actionId: id,
    actionType: draft.type,
    cell,
    targetId: node.id,
    posture: draft.posture,
    island: score.island,
    routeId: route.id,
    route,
    priority: draft.priority,
    score: score.score,
    exploration: score.exploration,
    why: draft.why,
    expectedEvidence: route.expectedArtifact || draft.expectedEvidence,
    params,
    subject: {
      kind: node.kind, key: node.key, label: node.label,
      ...(format === undefined ? {} : { format }),
      ...(architecture === undefined ? {} : { architecture }),
      ...(managed === undefined ? {} : { managed }),
      ...(node.kind === 'Artifact' ? { recommendedSkill: recommendedSkillForFormat(format) } : {}),
    },
  }]
}

/**
 * Reproduce/verify are state-gate actions: an observed Finding must not be hidden by
 * artifact intake. Rank gates before ordinary work while keeping the elite cap, so a
 * later pass can surface the next gate after the current one is claimed or completed.
 */
export function isGateAction(action: ReverseAction): boolean {
  return action.actionType === 'reproduce' || action.actionType === 'verify'
}

function compareActions(left: ReverseAction, right: ReverseAction): number {
  return Number(isGateAction(right)) - Number(isGateAction(left))
    || right.score - left.score
    || right.priority - left.priority
    || left.actionId.localeCompare(right.actionId)
}

export function computeFrontier(state: ReverseState, options: FrontierOptions = {}): ReverseAction[] {
  if (state.goal === undefined) return []
  let totalAttempts = 0
  for (const route of Object.values(state.routes)) totalAttempts += route.attempts
  const cellOpenCache = new Map<string, boolean>()
  let actions: ReverseAction[] = []
  for (const node of Object.values(state.nodes)) {
    const cell = String(node.attrs.cell ?? 'root')
    if (options.cell !== undefined && cell !== options.cell) continue
    let open = cellOpenCache.get(cell)
    if (open === undefined) {
      open = cellAcceptsWork(state, cell)
      cellOpenCache.set(cell, open)
    }
    if (!open) continue
    actions.push(...project(node, state, totalAttempts))
  }
  if (actions.length === 0) {
    for (const node of Object.values(state.nodes)) {
      const cell = String(node.attrs.cell ?? 'root')
      if (node.kind !== 'Cell' || node.status !== 'open') continue
      if (options.cell !== undefined && cell !== options.cell) continue
      const route = routeForNode(node, state)
      const stat = state.routes[route.id]
      if (route.maxAttempts > 0 && (stat?.attempts ?? 0) >= route.maxAttempts) continue
      const params = { cell, ...(route.id.startsWith('legacy:') ? {} : { routeId: route.id }) }
      const score = scoreRoute(node, stat, 0, route)
      actions.push({
        actionId: makeActionId('plan', node.id, params), actionType: 'plan', cell, targetId: node.id,
        posture: 'weaver', island: score.island, routeId: route.id, route, priority: 50, score: score.score, exploration: score.exploration,
        why: ['no executable action; choose the next exploration'], expectedEvidence: route.expectedArtifact || 'a plan or intake note', params,
      })
    }
  }
  if (options.excludeClaimed === true) {
    const now = options.now ?? Date.now()
    actions = actions.filter((action) => {
      const claim = state.claims[action.actionId]
      return claim === undefined || claim.status !== 'active' || claim.expiresAt <= now
    })
  }
  const eliteCap = Math.max(1, Math.min(20, Math.trunc(options.eliteCap ?? 2)))
  const byRoute = new Map<string, ReverseAction[]>()
  for (const action of actions) {
    const list = byRoute.get(action.routeId) ?? []
    list.push(action)
    byRoute.set(action.routeId, list)
  }
  actions = [...byRoute.values()].flatMap(list => list
    .sort(compareActions)
    .slice(0, eliteCap))
  if (options.posture !== undefined) actions = actions.filter(action => action.posture === options.posture)
  if (options.island !== undefined) actions = actions.filter(action => action.island === options.island)
  actions.sort(compareActions)
  const limit = Math.max(1, Math.min(1000, Math.trunc(options.limit ?? 20)))
  return actions.slice(0, limit)
}
