/** Pure graph-to-frontier projection with deterministic route scoring. @module */
import { actionId as makeActionId } from './ids.ts'
import { scoreRoute } from './route-policy.ts'
import type { ReverseAction, ReverseNode, ReverseNodeStatus, ReverseState } from './types.ts'

export interface FrontierOptions {
  readonly cell?: string
  readonly posture?: string
  readonly island?: string
  readonly limit?: number
  readonly eliteCap?: number
  /** Hide actions holding a live claim; claim arbitration still uses the full projection. */
  readonly excludeClaimed?: boolean
  /** Clock override for deterministic claim-filter tests. */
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
  if (node.kind === 'Finding' && (node.status === 'observed' || node.status === 'reproduced')) return { type: 'verify', posture: 'weaver', priority: 85, why: ['finding needs independent reproduction'], expectedEvidence: 'independent reproduction artifact' }
  if ((node.kind === 'Step' || node.kind === 'Fact') && queued) {
    const requested = typeof node.attrs.actionType === 'string' ? node.attrs.actionType : 'trace'
    return { type: requested, posture: typeof node.attrs.posture === 'string' ? node.attrs.posture : 'shortest', priority: 65, why: ['step/fact is queued'], expectedEvidence: 'command, input/output hashes and reproduction notes', params: { requestedAction: requested } }
  }
  return undefined
}

function project(node: ReverseNode, state: ReverseState): ReverseAction[] {
  const draft = draftFor(node)
  if (draft === undefined) return []
  const cell = String(node.attrs.cell ?? 'root')
  const params = { nodeId: node.id, ...(draft.params ?? {}) }
  const id = makeActionId(draft.type, node.id, params)
  const totalAttempts = Object.values(state.routes).reduce((sum, stat) => sum + stat.attempts, 0)
  const route = scoreRoute(node, state.routes[id], totalAttempts)
  return [{
    actionId: id,
    actionType: draft.type,
    cell,
    targetId: node.id,
    posture: draft.posture,
    island: route.island,
    priority: draft.priority,
    score: route.score,
    exploration: route.exploration,
    why: draft.why,
    expectedEvidence: draft.expectedEvidence,
    params,
  }]
}

export function computeFrontier(state: ReverseState, options: FrontierOptions = {}): ReverseAction[] {
  if (state.goal === undefined) return []
  let actions: ReverseAction[] = []
  for (const node of Object.values(state.nodes)) {
    if (options.cell !== undefined && String(node.attrs.cell ?? 'root') !== options.cell) continue
    actions.push(...project(node, state))
  }
  if (actions.length === 0) {
    for (const node of Object.values(state.nodes)) {
      const cell = String(node.attrs.cell ?? 'root')
      if (node.kind !== 'Cell' || node.status !== 'open') continue
      if (options.cell !== undefined && cell !== options.cell) continue
      const params = { cell }
      const route = scoreRoute(node, undefined, 0)
      actions.push({
        actionId: makeActionId('plan', node.id, params), actionType: 'plan', cell, targetId: node.id,
        posture: 'weaver', island: route.island, priority: 50, score: route.score, exploration: route.exploration,
        why: ['no executable action; choose the next exploration'], expectedEvidence: 'a plan or intake note', params,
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
  const byIsland = new Map<string, ReverseAction[]>()
  for (const action of actions) {
    const list = byIsland.get(action.island) ?? []
    list.push(action)
    byIsland.set(action.island, list)
  }
  actions = [...byIsland.values()].flatMap(list => list
    .sort((left, right) => right.score - left.score || right.priority - left.priority || left.actionId.localeCompare(right.actionId))
    .slice(0, eliteCap))
  if (options.posture !== undefined) actions = actions.filter(action => action.posture === options.posture)
  if (options.island !== undefined) actions = actions.filter(action => action.island === options.island)
  actions.sort((left, right) => right.score - left.score || right.priority - left.priority || left.actionId.localeCompare(right.actionId))
  const limit = Math.max(1, Math.min(1000, Math.trunc(options.limit ?? 20)))
  return actions.slice(0, limit)
}
