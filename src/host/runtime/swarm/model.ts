/** Swarm board model: a lead plans, workers execute, the lead verifies criteria and accepts. */
import { handoffs } from '../../../shared/swarm-handoffs.ts'
import { randomUUID } from 'node:crypto'
import type { SwarmLimits } from '../../../shared/swarm-config.ts'
import { DEPENDENCY_KINDS, TASK_CONTEXTS } from '../../../shared/swarm-types.ts'
import { SWARM_STRATEGIES, type SwarmStrategy } from '../../../shared/orchestration.ts'
import { currentInputs, invalidateDescendants, shapeStrategy } from './handoff.ts'

import type {
  SwarmAttemptRecord, SwarmCriterion, SwarmHistoryEntry, SwarmRole, SwarmRoute, SwarmRunOptions, SwarmStage, SwarmState, SwarmTask, SwarmTaskStatus,
} from '../../../shared/swarm-types.ts'
export type {
  SwarmRoute, SwarmTask, SwarmStage, SwarmTaskStatus, SwarmRole, SwarmCriterion, SwarmState, SwarmRunOptions, SwarmHistoryEntry,
} from '../../../shared/swarm-types.ts'

export const SWARM_ROLES = ['scout', 'builder', 'critic', 'uiux', 'architect'] as const
export const MAX_SWARM_HISTORY = 8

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
function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
}
export function sliceBound(value: unknown, maxChars: number): string {
  if (maxChars <= 0) return ''
  const s = typeof value === 'string' ? value : String(value ?? '')
  return s.length <= maxChars ? s : s.slice(0, maxChars)
}

function normalizeRoute(value: unknown): SwarmRoute | undefined {
  const r = recordOf(value)
  if (r === undefined) return undefined
  const provider = text(r.provider)
  const model = text(r.model)
  return provider === '' || model === '' ? undefined : { provider, model }
}

/** Normalize separators, dot segments, and case (Windows) so scope comparisons agree across callers. */
export function normalizeSwarmPath(rawPath: string, caseInsensitive = process.platform === 'win32'): string {
  const cleaned = rawPath.trim().replace(/\\/g, '/')
  if (cleaned === '') return ''
  const isAbs = cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)
  const drive = /^[A-Za-z]:\//.test(cleaned) ? cleaned.slice(0, 2) : ''
  const rest = drive !== '' ? cleaned.slice(2) : cleaned
  const parts: string[] = []
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!isAbs) parts.push('..')
      continue
    }
    parts.push(part)
  }
  let normalized = drive !== ''
    ? `${drive}/${parts.join('/')}`
    : (isAbs ? `/${parts.join('/')}` : parts.join('/'))
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  return caseInsensitive ? normalized.toLowerCase() : normalized
}

/** Reduce a path or glob pattern to its literal directory/file prefix for overlap checks. */
export function swarmPathScopePrefix(rawPattern: string, caseInsensitive = process.platform === 'win32'): string {
  const norm = normalizeSwarmPath(rawPattern, caseInsensitive)
  if (norm === '') return ''
  const wildcardIndex = norm.search(/[*?[\]{}]/)
  if (wildcardIndex < 0) return norm
  const before = norm.slice(0, wildcardIndex)
  const slashIndex = before.lastIndexOf('/')
  if (slashIndex < 0) return ''
  if (slashIndex === 0) return '/'
  const prefix = before.slice(0, slashIndex)
  return /^[A-Za-z]:$/i.test(prefix) ? `${prefix}/` : prefix
}

function globToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  let expr = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { expr += '(?:.*/)?'; i += 2 }
        else { expr += '.*'; i += 1 }
      } else {
        expr += '[^/]*'
      }
    } else if (ch === '?') {
      expr += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      expr += '\\' + ch
    } else {
      expr += ch
    }
  }
  return new RegExp(expr + '$', caseInsensitive ? 'i' : '')
}

function pathsOverlap(rawA: string, rawB: string, caseInsensitive: boolean): boolean {
  const a = normalizeSwarmPath(rawA, caseInsensitive)
  const b = normalizeSwarmPath(rawB, caseInsensitive)
  if (a === '' || b === '') return false
  if (a === b) return true
  const preA = swarmPathScopePrefix(rawA, caseInsensitive)
  const preB = swarmPathScopePrefix(rawB, caseInsensitive)
  if (preA === '' || preB === '') return true
  if (preA === preB) return true
  const slashA = preA.endsWith('/') ? preA : `${preA}/`
  const slashB = preB.endsWith('/') ? preB : `${preB}/`
  return preA.startsWith(slashB) || preB.startsWith(slashA)
}

export function swarmWriteScopeOverlap(
  scopeA: readonly string[],
  scopeB: readonly string[],
  caseInsensitive = process.platform === 'win32',
): string[] {
  const overlaps: string[] = []
  const seen = new Set<string>()
  for (const pa of scopeA) {
    for (const pb of scopeB) {
      if (!pathsOverlap(pa, pb, caseInsensitive)) continue
      const label = normalizeSwarmPath(pa, caseInsensitive) === normalizeSwarmPath(pb, caseInsensitive)
        ? pa
        : `${pa} ~ ${pb}`
      if (!seen.has(label)) { seen.add(label); overlaps.push(label) }
    }
  }
  return overlaps
}

export function matchesSwarmWriteScope(
  targetPath: string,
  writeScope: readonly string[],
  cwd?: string,
  caseInsensitive = process.platform === 'win32',
): boolean {
  if (writeScope.length === 0) return true
  const rawTarget = targetPath.trim()
  if (rawTarget === '') return true
  const candidates = new Set<string>()
  candidates.add(normalizeSwarmPath(rawTarget, caseInsensitive))
  if (cwd !== undefined && cwd.trim() !== '') {
    const normCwd = normalizeSwarmPath(cwd, caseInsensitive)
    const normTarget = normalizeSwarmPath(rawTarget, caseInsensitive)
    if (normCwd !== '' && normTarget.startsWith(normCwd.endsWith('/') ? normCwd : `${normCwd}/`)) {
      const rel = normTarget.slice(normCwd.endsWith('/') ? normCwd.length : normCwd.length + 1)
      if (rel !== '') candidates.add(rel)
    } else if (normCwd !== '' && !normTarget.startsWith('/') && !/^[a-z]:\//i.test(normTarget)) {
      candidates.add(normalizeSwarmPath(`${normCwd}/${normTarget}`, caseInsensitive))
    }
  }
  for (const entry of writeScope) {
    const normEntry = normalizeSwarmPath(entry, caseInsensitive)
    if (normEntry === '') continue
    const hasGlob = /[*?[\]{}]/.test(normEntry)
    for (const candidate of candidates) {
      if (hasGlob) {
        if (globToRegExp(normEntry, caseInsensitive).test(candidate)) return true
      } else {
        if (candidate === normEntry) return true
        const prefix = normEntry.endsWith('/') ? normEntry : `${normEntry}/`
        if (candidate.startsWith(prefix)) return true
      }
    }
  }
  return false
}

export interface ResolvedSwarmOptions {
  strategy: SwarmStrategy
  summaryChars: number
  unchangedSummaryChars: number
  prereqSummaryChars: number
  prereqTotalChars: number
  stopGraceMs: number
  routeCooldownMs: number
  launchStaggerMs: number
  includePrerequisites: boolean
  enforceReadOnly: boolean
  roleRoutes?: Partial<Record<SwarmRole, SwarmRoute>>
}

const DEFAULT_SWARM_OPTIONS: ResolvedSwarmOptions = {
  strategy: 'auto',
  summaryChars: 2500,
  unchangedSummaryChars: 320,
  prereqSummaryChars: 4500,
  prereqTotalChars: 18000,
  stopGraceMs: 10000,
  routeCooldownMs: 60000,
  launchStaggerMs: 250,
  includePrerequisites: true,
  enforceReadOnly: true,
}

/** Bounded numeric options; invalid, NaN, or infinite values fall back to defaults. */
export function resolveSwarmOptions(raw?: SwarmRunOptions): ResolvedSwarmOptions {
  const r = recordOf(raw) ?? {}
  const rawRoleRoutes = recordOf(r.roleRoutes)
  let roleRoutes: Partial<Record<SwarmRole, SwarmRoute>> | undefined
  if (rawRoleRoutes !== undefined) {
    const collected: Partial<Record<SwarmRole, SwarmRoute>> = {}
    for (const role of SWARM_ROLES) {
      const route = normalizeRoute(rawRoleRoutes[role])
      if (route !== undefined) collected[role] = route
    }
    if (Object.keys(collected).length > 0) roleRoutes = collected
  }
  return {
    strategy: SWARM_STRATEGIES.find(value => value === r.strategy) ?? 'auto',
    summaryChars: clampInt(r.summaryChars, 200, 12000, DEFAULT_SWARM_OPTIONS.summaryChars),
    unchangedSummaryChars: clampInt(r.unchangedSummaryChars, 0, 4000, DEFAULT_SWARM_OPTIONS.unchangedSummaryChars),
    prereqSummaryChars: clampInt(r.prereqSummaryChars, 200, 12000, DEFAULT_SWARM_OPTIONS.prereqSummaryChars),
    prereqTotalChars: clampInt(r.prereqTotalChars, 500, 60000, DEFAULT_SWARM_OPTIONS.prereqTotalChars),
    stopGraceMs: clampInt(r.stopGraceMs, 20, 120_000, DEFAULT_SWARM_OPTIONS.stopGraceMs),
    routeCooldownMs: clampInt(r.routeCooldownMs, 1000, 1_800_000, DEFAULT_SWARM_OPTIONS.routeCooldownMs),
    launchStaggerMs: clampInt(r.launchStaggerMs, 0, 10_000, DEFAULT_SWARM_OPTIONS.launchStaggerMs),
    includePrerequisites: typeof r.includePrerequisites === 'boolean' ? r.includePrerequisites : DEFAULT_SWARM_OPTIONS.includePrerequisites,
    enforceReadOnly: typeof r.enforceReadOnly === 'boolean' ? r.enforceReadOnly : DEFAULT_SWARM_OPTIONS.enforceReadOnly,
    ...(roleRoutes !== undefined ? { roleRoutes } : {}),
  }
}

function normalizedTask(raw: RawTask, index: number, criterionIds: ReadonlySet<string>): SwarmTask {
  const title = text(raw.title)
  const brief = text(raw.brief)
  if (title === '' || brief === '') throw new SwarmError('INVALID_PLAN', `tasks[${index}] needs title and brief`)
  const rawRole = text(raw.role) || 'builder'
  if (!(SWARM_ROLES as readonly string[]).includes(rawRole)) throw new SwarmError('INVALID_PLAN', `tasks[${index}] has unknown role ${rawRole}`)
  const id = text(raw.id) || `task-${index + 1}`
  if (/\s/.test(id) || id.length > 48) throw new SwarmError('INVALID_PLAN', `task id ${id} must be a short token without whitespace`)
  const task: SwarmTask = {
    id, title, brief, role: rawRole as SwarmRole,
    dependsOn: [...new Set(stringList(raw.dependsOn))],
    writeScope: stringList(raw.writeScope),
    status: 'queued', attempts: 0,
  }
  if (raw.context !== undefined) {
    const context = TASK_CONTEXTS.find(v => v === raw.context)
    if (!context) throw new SwarmError('INVALID_PLAN', `${id}: unknown context. Next: use ${TASK_CONTEXTS.join('|')}`)
    task.context = context
  }
  if (raw.dependency !== undefined) {
    const dependency = DEPENDENCY_KINDS.find(v => v === raw.dependency)
    if (!dependency) throw new SwarmError('INVALID_PLAN', `${id}: unknown dependency. Next: use ${DEPENDENCY_KINDS.join('|')}`)
    task.dependency = dependency
  }
  const cIds = stringList(raw.criteriaIds)
  if (cIds.length > 0) {
    for (const cid of cIds) if (!criterionIds.has(cid)) throw new SwarmError('INVALID_PLAN', `task ${id} references unknown criterion ${cid}`)
    task.criteriaIds = [...new Set(cIds)]
  }
  if (raw.timeoutMs !== undefined) {
    throw new SwarmError('INVALID_PLAN', `task ${id} timeoutMs is not supported: timed workers can interrupt healthy long work. Omit it and use cancel_task or stop for an explicit intervention.`)
  }
  return task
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

export function computeSwarmHistoryEntry(state: SwarmState, endedAt: number): SwarmHistoryEntry {
  const counts = countSwarm(state)
  const verified = state.criteria.filter(item => item.verified).length
  const entry: SwarmHistoryEntry = {
    id: state.id,
    ...(state.instanceId !== undefined ? { instanceId: state.instanceId } : {}),
    goal: sliceBound(state.goal, 200),
    stage: state.stage,
    done: counts.done,
    total: counts.total,
    failed: counts.failed,
    cancelled: counts.cancelled,
    verified,
    criteriaTotal: state.criteria.length,
    createdAt: state.createdAt,
    endedAt: state.acceptedAt ?? endedAt,
  }
  if (state.acceptanceSummary !== undefined) entry.acceptanceSummary = sliceBound(state.acceptanceSummary, 400)
  if (state.interruptedByRestart === true) entry.interruptedByRestart = true
  return entry
}

export interface OpenSwarmInput {
  candidateLimit?: 2 | 3
  goal: string; criteria: unknown; tasks: unknown; limits: SwarmLimits; now: number; sessionId: string; options?: SwarmRunOptions
}

export function openSwarm(existing: SwarmState | undefined, input: OpenSwarmInput): SwarmState {
  if (existing?.tasks.some(task => task.status === 'running')) throw new SwarmError('BUSY', 'a swarm is still running; wait for dispatch to settle or stop it before replacing the plan')
  const rawOptions = recordOf(input.options)
  if (rawOptions?.taskTimeoutMs !== undefined || rawOptions?.wallClockMs !== undefined) {
    throw new SwarmError('INVALID_PLAN', 'automatic elapsed-time deadlines are not supported: they can interrupt healthy long work. Omit taskTimeoutMs/wallClockMs and use cancel_task or stop for an explicit intervention.')
  }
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
  const criterionIds = new Set(criteria.map(item => item.id))
  const tasks = rawTasks.map((raw, index) => normalizedTask(recordOf(raw) ?? {}, index, criterionIds))
  const seen = new Set<string>()
  for (const task of tasks) { if (seen.has(task.id)) throw new SwarmError('INVALID_PLAN', `duplicate task id ${task.id}`); seen.add(task.id) }
  if (rawOptions?.strategy !== undefined && !SWARM_STRATEGIES.some(v => v === rawOptions.strategy)) throw new SwarmError('INVALID_PLAN', 'Unknown strategy. Next: use ' + SWARM_STRATEGIES.join('|'))
  const options = resolveSwarmOptions(input.options)
  if (options.strategy === 'auto') {
    // Infer intent from the submitted graph without adding agents or changing ordinary dependencies.
    const independent = tasks.length > 1 && tasks.every(t => t.role === 'scout' && !t.dependsOn.length)
    options.strategy = independent ? 'explore' : 'parallel'
  }
  if (options.strategy === 'tournament' || options.strategy === 'adversarial') options.enforceReadOnly = true
  const error = shapeStrategy(tasks, options.strategy, input.candidateLimit ?? 2)
  if (error) throw new SwarmError('INVALID_PLAN', error + '. Next: adjust the plan and open again.')
  assertAcyclic(tasks)
  const stamp = input.now
  const priorHistory = Array.isArray(existing?.history) ? [...existing.history] : []
  if (existing !== undefined && existing.tasks.some(task => task.attempts > 0 || task.status !== 'queued')) {
    priorHistory.push(computeSwarmHistoryEntry(existing, stamp))
  }
  const history = priorHistory.slice(-MAX_SWARM_HISTORY)
  return {
    version: 1, id: `swarm-${input.sessionId || 'local'}`, instanceId: randomUUID(), sessionId: input.sessionId,
    goal, stage: 'planned', limits: { ...input.limits }, options, criteria, tasks,
    ...(options.strategy === 'tournament' ? { candidateLimit: input.candidateLimit ?? 2 } : {}),
    revision: 1, createdAt: stamp, updatedAt: stamp,
    ...(history.length > 0 ? { history } : {}),
  }
}

export function countSwarm(state: SwarmState): Record<SwarmTaskStatus | 'total', number> {
  const counts = { total: state.tasks.length, queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 }
  for (const task of state.tasks) counts[task.status] += 1
  return counts
}

export function readySwarmTasks(state: SwarmState): SwarmTask[] {
  return handoffs(state).ready
}

export interface SwarmParallelism {
  readonly taskCount: number
  readonly firstWave: number
  readonly widestWave: number
  readonly waves: readonly number[]
  readonly slots: number
}

/** Static plan shape before execution: how many tasks can actually start together at each dependency level. */
export function analyzeSwarmParallelism(state: SwarmState): SwarmParallelism {
  const byId = new Map(state.tasks.map(task => [task.id, task]))
  const levels = new Map<string, number>()
  const visiting = new Set<string>()
  const levelOf = (id: string): number => {
    const cached = levels.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    const task = byId.get(id)
    const level = task === undefined || task.dependsOn.length === 0
      ? 0
      : Math.max(0, ...task.dependsOn.map(dep => levelOf(dep) + 1))
    visiting.delete(id)
    levels.set(id, level)
    return level
  }
  for (const task of state.tasks) levelOf(task.id)
  const waveCount = levels.size === 0 ? 0 : Math.max(...levels.values()) + 1
  const waves = Array.from({ length: waveCount }, () => 0)
  for (const level of levels.values()) waves[level] = (waves[level] ?? 0) + 1
  return {
    taskCount: state.tasks.length,
    firstWave: waves[0] ?? 0,
    widestWave: waves.length === 0 ? 0 : Math.max(...waves),
    waves,
    slots: state.limits.maxActiveMembers,
  }
}

/** Advisory only: real ordering remains valid even when the graph is narrower than the slot count. */
export function swarmParallelismHint(state: SwarmState): string | undefined {
  const shape = analyzeSwarmParallelism(state)
  if (shape.taskCount < 4 || shape.widestWave >= Math.min(shape.slots, shape.taskCount)) return undefined
  return `Parallelism: ready ${shape.firstWave}/${shape.taskCount}, widest wave ${shape.widestWave} of ${shape.slots} slots, wave widths [${shape.waves.join(', ')}]. Keep real dependencies, but before dispatch prefer independent component/file slices over phase chains, do not chain independent review or docs work behind one another, and use a nested swarm for a broad task when depth remains.`
}

/** Queued tasks that can never become ready because a prerequisite failed or was cancelled. */
export function blockedSwarmPrerequisites(state: SwarmState): Array<{ taskId: string; blockedBy: string[] }> {
  const byId = new Map(state.tasks.map(task => [task.id, task]))
  const out: Array<{ taskId: string; blockedBy: string[] }> = []
  for (const task of state.tasks) {
    if (task.status !== 'queued') continue
    const blockedBy = task.dependsOn.filter(dep => {
      const status = byId.get(dep)?.status
      return status === 'failed' || status === 'cancelled'
    })
    if (blockedBy.length > 0) out.push({ taskId: task.id, blockedBy })
  }
  return out
}

export function touchSwarm(state: SwarmState, now: number): SwarmState {
  state.revision += 1
  state.updatedAt = now
  if (state.stage !== 'stopped' && state.stage !== 'accepted') {
    const counts = countSwarm(state)
    if (counts.running > 0) state.stage = 'running'
    else if (state.tasks.some(t => t.stale) || handoffs(state).holds.length) state.stage = 'blocked'
    else if (counts.total > 0 && counts.done === counts.total) state.stage = 'review'
    else if (counts.failed > 0 || counts.cancelled > 0) state.stage = 'blocked'
    else if (counts.queued > 0) state.stage = 'planned'
  }
  return state
}

/** Mark a board left in-flight by a previous host process so UI and lead never wait forever. */
export function markSwarmInterruptedByRestart(state: SwarmState, now: number): boolean {
  const hasRunning = state.tasks.some(task => task.status === 'running')
  if (!hasRunning && state.stage !== 'running' && state.stopping !== true) return false
  delete state.stopping
  for (const task of state.tasks) {
    if (task.status !== 'running') continue
    task.status = 'cancelled'
    task.finishedAt = now
    task.error = 'host process restarted while this worker was running; call retry to resume from existing disk progress'
    if (typeof task.summary === 'string' && task.summary.trim() !== '') task.partial = true
  }
  if (state.stage !== 'accepted' && state.stage !== 'stopped') {
    state.interruptedByRestart = true
  }
  touchSwarm(state, now)
  return true
}

function requireLeadEvidence(evidence: string): void {
  if (/^\[(?:Inherited|Unverified|Derived)\b/i.test(evidence) && !/^\[(?:Observed|Measured)\]\s+\S/im.test(evidence)) {
    throw new SwarmError('INVALID_ACCEPTANCE', 'Next: corroborate claims with a directly observed source or measurement, not a peer report.')
  }
}

export function settleHandoff(state: SwarmState, taskId: string, kind: 'decide' | 'revalidate', evidence: string, now: number): void {
  if (state.stage === 'accepted' || state.stage === 'stopped') throw new SwarmError('INVALID_STAGE', 'Closed board. Next: open a new plan.')
  const need = kind === 'decide' ? 'decision' : 'revalidate'
  const task = state.tasks.find(t => t.id === taskId)
  if (!task || !handoffs(state).holds.some(h => h.taskId === taskId && h.needs === need)) {
    throw new SwarmError('NOT_READY', `${taskId} is not waiting for ${need}. Next: check holds in status.`)
  }
  const rationale = evidence.trim()
  requireLeadEvidence(rationale)
  if (!rationale || rationale.length > 4000) throw new SwarmError('INVALID_ACCEPTANCE', 'Next: supply 1–4000 characters of checked evidence and the decision.')
  if (kind === 'decide') task.decision = rationale
  else {
    task.inputs = currentInputs(task, state)
    task.revalidation = rationale
    delete task.stale
  }
  touchSwarm(state, now)
}

export function verifySwarmCriterion(state: SwarmState, criterionId: string, evidence: string, now: number, allowReplace = false): SwarmState {
  if (state.stage === 'stopped' || state.stage === 'accepted') throw new SwarmError('INVALID_STAGE', `cannot change verification for a ${state.stage} swarm`)
  if (state.tasks.some(t => t.stale)) throw new SwarmError('NOT_READY', 'Outdated inputs. Next: revalidate or retry stale tasks before verify.')
  const criterion = state.criteria.find(item => item.id === criterionId)
  if (criterion === undefined) throw new SwarmError('UNKNOWN_CRITERION', `unknown criterion ${criterionId}`)
  if (criterion.verified && !allowReplace) throw new SwarmError('ALREADY_VERIFIED', `criterion ${criterionId} was already verified; pass replace:true to update evidence or open a new plan`)
  const body = evidence.trim()
  if (body === '') throw new SwarmError('INVALID_ACCEPTANCE', 'verify needs concrete evidence checked by the lead')
  requireLeadEvidence(body)
  criterion.verified = true
  criterion.evidence = body
  criterion.verifiedAt = now
  return touchSwarm(state, now)
}

export function acceptSwarm(state: SwarmState, summary: string, now: number): SwarmState {
  if (state.stage === 'stopped') throw new SwarmError('INVALID_STAGE', 'a stopped swarm cannot be accepted')
  if (state.tasks.some(t => t.stale)) throw new SwarmError('NOT_READY', 'Outdated inputs. Next: revalidate or retry stale tasks before accept.')
  const unfinished = state.tasks.filter(task => task.status !== 'done')
  if (unfinished.length > 0) throw new SwarmError('NOT_READY', `cannot accept: ${unfinished.length} task(s) are not done: ${unfinished.map(task => task.id).join(', ')}`)
  const unverified = state.criteria.filter(item => !item.verified)
  if (unverified.length > 0) throw new SwarmError('NOT_READY', `cannot accept: lead verification is missing for ${unverified.map(item => item.id).join(', ')}`)
  const body = summary.trim()
  if (body === '') throw new SwarmError('INVALID_ACCEPTANCE', 'accept needs the lead acceptance summary')
  state.stage = 'accepted'
  state.acceptanceSummary = body
  state.acceptedAt = now
  delete state.stopping
  delete state.interruptedByRestart
  return touchSwarm(state, now)
}

export function cloneSwarmState(state: SwarmState): SwarmState {
  return JSON.parse(JSON.stringify(state)) as SwarmState
}

export interface RetrySwarmInput {
  taskIds?: unknown
  updates?: unknown
  preserveEvidence?: boolean
  force?: boolean
}
export interface RetrySwarmResult { requeuedIds: string[]; updatedBriefIds: string[]; resetCriteriaCount: number }

/** Archive prior attempt results and requeue failed/cancelled work without discarding done tasks. */
export function retrySwarm(state: SwarmState, input: RetrySwarmInput, now: number, busy = false): RetrySwarmResult {
  if (state.stage === 'accepted') throw new SwarmError('INVALID_STAGE', 'cannot retry an accepted swarm; open a new plan instead')
  if (busy || state.tasks.some(task => task.status === 'running')) {
    throw new SwarmError('BUSY', 'cannot retry while workers are running; stop or wait for them to settle (Next: call stop first)')
  }
  const requestedIds = stringList(input.taskIds)
  let targets: SwarmTask[]
  if (requestedIds.length > 0) {
    const byId = new Map(state.tasks.map(task => [task.id, task]))
    for (const id of requestedIds) if (!byId.has(id)) throw new SwarmError('UNKNOWN_TASK', `unknown task ${id}`)
    if (input.force !== true) {
      const notRetryable = state.tasks.filter(task => requestedIds.includes(task.id) && task.status !== 'failed' && task.status !== 'cancelled')
      if (notRetryable.length > 0) {
        throw new SwarmError('INVALID_PLAN', `tasks not failed/cancelled: ${notRetryable.map(task => task.id + '(' + task.status + ')').join(', ')}`)
      }
      targets = state.tasks.filter(task => requestedIds.includes(task.id) && (task.status === 'failed' || task.status === 'cancelled'))
    } else {
      targets = state.tasks.filter(task => requestedIds.includes(task.id))
    }
  } else {
    targets = state.tasks.filter(task => task.status === 'failed' || task.status === 'cancelled')
  }

  // Validate brief/dependency updates on drafts first so a rejected retry never half-mutates the board.
  const draftById = new Map(state.tasks.map(task => [task.id, { ...task, dependsOn: [...task.dependsOn], writeScope: [...task.writeScope] }]))
  const targetIds = new Set(targets.map(task => task.id))
  const updates = recordOf(input.updates) ?? {}
  const updatedBriefIds: string[] = []
  for (const [tid, patchRaw] of Object.entries(updates)) {
    const draft = draftById.get(tid)
    if (draft === undefined) throw new SwarmError('UNKNOWN_TASK', `updates references unknown task ${tid}`)
    if (!targetIds.has(tid)) {
      const forceHint = draft.status === 'failed' || draft.status === 'cancelled' ? '' : ' and force:true'
      throw new SwarmError('INVALID_PLAN', `updates.${tid} targets a ${draft.status} task that is not selected for retry; include ${tid} in taskIds${forceHint} to rerun it with the new brief`)
    }
    const patch = recordOf(patchRaw)
    if (patch === undefined) throw new SwarmError('INVALID_PLAN', `updates.${tid} must be an object`)
    if (patch.brief !== undefined) {
      const brief = text(patch.brief)
      if (brief === '') throw new SwarmError('INVALID_PLAN', `updates.${tid}.brief cannot be empty`)
      draft.brief = brief
      updatedBriefIds.push(tid)
    }
    if (patch.title !== undefined) {
      const title = text(patch.title)
      if (title !== '') draft.title = title
    }
    if (patch.writeScope !== undefined) draft.writeScope = stringList(patch.writeScope)
    if (patch.dependsOn !== undefined) draft.dependsOn = [...new Set(stringList(patch.dependsOn))]
  }
  const mergedDraft = state.tasks.map(task => draftById.get(task.id)!)
  const planError = shapeStrategy(mergedDraft, state.options?.strategy ?? 'auto', state.candidateLimit ?? 2)
  if (planError) throw new SwarmError('INVALID_PLAN', planError + '. Next: adjust retry updates.')
  assertAcyclic(mergedDraft)

  for (const task of state.tasks) {
    const draft = draftById.get(task.id)!
    task.brief = draft.brief
    task.title = draft.title
    task.writeScope = draft.writeScope
    task.dependsOn = draft.dependsOn
    task.dependency = draft.dependency
    task.context = draft.context
  }
  const replacingDone = targets.some(t => t.status === 'done')
  invalidateDescendants(state.tasks, targetIds)
  const requeuedIds: string[] = []
  for (const task of targets) {
    if (task.attempts > 0 && task.status !== 'queued') {
      const record: SwarmAttemptRecord = { attempt: task.attempts, status: task.status, route: task.route, memberId: task.memberId, finishedAt: task.finishedAt }
      if (typeof task.summary === 'string') record.summary = task.summary.slice(0, 4000)
      if (typeof task.error === 'string') record.error = task.error
      task.priorAttempts = [...(task.priorAttempts ?? []), record].slice(-2)
    }
    task.status = 'queued'
    delete task.error
    delete task.partial
    delete task.summaryEmpty
    delete task.finishedAt
    delete task.stale
    delete task.revalidation
    delete task.inputs
    delete task.evidence
    delete task.artifacts
    delete task.decision
    delete task.stopReason
    requeuedIds.push(task.id)
  }
  let resetCriteriaCount = 0
  if (input.preserveEvidence !== true || replacingDone || state.tasks.some(t => t.stale)) {
    for (const criterion of state.criteria) {
      if (!criterion.verified) continue
      criterion.verified = false
      resetCriteriaCount += 1
      if (criterion.evidence !== undefined) { criterion.previousEvidence = criterion.evidence; delete criterion.evidence }
    }
  }
  delete state.stopping
  delete state.interruptedByRestart
  state.stage = 'planned'
  touchSwarm(state, now)
  return { requeuedIds, updatedBriefIds, resetCriteriaCount }
}

export interface CompactSwarmTask extends Partial<Pick<SwarmTask, 'dependency' | 'context' | 'decision' | 'inputs' | 'artifacts' | 'evidence' | 'stale' | 'revalidation'>> {
  id: string; title: string; role: SwarmRole; status: SwarmTaskStatus; dependsOn: string[]; attempts: number;
  brief?: string; memberId?: string; route?: SwarmRoute; startedAt?: number; finishedAt?: number;
  summary?: string; error?: string; partial?: boolean; summaryEmpty?: boolean; stopReason?: string; changed?: boolean;
  priorAttempts?: SwarmAttemptRecord[];
}
export interface CompactSwarmState {
  strategy?: SwarmStrategy
  version: 1; id: string; instanceId?: string; sessionId: string; goal: string; stage: SwarmStage;
  limits: { maxActiveMembers: number; maxDepth: number }; criteria: SwarmCriterion[]; tasks: CompactSwarmTask[];
  revision: number; createdAt: number; updatedAt: number; acceptanceSummary?: string; acceptedAt?: number;
  stopping?: boolean; interruptedByRestart?: boolean; history?: SwarmHistoryEntry[];
}

export interface SwarmSnapshotView {
  full?: boolean
  taskIds?: unknown
  summaryChars?: unknown
  briefChars?: unknown
  includeBrief?: boolean
  baseline?: ReadonlyMap<string, { status: SwarmTaskStatus; summary?: string; error?: string; attempts: number }>
}

/** Lead-facing board view: full clones by default via full:true; compact view avoids replaying old briefs. */
export function compactSwarmState(state: SwarmState, view: SwarmSnapshotView = {}): SwarmState | CompactSwarmState {
  if (view.full === true) return cloneSwarmState(state)
  const opts = resolveSwarmOptions(state.options)
  const summaryChars = clampInt(view.summaryChars, 200, 12000, opts.summaryChars)
  const briefChars = clampInt(view.briefChars, 0, 8000, 0)
  const taskIdFilter = new Set(stringList(view.taskIds))
  const includeBrief = view.includeBrief === true || briefChars > 0
  const baseline = view.baseline

  const tasks: CompactSwarmTask[] = state.tasks.map(task => {
    const wantDetail = taskIdFilter.has(task.id)
    const prev = baseline?.get(task.id)
    const changed = baseline === undefined || prev === undefined || prev.status !== task.status || prev.attempts !== task.attempts || prev.summary !== task.summary || prev.error !== task.error
    const cap = wantDetail ? 12000 : (typeof view.summaryChars === 'number' || changed ? summaryChars : opts.unchangedSummaryChars)
    const item: CompactSwarmTask = {
      id: task.id, title: sliceBound(task.title, 200), role: task.role, status: task.status,
      dependsOn: [...task.dependsOn], attempts: task.attempts,
    }
    if (task.stale) item.stale = true
    if (task.dependency) item.dependency = task.dependency
    if (task.context) item.context = task.context
    if (task.decision) item.decision = sliceBound(task.decision, wantDetail ? 4000 : 300)
    if (task.revalidation) item.revalidation = sliceBound(task.revalidation, wantDetail ? 4000 : 300)
    if (wantDetail) {
      if (task.inputs) item.inputs = { ...task.inputs }
      if (task.artifacts) item.artifacts = [...task.artifacts]
      if (task.evidence) item.evidence = task.evidence.map(e => ({ ...e }))
    }
    if (task.memberId !== undefined) item.memberId = task.memberId
    if (task.route !== undefined) item.route = { ...task.route }
    if (task.startedAt !== undefined) item.startedAt = task.startedAt
    if (task.finishedAt !== undefined) item.finishedAt = task.finishedAt
    if (wantDetail) item.brief = task.brief
    else if (includeBrief) item.brief = sliceBound(task.brief, briefChars)
    if (task.summary !== undefined) item.summary = wantDetail ? task.summary : sliceBound(task.summary, cap)
    if (task.error !== undefined) item.error = sliceBound(task.error, wantDetail ? 2000 : 600)
    if (task.partial === true) item.partial = true
    if (task.summaryEmpty === true) item.summaryEmpty = true
    if (task.stopReason !== undefined && task.stopReason !== 'completed') item.stopReason = task.stopReason
    if (wantDetail && task.priorAttempts !== undefined && task.priorAttempts.length > 0) {
      item.priorAttempts = task.priorAttempts.map(entry => ({ ...entry }))
    }
    if (baseline !== undefined) item.changed = changed
    return item
  })
  const criteria: SwarmCriterion[] = state.criteria.map(c => {
    const item: SwarmCriterion = { id: c.id, text: sliceBound(c.text, 220), verified: c.verified }
    if (c.evidence !== undefined) item.evidence = sliceBound(c.evidence, 400)
    return item
  })
  const out: CompactSwarmState = {
    strategy: opts.strategy,
    version: 1, id: state.id, sessionId: state.sessionId, goal: sliceBound(state.goal, 300), stage: state.stage,
    limits: { ...state.limits }, criteria, tasks, revision: state.revision, createdAt: state.createdAt, updatedAt: state.updatedAt,
  }
  if (state.instanceId !== undefined) out.instanceId = state.instanceId
  if (state.acceptanceSummary !== undefined) out.acceptanceSummary = sliceBound(state.acceptanceSummary, 800)
  if (state.acceptedAt !== undefined) out.acceptedAt = state.acceptedAt
  if (state.stopping === true) out.stopping = true
  if (state.interruptedByRestart === true) out.interruptedByRestart = true
  if (state.history !== undefined && state.history.length > 0) out.history = state.history.map(item => ({ ...item }))
  return out
}
