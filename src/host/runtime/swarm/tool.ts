/** Lead-facing swarm tool. It owns the independent worker queue and the lead-only acceptance gate. */
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import { DEFAULT_SWARM_LIMITS, SWARM_BOARD_TOOL_NAME, type SwarmLimits } from '../../../shared/swarm-config.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { ensureSwarmRuntimeMaps, rememberSwarmWorker, swarmRegistry, type SwarmRegistry, type SwarmRouteHealth, type SwarmActiveRun } from './registry.ts'
import { resolveSwarmRoutes, createSwarmWorkerRunner, type SwarmWorkerOutcome, type SwarmWorkerRunner, type SwarmWorkerHooks } from './runner.ts'
import {
  SwarmError, acceptSwarm, analyzeSwarmParallelism, blockedSwarmPrerequisites, compactSwarmState, countSwarm, openSwarm, readySwarmTasks, swarmParallelismHint,
  resolveSwarmOptions, retrySwarm, touchSwarm, verifySwarmCriterion, type SwarmSnapshotView, type SwarmRoute, type SwarmState, type SwarmTask, type SwarmTaskStatus,
} from './model.ts'

export const SWARM_BOARD_TOOL = SWARM_BOARD_TOOL_NAME
export const SWARM_GUIDE_TOPICS = ['workflow', 'acceptance', 'recovery'] as const
export type SwarmGuideTopic = typeof SWARM_GUIDE_TOPICS[number]
export const SWARM_BOARD_DESCRIPTION = '蜂窝调度：主代理澄清需求后，用 open 建立目标、验收判据和成员任务；dispatch 把可执行波次交给会话持有的后台队列并立即返回。启动后结束本轮，不要等待或轮询；整组波次收敛后会自动唤醒一次，届时用 status 查看结果、检查真实证据并逐条 verify，最后 accept。支持 retry 带历史上下文续跑、cancel_task 单任务干预、steer 向运行中成员即时补充或为排队任务保存指令。默认返回精简进度快照，full:true 或 taskIds 可取全量。'

const SWARM_GUIDES: Record<SwarmGuideTopic, string> = {
  workflow: 'Clarify product decisions first (one frontier question round when needed). Then open with concrete, independently executable tasks in disjoint write scopes. Roles: scout (read-only investigation; returns all findings in its final message because write tools are blocked), builder (implementation inside writeScope), critic (read-only review; returns prioritized file:line findings in its final message). Link dependsOn only for real ordering: upstream summaries are injected into downstream prompts automatically (adjust via options.prereqSummaryChars/prereqTotalChars/includePrerequisites), and criteriaIds narrows which criteria a task sees. Call dispatch ONCE per batch: it starts ready tasks on a session-owned background queue, fills free slots and later dependency waves without keeping a tool call open, then returns immediately. Before dispatch, design for safe width: prefer independently deliverable component/file slices over phase chains; add dependsOn only for a real artifact or shared-state dependency, do not serialize independent review or docs work, and never remove a true dependency to fill idle slots. The open result reports wave widths so you can revise the plan before dispatch. When a broad task has independent parts and nesting depth remains, split them in a nested swarm. End your turn right after dispatch without a final user report; do not sleep or poll (wait is disabled). The queue wakes this session once, only after all slots and dependent waves settle. A launching tool or enclosing code_run deadline never cancels the queue; workers have no automatic elapsed-time deadline. Only explicit stop/cancel_task or host teardown does. Do not cancel, retry, or steer merely because a worker is slow: legitimate work may take tens of minutes. Intervene only for a concrete blocker, wrong scope, or explicit user request. Do not dispatch again while workers run, and when run.blockedOn or failedIds are non-empty follow nextAction instead. In code mode on Windows hosts shell is tools.win_bash (not tools.pwsh/tools.bash) — do not retry missing shell tool names.',
  acceptance: 'Workers never accept the swarm. A task status of done (or summaryEmpty/partial flags) only means the worker returned; run checks and inspect actual files yourself, then call verify per criterion with concrete evidence. verify rejects changing an already verified criterion unless you pass replace:true. retry resets verified criteria by default so code that changed is re-verified (previousEvidence is kept for reference); pass preserveEvidence:true only when you confirmed the criteria still hold. When every task is done and every criterion is verified, call accept with a concise lead verdict and residual risk.',
  recovery: 'Failed/cancelled tasks set stage=blocked. Partial summaries of failed or non-completed workers are preserved on task.summary with partial:true and memberId. Use cancel_task {taskId} to interrupt ONE running worker only for a concrete blocker or explicit user request, never merely for elapsed time; siblings keep running. Use steer {taskId, message} to deliver a correction to a running worker immediately. A queued task has no worker yet: steer appends the instruction to its brief and delivers it when its dependency wave starts. Completed or cancelled tasks cannot be steered; use retry with updates instead. Use stop to abort the whole run and signal child interruption; the background queue then settles to a partial snapshot with cancelled:true instead of throwing away results. After the queue settles (or its single completion wake), retry to resume failed/cancelled tasks (including on a stopped board), optionally passing taskIds to select a subset and updates:{taskId:{brief,writeScope,dependsOn,title}} to narrow or fix briefs in one call without reopening the plan. retry stores the last two attempts in task.priorAttempts and includes their summary/error context in the new worker prompt so workers continue from disk artifacts. Pass full:true or taskIds on status/dispatch for full briefs and untruncated summaries. Route models that hit rate limits cool down automatically before being retried.',
}

export interface SwarmToolDeps {
  readonly host?: unknown
  readonly registry?: SwarmRegistry
  readonly runWorker?: SwarmWorkerRunner
  readonly getLimits?: () => SwarmLimits
  readonly getRoutes?: (agent: unknown) => SwarmRoute[]
  readonly now?: () => number
  /** Internal embedding/tests may request a directly awaited dispatch. The preset tool never exposes this to the model. */
  readonly allowBlockingDispatch?: boolean
}

type BaselineMap = Map<string, { status: SwarmTaskStatus; summary?: string; error?: string; attempts: number }>

interface TaskEntry {
  task: SwarmTask
  route: SwarmRoute
  taskController: AbortController
  settled: boolean
  cancelReason?: string
  hooks?: SwarmWorkerHooks
  graceTimer?: ReturnType<typeof setTimeout>
  graceResolve: (winner: RunWinner) => void
  interrupted?: boolean
  disposed?: boolean
}

type RunWinner =
  | { kind: 'outcome'; outcome: SwarmWorkerOutcome }
  | { kind: 'error'; message: string; partialSummary?: string; memberId?: string }
  | { kind: 'grace' }

export interface SwarmDispatchRunSummary {
  dispatchedCount: number
  startedIds: string[]
  completedIds: string[]
  failedIds: string[]
  cancelledIds: string[]
  blockedOn: Array<{ taskId: string; blockedBy: string[] }>
  durationMs: number
  cancelled: boolean
  noProgressReason?: string
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}
function sessionOfAgent(agent: unknown): string {
  const record = recordOf(agent)
  const session = recordOf(record?.session)
  if (typeof session?.id === 'string' && session.id !== '') return session.id
  return typeof record?.id === 'string' ? record.id : ''
}
function requireState(registry: SwarmRegistry, sessionId: string): SwarmState {
  const state = registry.boards.get(sessionId)
  if (state === undefined) throw new SwarmError('NO_PLAN', 'no swarm plan in this session; call swarm_board {action:"open"} after clarifying requirements')
  return state
}
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function baselineOf(state: SwarmState): BaselineMap {
  return new Map(state.tasks.map(task => [task.id, { status: task.status, summary: task.summary, error: task.error, attempts: task.attempts }]))
}

const routeCursors = new WeakMap<SwarmState, number>()
const ROUTE_LIMIT_PATTERN = /429|rate.?limit|too many requests|overloaded|502|503|504|ECONNRESET|ETIMEDOUT/i

function pickRoute(state: SwarmState, routes: readonly SwarmRoute[], health: Map<string, SwarmRouteHealth>, now: number): SwarmRoute {
  const healthy = routes.filter(route => (health.get(`${route.provider}/${route.model}`)?.cooldownUntil ?? 0) <= now)
  const pool = healthy.length > 0 ? healthy : routes
  const cursor = routeCursors.get(state) ?? 0
  routeCursors.set(state, (cursor + 1) % 1_000_000)
  return pool[cursor % pool.length]!
}

function recordRouteOutcome(health: Map<string, SwarmRouteHealth>, route: SwarmRoute, status: SwarmTaskStatus, errorText: string | undefined, now: number, cooldownMs: number): void {
  const key = `${route.provider}/${route.model}`
  const prev = health.get(key) ?? { consecutiveFailures: 0, cooldownUntil: 0 }
  if (status === 'done') {
    health.set(key, { consecutiveFailures: 0, cooldownUntil: 0 })
    return
  }
  if (status !== 'failed' || errorText === undefined) return
  const sample = errorText.slice(0, 500)
  if (!ROUTE_LIMIT_PATTERN.test(sample)) return
  const consecutiveFailures = prev.consecutiveFailures + 1
  const delay = Math.min(cooldownMs * (2 ** Math.min(consecutiveFailures - 1, 3)), cooldownMs * 8)
  health.set(key, { consecutiveFailures, cooldownUntil: now + delay, lastFailureAt: now })
}

function computeNextAction(state: SwarmState, run?: SwarmDispatchRunSummary): string {
  const counts = countSwarm(state)
  const failed = state.tasks.filter(t => t.status === 'failed').map(t => t.id)
  const cancelled = state.tasks.filter(t => t.status === 'cancelled').map(t => t.id)
  const blockedOn = blockedSwarmPrerequisites(state)
  if (state.stage === 'accepted') return 'Next: report the accepted summary, evidence, changed paths, and residual risk to the user.'
  if (state.stage === 'stopped') return 'Next: once running workers have settled, call retry to requeue cancelled/failed tasks (optionally updates/taskIds), then dispatch; or open a new plan.'
  if (run?.cancelled === true) return 'Next: dispatch was cancelled and partial results above are preserved. Inspect summaries, then call retry (optionally with taskIds/updates) to continue; do not loop dispatch.'
  if (failed.length > 0 || cancelled.length > 0 || blockedOn.length > 0) {
    return `Next: do NOT loop dispatch — it makes no progress while dependencies failed/cancelled (failed: ${failed.join(',') || 'none'}; cancelled: ${cancelled.join(',') || 'none'}; blocked queued: ${blockedOn.map(b => b.taskId).join(',') || 'none'}). Inspect error/summary (full:true or taskIds for full text), then call retry with updates to narrow briefs.`
  }
  if (counts.running > 0) return 'Next: workers are still running on the background queue. End your turn now and do not wait or poll; the queue will wake this session once after all dependent waves settle. Do not dispatch again; use cancel_task to stop one stuck worker.'
  if (counts.queued > 0 && counts.done < counts.total) return 'Next: call dispatch once to start all currently ready waves on the background queue. Do not dispatch again while workers run; use status only if you need an on-demand snapshot.'
  return 'Next: all tasks are done. Inspect actual artifacts and checks yourself, verify each criterion with concrete evidence, then accept.'
}

function snapshotPayload(state: SwarmState, view: SwarmSnapshotView = {}, extras: {
  ok?: boolean; cancelled?: boolean; reason?: string; run?: SwarmDispatchRunSummary; meta?: Record<string, unknown>
} = {}): Record<string, unknown> {
  const ok = extras.ok ?? !extras.cancelled
  const payload: Record<string, unknown> = {
    ok,
    state: compactSwarmState(state, view),
    counts: countSwarm(state),
    limitsSource: 'swarm',
    stage: state.stage,
    nextAction: computeNextAction(state, extras.run),
  }
  if (extras.cancelled === true) payload.cancelled = true
  if (extras.reason !== undefined) payload.reason = extras.reason
  if (extras.run !== undefined) payload.run = extras.run
  if (extras.meta !== undefined) payload.meta = extras.meta
  return payload
}

function viewFromArgs(args: Record<string, unknown>, baseline?: BaselineMap): SwarmSnapshotView {
  return {
    full: args.full === true,
    taskIds: args.taskIds,
    summaryChars: args.summaryChars,
    briefChars: args.briefChars,
    includeBrief: args.includeBrief === true,
    ...(baseline !== undefined ? { baseline } : {}),
  }
}

function writeScopeWarnings(tasks: readonly SwarmTask[]): string[] {
  const warnings: string[] = []
  for (let i = 0; i < tasks.length; i += 1) {
    const a = tasks[i]!
    if (a.role !== 'builder' || a.writeScope.length === 0) continue
    for (let j = i + 1; j < tasks.length; j += 1) {
      const b = tasks[j]!
      if (b.role !== 'builder' || b.writeScope.length === 0 || a.dependsOn.includes(b.id) || b.dependsOn.includes(a.id)) continue
      const overlap = a.writeScope.filter(pa => b.writeScope.some(pb => pa === pb || pa.startsWith(pb + '/') || pb.startsWith(pa + '/')))
      if (overlap.length > 0) warnings.push(`Tasks ${a.id} and ${b.id} may run concurrently with overlapping writeScope: ${overlap.join(', ')}`)
    }
  }
  return warnings
}

async function dispatchSwarm(options: {
  state: SwarmState; registry: SwarmRegistry; sessionId: string; agent: unknown; signal: AbortSignal;
  runner: SwarmWorkerRunner; routes: SwarmRoute[]; now: () => number
}): Promise<{ state: SwarmState; baseline: BaselineMap; run: SwarmDispatchRunSummary; cancelled: boolean; reason?: string }> {
  const { state, registry, sessionId, agent, signal, runner, now } = options
  const routes = options.routes.filter(r => r !== undefined && r.provider !== '' && r.model !== '')
  if (state.stage === 'accepted' || state.stage === 'stopped') {
    throw new SwarmError('INVALID_STAGE', `cannot dispatch a ${state.stage} swarm${state.stage === 'stopped' ? '; call retry first to resume a stopped swarm' : ''}`)
  }
  if (state.tasks.some(task => task.status === 'running') || registry.controllers.has(sessionId)) {
    throw new SwarmError('BUSY', 'this swarm already has running workers; let its current dispatch settle or use cancel_task for a specific worker')
  }
  const baseline = baselineOf(state)
  const maps = ensureSwarmRuntimeMaps(registry)
  if (readySwarmTasks(state).length === 0) {
    touchSwarm(state, now())
    const cur = registry.boards.get(sessionId)
    if (cur === state || (state.instanceId !== undefined && cur?.instanceId === state.instanceId)) registry.boards.set(sessionId, state)
    const blockedOn = blockedSwarmPrerequisites(state)
    return {
      state, baseline, cancelled: false,
      run: {
        dispatchedCount: 0, startedIds: [], completedIds: [],
        failedIds: state.tasks.filter(t => t.status === 'failed').map(t => t.id),
        cancelledIds: state.tasks.filter(t => t.status === 'cancelled').map(t => t.id),
        blockedOn, durationMs: 0, cancelled: false,
        noProgressReason: blockedOn.length > 0 ? 'prerequisite_failed_or_cancelled' : 'no_ready_tasks',
      },
    }
  }
  if (routes.length === 0) throw new SwarmError('POOL_EMPTY', 'no worker model is available: select a subagent pool model or configure the default subagent model in Subagent settings')

  const opts = resolveSwarmOptions(state.options)
  const controller = new AbortController()
  let externalCancelled = false
  const relay = (): void => { externalCancelled = true; controller.abort(signal.reason ?? new Error('cancelled by caller')) }
  if (signal.aborted) relay(); else signal.addEventListener('abort', relay, { once: true })
  registry.controllers.set(sessionId, controller)

  const runStart = now()
  const startedIds: string[] = []
  const active = new Map<string, Promise<void>>()
  const entries = new Map<string, TaskEntry>()
  const runRecord: SwarmActiveRun = { tasks: new Map() }
  maps.runs.set(sessionId, runRecord)

  const persist = (): void => {
    const cur = registry.boards.get(sessionId)
    if (cur === state || (state.instanceId !== undefined && cur?.instanceId === state.instanceId)) registry.boards.set(sessionId, state)
  }

  const interruptEntry = (entry: TaskEntry): void => {
    const hooks = entry.hooks
    if (hooks === undefined || entry.interrupted === true) return
    entry.interrupted = true
    try { hooks.interrupt() } catch { /* best-effort */ }
  }

  const disposeEntry = (entry: TaskEntry): void => {
    const hooks = entry.hooks
    if (hooks === undefined || entry.disposed === true) return
    entry.disposed = true
    try { hooks.dispose() } catch { /* best-effort */ }
  }

  const cancelEntry = (entry: TaskEntry, reasonText: string): void => {
    if (entry.settled) return
    entry.cancelReason ??= reasonText
    interruptEntry(entry)
    if (!entry.taskController.signal.aborted) {
      try { entry.taskController.abort(new Error(entry.cancelReason)) } catch { entry.taskController.abort() }
    }
  }

  const cancelAllActive = (reasonText: string): void => {
    for (const entry of entries.values()) cancelEntry(entry, reasonText)
  }
  const onParentAbort = (): void => {
    const r = recordOf(controller.signal.reason)
    cancelAllActive(typeof r?.message === 'string' ? r.message : 'cancelled')
  }
  controller.signal.addEventListener('abort', onParentAbort, { once: true })

  const settleEntry = (entry: TaskEntry, winner: RunWinner): void => {
    const task = entry.task
    if (entry.settled) return
    entry.settled = true
    if (entry.graceTimer !== undefined) clearTimeout(entry.graceTimer)
    entries.delete(task.id)
    runRecord.tasks.delete(task.id)
    const wasAborted = entry.taskController.signal.aborted

    if (winner.kind === 'grace') {
      task.status = 'cancelled'
      task.error = `${entry.cancelReason ?? 'cancelled'} (worker did not settle within ${opts.stopGraceMs}ms grace; disposed)`.slice(0, 2000)
      if (typeof task.summary === 'string' && task.summary !== '') task.partial = true
      disposeEntry(entry)
    } else if (winner.kind === 'outcome') {
      const outcome = winner.outcome
      task.memberId = outcome.memberId ?? task.memberId
      if (outcome.error !== undefined) {
        task.status = wasAborted ? 'cancelled' : 'failed'
        const raw = outcome.error
        task.error = (entry.cancelReason !== undefined && wasAborted && !raw.includes(entry.cancelReason) ? entry.cancelReason + ': ' : '') + raw
        task.error = task.error.slice(0, 2000)
        if (outcome.summary !== '') { task.summary = outcome.summary.slice(0, 12000); task.partial = true }
      } else {
        // Work that genuinely completed is kept even if a stop signal arrived just before it settled.
        task.status = 'done'
        task.summary = outcome.summary.slice(0, 12000)
        if (outcome.stopReason !== undefined) task.stopReason = outcome.stopReason
        if (outcome.summaryEmpty === true) task.summaryEmpty = true
        delete task.error
        delete task.partial
      }
      if (winner.outcome.stopReason !== undefined) task.stopReason = winner.outcome.stopReason
    } else {
      task.status = wasAborted ? 'cancelled' : 'failed'
      const raw = winner.message || 'worker failed'
      task.error = ((entry.cancelReason !== undefined && wasAborted && !raw.includes(entry.cancelReason) ? entry.cancelReason + ': ' : '') + raw).slice(0, 2000)
      if (winner.partialSummary !== undefined && winner.partialSummary !== '') {
        task.summary = winner.partialSummary.slice(0, 12000)
        task.partial = true
      }
      task.memberId = winner.memberId ?? task.memberId
    }
    task.finishedAt = now()
    recordRouteOutcome(maps.routeHealth, entry.route, task.status, task.error, now(), opts.routeCooldownMs)
    touchSwarm(state, now())
    persist()
  }

  const launch = (task: SwarmTask): void => {
    const route = pickRoute(state, routes, maps.routeHealth, now())
    const taskController = new AbortController()
    let graceResolve: (winner: RunWinner) => void = () => undefined
    const gracePromise = new Promise<RunWinner>(resolve => { graceResolve = resolve })
    const entry: TaskEntry = { task, route, taskController, settled: false, graceResolve }
    task.status = 'running'
    task.attempts += 1
    task.route = route
    task.memberId = undefined
    task.summary = undefined
    delete task.error
    delete task.partial
    delete task.summaryEmpty
    task.finishedAt = undefined
    task.startedAt = now()
    startedIds.push(task.id)
    touchSwarm(state, now())
    persist()
    entries.set(task.id, entry)
    runRecord.tasks.set(task.id, {
      cancel: (reasonText: string) => cancelEntry(entry, reasonText),
      activeMemberId: () => !entry.settled && entry.cancelReason === undefined && task.status === 'running' ? task.memberId : undefined,
    })

    const onTaskAbort = (): void => {
      if (entry.settled || entry.graceTimer !== undefined) return
      entry.graceTimer = setTimeout(() => {
        if (entry.settled) return
        disposeEntry(entry)
        entry.graceResolve({ kind: 'grace' })
      }, opts.stopGraceMs)
    }
    if (taskController.signal.aborted) onTaskAbort()
    else taskController.signal.addEventListener('abort', onTaskAbort, { once: true })

    const onStarted = (hooks: SwarmWorkerHooks): void => {
      entry.hooks = hooks
      if (entry.settled) {
        // The grace path settled before this activation reported back; tear down the late child once.
        interruptEntry(entry)
        disposeEntry(entry)
        return
      }
      if (hooks.memberId !== undefined) {
        rememberSwarmWorker(registry, hooks.memberId, sessionId, task.id)
        // Record the role before honoring a cancellation so an unwinding read-only child
        // cannot issue write tools during the stop grace period.
        task.memberId = hooks.memberId
        if (task.role !== 'builder') {
          maps.workerRoles.set(hooks.memberId, { role: task.role, taskId: task.id, instanceId: state.instanceId })
        }
        if (task.status === 'running') persist()
      }
      if (taskController.signal.aborted) interruptEntry(entry)
    }

    const runnerPromise = Promise.resolve()
      .then(() => runner({ agent, task, state, route, signal: taskController.signal, onStarted }))
      .then<RunWinner>((outcome) => ({ kind: 'outcome', outcome }))
      .catch<RunWinner>((err: unknown) => {
        const rec = recordOf(err)
        const partial = typeof rec?.partialSummary === 'string' ? rec.partialSummary : typeof rec?.summary === 'string' ? rec.summary : undefined
        return { kind: 'error', message: errorMessage(err), ...(partial !== undefined ? { partialSummary: partial } : {}), ...(typeof rec?.memberId === 'string' ? { memberId: rec.memberId } : {}) }
      })

    const work = Promise.race([runnerPromise, gracePromise])
      .then(winner => settleEntry(entry, winner))
      .catch((err: unknown) => settleEntry(entry, { kind: 'error', message: errorMessage(err) }))
      .finally(() => {
        taskController.signal.removeEventListener('abort', onTaskAbort)
        if (entry.graceTimer !== undefined) clearTimeout(entry.graceTimer)
        if (task.memberId !== undefined) {
          const rec = maps.workerRoles.get(task.memberId)
          if (rec !== undefined && rec.taskId === task.id && rec.instanceId === state.instanceId) maps.workerRoles.delete(task.memberId)
        }
        runRecord.tasks.delete(task.id)
        active.delete(task.id)
        touchSwarm(state, now())
        persist()
      })
    active.set(task.id, work)
  }

  try {
    while (true) {
      while (!controller.signal.aborted && active.size < state.limits.maxActiveMembers) {
        const next = readySwarmTasks(state)[0]
        if (next === undefined) break
        launch(next)
      }
      if (active.size === 0) break
      await Promise.race(active.values())
    }
  } finally {
    signal.removeEventListener('abort', relay)
    controller.signal.removeEventListener('abort', onParentAbort)
    if (maps.runs.get(sessionId) === runRecord) maps.runs.delete(sessionId)
    if (registry.controllers.get(sessionId) === controller) registry.controllers.delete(sessionId)
    // The queue no longer counts as external work after this point. Release any wait-time
    // keepalive timer immediately instead of waiting for the next host lifecycle event.
    try { registry.runSettledSource?.(sessionId) } catch { /* cache maintenance is best-effort */ }
    touchSwarm(state, now())
    persist()
  }

  const cancelled = externalCancelled || signal.aborted || controller.signal.aborted
  const reasonRec = recordOf(controller.signal.reason)
  const reason = cancelled ? (typeof reasonRec?.message === 'string' ? reasonRec.message : 'cancelled by caller') : undefined
  const run: SwarmDispatchRunSummary = {
    dispatchedCount: startedIds.length,
    startedIds,
    completedIds: state.tasks.filter(t => startedIds.includes(t.id) && t.status === 'done').map(t => t.id),
    failedIds: state.tasks.filter(t => t.status === 'failed').map(t => t.id),
    cancelledIds: state.tasks.filter(t => t.status === 'cancelled').map(t => t.id),
    blockedOn: blockedSwarmPrerequisites(state),
    durationMs: Math.max(0, now() - runStart),
    cancelled,
  }
  return { state, baseline, run, cancelled, ...(reason !== undefined ? { reason } : {}) }
}

function safeGet(host: unknown, name: string): unknown {
  try { return (host as { get?: (name: string) => unknown })?.get?.(name) } catch { return undefined }
}

/** Wake an idle lead once; a busy lead receives the notice after its current turn. */
function wakeSwarmLead(agent: unknown, state: SwarmState, run?: SwarmDispatchRunSummary): void {
  if (state.stage === 'accepted' || state.stage === 'stopped') return
  const counts = countSwarm(state)
  const text = [
    `[Swarm queue settled] The background worker queue has finished all current waves (done: ${counts.done}/${counts.total}, failed: ${counts.failed}, cancelled: ${counts.cancelled}).`,
    computeNextAction(state, run),
    'This is the only automatic wake for this dispatch; do not call wait or poll.',
  ].join('\n')
  const message = createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: 'Swarm queue settled' },
  })
  const record = recordOf(agent)
  const followup = record?.followup
  if (typeof followup === 'function') {
    try { followup.call(agent, message); return } catch { /* the session may have been disposed */ }
  }
  const steer = record?.steer
  if (typeof steer === 'function') {
    try { steer.call(agent, message) } catch { /* the session may have been disposed */ }
  }
}

export function createSwarmBoardTool(deps: SwarmToolDeps = {}): ToolDefinition {
  const registry = deps.registry ?? swarmRegistry()
  const now = deps.now ?? (() => Date.now())
  const limits = (): SwarmLimits => deps.getLimits?.() ?? registry.limitsSource?.() ?? DEFAULT_SWARM_LIMITS
  const routes = (agent: unknown): SwarmRoute[] => deps.getRoutes?.(agent) ?? resolveSwarmRoutes(deps.host, agent)
  const runner = deps.runWorker ?? (deps.host === undefined ? undefined : createSwarmWorkerRunner(deps.host))

  return withToolEnvironment(defineTool({
    name: SWARM_BOARD_TOOL,
    description: SWARM_BOARD_DESCRIPTION,
    parameters: {
      action: { type: 'string', required: true, enum: ['open', 'dispatch', 'status', 'verify', 'accept', 'retry', 'stop', 'cancel_task', 'steer', 'guide'], description: 'open: replace plan; dispatch: start ready waves on the background queue and return; status: board snapshot; verify: check one criterion (replace:true updates verified evidence); accept: final verdict; retry: requeue failed/cancelled (supports taskIds/updates); stop: abort run and interrupt live workers; cancel_task: interrupt one running task only for a concrete blocker or explicit user request, never merely elapsed time; steer: send to a running worker immediately or save an instruction for a queued task; guide: workflow notes.' },
      topic: { type: 'string', enum: [...SWARM_GUIDE_TOPICS], description: 'guide only: workflow, acceptance, or recovery.' },
      goal: { type: 'string', description: 'open: clarified objective.' },
      criteria: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'open: acceptance criteria [{id?, text}]. The lead verifies each one before accept.' },
      tasks: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'open: tasks [{id?, title, brief, role?: scout|builder|critic, dependsOn?: id[], writeScope?: path[], criteriaIds?: id[]}]. Up to 64.' },
      criterionId: { type: 'string', description: 'verify: criterion id.' },
      evidence: { type: 'string', description: 'verify: concrete evidence checked by the lead.' },
      replace: { type: 'boolean', description: 'verify: allow replacing evidence of an already verified criterion (default false).' },
      summary: { type: 'string', description: 'accept: concise lead verdict and residual risk.' },
      taskIds: { type: 'array', items: { type: 'string' }, description: 'retry/status/dispatch: restrict retry to these task ids, or return untruncated detail for these tasks.' },
      updates: { type: 'object', additionalProperties: true, description: 'retry: per-task patches { [taskId]: { brief?, title?, writeScope?, dependsOn? } } applied before requeueing.' },
      preserveEvidence: { type: 'boolean', description: 'retry: keep verified criteria verified (default false resets them).' },
      force: { type: 'boolean', description: 'retry: also include non-failed tasks listed in taskIds.' },
      taskId: { type: 'string', description: 'cancel_task/steer: target task id.' },
      message: { type: 'string', description: 'steer: instruction delivered to a running worker, or appended to the brief of a queued task.' },
      reason: { type: 'string', description: 'stop/cancel_task: cancellation reason.' },
      full: { type: 'boolean', description: 'status/dispatch/open: return full untruncated board state instead of compact view.' },
      summaryChars: { type: 'number', description: 'snapshot: max chars per returned summary preview.' },
      briefChars: { type: 'number', description: 'snapshot: max chars of brief preview to include (0 omits briefs).' },
      includeBrief: { type: 'boolean', description: 'snapshot: include brief previews in compact tasks.' },
      options: { type: 'object', additionalProperties: true, description: 'open: per-plan options (summaryChars, prereqSummaryChars, prereqTotalChars, stopGraceMs, routeCooldownMs, includePrerequisites, enforceReadOnly). Automatic task and wall-clock deadlines are intentionally unsupported; use cancel_task or stop for explicit intervention.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, state: { type: 'object', additionalProperties: true }, counts: { type: 'object', additionalProperties: true } } },
      render(_args: unknown, value: unknown): ContentBlock[] { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute(args: Record<string, unknown>, exec: { agent: unknown; signal: AbortSignal }) {
      const action = String(args.action ?? '')
      const sessionId = sessionOfAgent(exec.agent)
      if (sessionId === '') throw new SwarmError('NO_SESSION', 'swarm_board needs a live session')
      const execSignal = exec.signal ?? new AbortController().signal
      if (action === 'guide') {
        const topic = (SWARM_GUIDE_TOPICS as readonly string[]).includes(String(args.topic)) ? String(args.topic) as SwarmGuideTopic : 'workflow'
        return { ok: true, topic, guide: SWARM_GUIDES[topic] }
      }
      if (action === 'open') {
        const existing = registry.boards.get(sessionId)
        if (existing !== undefined && existing.stage !== 'stopped'
          && (registry.controllers.has(sessionId) || existing.tasks.some(task => task.status === 'running'))) {
          throw new SwarmError('BUSY', 'this swarm still has running workers; let the current queue settle or stop it before opening another plan')
        }
        const state = openSwarm(registry.boards.get(sessionId), {
          goal: typeof args.goal === 'string' ? args.goal : '', criteria: args.criteria, tasks: args.tasks, limits: limits(), options: recordOf(args.options) as SwarmState['options'], now: now(), sessionId,
        })
        registry.boards.set(sessionId, state)
        const warnings = writeScopeWarnings(state.tasks)
        const parallelismHint = swarmParallelismHint(state)
        if (parallelismHint !== undefined) warnings.push(parallelismHint)
        const payload = snapshotPayload(state, viewFromArgs(args))
        payload.parallelism = analyzeSwarmParallelism(state)
        if (warnings.length > 0) payload.warnings = warnings
        return payload
      }
      const state = requireState(registry, sessionId)
      if (action === 'status') return snapshotPayload(state, viewFromArgs(args))
      if (action === 'verify') {
        verifySwarmCriterion(state, String(args.criterionId ?? ''), typeof args.evidence === 'string' ? args.evidence : '', now(), args.replace === true)
        return snapshotPayload(state, viewFromArgs(args, baselineOf(state)))
      }
      if (action === 'accept') {
        const baseline = baselineOf(state)
        acceptSwarm(state, typeof args.summary === 'string' ? args.summary : '', now())
        return snapshotPayload(state, viewFromArgs(args, baseline))
      }
      if (action === 'retry') {
        const meta = retrySwarm(state, { taskIds: args.taskIds, updates: args.updates, preserveEvidence: args.preserveEvidence === true, force: args.force === true }, now(), registry.controllers.has(sessionId))
        return snapshotPayload(state, viewFromArgs(args), { meta: { ...meta } })
      }
      if (action === 'stop') {
        if (state.stage === 'accepted') throw new SwarmError('INVALID_STAGE', 'cannot stop an accepted swarm')
        const reasonText = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : 'stopped by lead'
        registry.controllers.get(sessionId)?.abort(new Error(reasonText))
        const maps = ensureSwarmRuntimeMaps(registry)
        const activeRun = maps.runs.get(sessionId)
        if (activeRun !== undefined) for (const control of activeRun.tasks.values()) control.cancel(reasonText)
        for (const task of state.tasks) if (task.status === 'queued' || task.status === 'running') { task.status = 'cancelled'; task.error = reasonText; task.finishedAt = now() }
        state.stage = 'stopped'
        touchSwarm(state, now())
        const cur = registry.boards.get(sessionId)
        if (cur === state || (state.instanceId !== undefined && cur?.instanceId === state.instanceId)) registry.boards.set(sessionId, state)
        return snapshotPayload(state, viewFromArgs(args), { meta: { stopRequested: true } })
      }
      if (action === 'cancel_task') {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
        if (taskId === '') throw new SwarmError('INVALID_PLAN', 'cancel_task needs taskId (Next: pass the id of a running task from status)')
        const task = state.tasks.find(t => t.id === taskId)
        if (task === undefined) throw new SwarmError('UNKNOWN_TASK', `unknown task ${taskId}`)
        const control = ensureSwarmRuntimeMaps(registry).runs.get(sessionId)?.tasks.get(taskId)
        if (control === undefined || task.status !== 'running') {
          return { ok: false, taskId, status: task.status, error: `Task is not running in an active dispatch (status=${task.status}). Next: use retry for failed/cancelled tasks or stop for the whole run.` }
        }
        const reasonText = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : 'cancelled by cancel_task'
        control.cancel(reasonText)
        return { ok: true, taskId, cancelRequested: true, message: `Cancellation sent to task ${taskId}; other running tasks continue. The queue will wake the lead once after the remaining waves settle.` }
      }
      if (action === 'steer') {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
        const message = typeof args.message === 'string' ? args.message.trim() : ''
        if (taskId === '' || message === '') throw new SwarmError('INVALID_PLAN', 'steer needs taskId and non-empty message')
        const task = state.tasks.find(t => t.id === taskId)
        if (task === undefined) throw new SwarmError('UNKNOWN_TASK', `unknown task ${taskId}`)
        if (task.status === 'queued') {
          // No child exists yet, so keep the correction in the task brief and hand it over
          // when its dependency wave starts instead of waking or creating an idle worker.
          task.brief = `${task.brief.trim()}\n\nAdditional instruction from the lead (received while queued):\n${message}`.trim()
          touchSwarm(state, now())
          const cur = registry.boards.get(sessionId)
          if (cur === state || (state.instanceId !== undefined && cur?.instanceId === state.instanceId)) registry.boards.set(sessionId, state)
          return { ok: true, taskId, status: 'queued', queued: true, steered: false, message: `Task ${taskId} has not started yet; the instruction was added to its brief and will be delivered when it starts. Do not call steer again for this message.` }
        }
        // A completed/stopped/requeued task keeps its last memberId for display, but steering
        // must never wake that idle child outside the current dispatch or bypass role guards.
        const memberId = ensureSwarmRuntimeMaps(registry).runs.get(sessionId)?.tasks.get(taskId)?.activeMemberId()
        if (memberId === undefined) {
          return { ok: false, taskId, status: task.status, steered: false, error: `Task ${taskId} is not running in an active dispatch (status=${task.status}). Steering is only available for the current attempt.` }
        }
        const subagents = safeGet(deps.host, 'subagents') as { sendMessage?: (sender: unknown, targetId: string, content: Array<{ type: 'text'; text: string }>, options: { signal: AbortSignal }) => Promise<unknown> } | undefined
        if (subagents === undefined || typeof subagents.sendMessage !== 'function') {
          return { ok: false, taskId, error: 'This host subagents service does not expose sendMessage for steering.' }
        }
        try {
          await subagents.sendMessage(exec.agent, memberId, [{ type: 'text', text: message }], { signal: execSignal })
          return { ok: true, taskId, memberId, steered: true }
        } catch (err) {
          return { ok: false, taskId, memberId, steered: false, error: errorMessage(err) }
        }
      }
      if (action === 'dispatch') {
        if (runner === undefined) throw new SwarmError('UNAVAILABLE', 'no swarm worker runner is configured')
        const workerRoutes = routes(exec.agent).filter(route => route !== undefined && route.provider !== '' && route.model !== '')
        const render = (result: Awaited<ReturnType<typeof dispatchSwarm>>): Record<string, unknown> => snapshotPayload(result.state, viewFromArgs(args, result.baseline), {
          ok: !result.cancelled, cancelled: result.cancelled, run: result.run, ...(result.reason !== undefined ? { reason: result.reason } : {}),
        })
        if (args.background === false) {
          if (deps.allowBlockingDispatch !== true) {
            throw new SwarmError('INVALID_PLAN', 'blocking dispatch is disabled: it couples the whole worker queue to the caller deadline. Use the background queue, end the turn, and let its single completion notice wake you; use stop or cancel_task for explicit intervention.')
          }
          const result = await dispatchSwarm({ state, registry, sessionId, agent: exec.agent, signal: execSignal, runner, routes: workerRoutes, now })
          return render(result)
        }
        // Errors, a stopped/accepted board, an already-busy queue, and an empty ready/routing set
        // are surfaced synchronously. A real launch deliberately ignores the calling tool's signal:
        // when code_run reaches its deadline, only this tool call should end, not the worker queue.
        // The prompt-facing tool never exposes the blocking path; only internal embedders/tests can opt in.
        const canStart = state.stage !== 'accepted' && state.stage !== 'stopped'
          && !state.tasks.some(task => task.status === 'running')
          && !registry.controllers.has(sessionId)
          && readySwarmTasks(state).length > 0
          && workerRoutes.length > 0
        if (!canStart) {
          const result = await dispatchSwarm({ state, registry, sessionId, agent: exec.agent, signal: execSignal, runner, routes: workerRoutes, now })
          return render(result)
        }
        const baseline = baselineOf(state)
        const running = dispatchSwarm({ state, registry, sessionId, agent: exec.agent, signal: new AbortController().signal, runner, routes: workerRoutes, now })
        const announce = (run?: SwarmDispatchRunSummary): void => {
          const current = registry.boards.get(sessionId)
          if (current !== state && (state.instanceId === undefined || current?.instanceId !== state.instanceId)) return
          wakeSwarmLead(exec.agent, state, run)
        }
        void running.then(
          result => announce(result.run),
          (error: unknown) => {
            registry.controllers.get(sessionId)?.abort(new Error('background swarm dispatch failed'))
            const message = errorMessage(error)
            for (const task of state.tasks) {
              if (task.status !== 'running') continue
              task.status = 'failed'
              task.error = `background dispatch failed: ${message}`.slice(0, 2000)
              task.finishedAt = now()
            }
            touchSwarm(state, now())
            const current = registry.boards.get(sessionId)
            if (current === state || (state.instanceId !== undefined && current?.instanceId === state.instanceId)) registry.boards.set(sessionId, state)
            announce()
          },
        ).catch(() => undefined)
        return snapshotPayload(state, viewFromArgs(args, baseline), { meta: { background: true } })
      }
      throw new SwarmError('INVALID_ACTION', action === 'wait' ? 'wait is disabled: end your turn after dispatch; the queue itself wakes this session once after all dependent waves settle. Use status only for an on-demand snapshot.' : `unknown swarm_board action: ${action}`)
    },
  } as any), 'independent') as ToolDefinition
}
