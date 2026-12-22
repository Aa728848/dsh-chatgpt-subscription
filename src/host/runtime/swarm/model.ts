/** Durable-shaped swarm board model: a lead plans, workers execute, the lead verifies criteria and accepts. */
import type { SwarmLimits } from '../../../shared/swarm-config.ts'

import type { SwarmRoute, SwarmTask, SwarmStage, SwarmTaskStatus, SwarmRole, SwarmCriterion, SwarmState } from '../../../shared/swarm-types.ts'
export type { SwarmRoute, SwarmTask, SwarmStage, SwarmTaskStatus, SwarmRole, SwarmCriterion, SwarmState } from '../../../shared/swarm-types.ts'

export const SWARM_ROLES = ['scout', 'builder', 'critic'] as const

export class SwarmError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SwarmError'
    this.code = code
  }
}

type RawTask = Record<string, unknown>
function recordOf(value: unknown): RawTask | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RawTask : undefined
}
function text(value: unknown): string { return typeof value === 'string' ? value.trim() : '' }
function stringList(value: unknown): string[] { return Array.isArray(value) ? value.map(text).filter(Boolean) : [] }

function normalizedTask(raw: RawTask, index: number): SwarmTask {
  const title = text(raw.title)
  const brief = text(raw.brief)
  if (title === '' || brief === '') throw new SwarmError('INVALID_PLAN', `tasks[${index}] needs title and brief`)
  const rawRole = text(raw.role) || 'builder'
  if (!(SWARM_ROLES as readonly string[]).includes(rawRole)) throw new SwarmError('INVALID_PLAN', `tasks[${index}] has unknown role ${rawRole}`)
  const id = text(raw.id) || `task-${index + 1}`
  if (/\s/.test(id) || id.length > 48) throw new SwarmError('INVALID_PLAN', `task id ${id} must be a short token without whitespace`)
  return {
    id, title, brief, role: rawRole as SwarmRole,
    dependsOn: [...new Set(stringList(raw.dependsOn))],
    writeScope: stringList(raw.writeScope),
    status: 'queued', attempts: 0,
  }
}

function assertAcyclic(tasks: readonly SwarmTask[]): void {
  const byId = new Map(tasks.map(task => [task.id, task]))
  for (const task of tasks) for (const dep of task.dependsOn) {
    if (dep === task.id) throw new SwarmError('INVALID_PLAN', `task ${task.id} cannot depend on itself`)
    if (!byId.has(dep)) throw new SwarmError('INVALID_PLAN', `task ${task.id} depends on unknown task ${dep}`)
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string): void => {
    if (visited.has(id)) return
    if (visiting.has(id)) throw new SwarmError('INVALID_PLAN', `task dependencies contain a cycle at ${id}`)
    visiting.add(id)
    for (const dep of byId.get(id)!.dependsOn) visit(dep)
    visiting.delete(id)
    visited.add(id)
  }
  for (const task of tasks) visit(task.id)
}

export interface OpenSwarmInput { goal: string; criteria: unknown; tasks: unknown; limits: SwarmLimits; now: number; sessionId: string }

export function openSwarm(existing: SwarmState | undefined, input: OpenSwarmInput): SwarmState {
  if (existing?.tasks.some(task => task.status === 'running')) throw new SwarmError('BUSY', 'a swarm is still running; wait for dispatch to settle before replacing the plan')
  const goal = input.goal.trim()
  if (goal === '') throw new SwarmError('INVALID_PLAN', 'open needs a goal')
  const rawCriteria = Array.isArray(input.criteria) ? input.criteria : []
  const criteria: SwarmCriterion[] = []
  for (let index = 0; index < rawCriteria.length; index += 1) {
    const raw = recordOf(rawCriteria[index])
    const id = text(raw?.id) || `criterion-${index + 1}`
    const body = text(raw?.text) || text(raw?.criterion)
    if (body === '') throw new SwarmError('INVALID_PLAN', `criteria[${index}] needs text`)
    if (criteria.some(item => item.id === id)) throw new SwarmError('INVALID_PLAN', `duplicate criterion id ${id}`)
    criteria.push({ id, text: body, verified: false })
  }
  if (criteria.length === 0) throw new SwarmError('INVALID_PLAN', 'open needs at least one acceptance criterion')
  const rawTasks = Array.isArray(input.tasks) ? input.tasks : []
  if (rawTasks.length === 0) throw new SwarmError('INVALID_PLAN', 'open needs at least one worker task')
  if (rawTasks.length > 64) throw new SwarmError('INVALID_PLAN', 'a swarm supports at most 64 tasks')
  const tasks = rawTasks.map((raw, index) => normalizedTask(recordOf(raw) ?? {}, index))
  const seen = new Set<string>()
  for (const task of tasks) { if (seen.has(task.id)) throw new SwarmError('INVALID_PLAN', `duplicate task id ${task.id}`); seen.add(task.id) }
  assertAcyclic(tasks)
  const stamp = input.now
  return {
    version: 1, id: `swarm-${input.sessionId || 'local'}`, sessionId: input.sessionId,
    goal, stage: 'planned', limits: { ...input.limits }, criteria, tasks,
    revision: 1, createdAt: stamp, updatedAt: stamp,
  }
}

export function countSwarm(state: SwarmState): Record<SwarmTaskStatus | 'total', number> {
  const counts = { total: state.tasks.length, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 }
  for (const task of state.tasks) counts[task.status] += 1
  return counts
}

export function readySwarmTasks(state: SwarmState): SwarmTask[] {
  const done = new Set(state.tasks.filter(task => task.status === 'done').map(task => task.id))
  return state.tasks.filter(task => task.status === 'queued' && task.dependsOn.every(dep => done.has(dep)))
}

export function touchSwarm(state: SwarmState, now: number): SwarmState {
  state.revision += 1
  state.updatedAt = now
  if (state.stage !== 'stopped' && state.stage !== 'accepted') {
    if (state.tasks.some(task => task.status === 'running')) state.stage = 'running'
    else if (state.tasks.every(task => task.status === 'done')) state.stage = 'review'
    else if (state.tasks.some(task => task.status === 'failed' || task.status === 'cancelled')) state.stage = 'blocked'
    else if (state.tasks.every(task => task.status === 'queued')) state.stage = state.stage === 'blocked' ? 'blocked' : 'planned'
  }
  return state
}

export function verifySwarmCriterion(state: SwarmState, criterionId: string, evidence: string, now: number): SwarmState {
  if (state.stage === 'stopped' || state.stage === 'accepted') throw new SwarmError('INVALID_STAGE', `cannot change verification for a ${state.stage} swarm`)
  const criterion = state.criteria.find(item => item.id === criterionId)
  if (criterion === undefined) throw new SwarmError('UNKNOWN_CRITERION', `unknown criterion ${criterionId}`)
  if (criterion.verified) throw new SwarmError('ALREADY_VERIFIED', `criterion ${criterionId} was already verified; open a new plan to reconsider it`)
  const body = evidence.trim()
  if (body === '') throw new SwarmError('INVALID_ACCEPTANCE', 'verify needs concrete evidence checked by the lead')
  criterion.verified = true
  criterion.evidence = body
  return touchSwarm(state, now)
}

export function acceptSwarm(state: SwarmState, summary: string, now: number): SwarmState {
  if (state.stage === 'stopped') throw new SwarmError('INVALID_STAGE', 'a stopped swarm cannot be accepted')
  const unfinished = state.tasks.filter(task => task.status !== 'done')
  if (unfinished.length > 0) throw new SwarmError('NOT_READY', `cannot accept: ${unfinished.length} task(s) are not done: ${unfinished.map(task => task.id).join(', ')}`)
  const unverified = state.criteria.filter(item => !item.verified)
  if (unverified.length > 0) throw new SwarmError('NOT_READY', `cannot accept: lead verification is missing for ${unverified.map(item => item.id).join(', ')}`)
  const body = summary.trim()
  if (body === '') throw new SwarmError('INVALID_ACCEPTANCE', 'accept needs the lead acceptance summary')
  state.stage = 'accepted'
  state.acceptanceSummary = body
  state.acceptedAt = now
  return touchSwarm(state, now)
}

export function cloneSwarmState(state: SwarmState): SwarmState {
  return JSON.parse(JSON.stringify(state)) as SwarmState
}
