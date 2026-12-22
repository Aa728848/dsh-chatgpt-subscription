/** Lead-facing swarm tool. It owns the independent worker queue and the lead-only acceptance gate. */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import { DEFAULT_SWARM_LIMITS, SWARM_BOARD_TOOL_NAME, type SwarmLimits } from '../../../shared/swarm-config.ts'
import { swarmRegistry, type SwarmRegistry } from './registry.ts'
import { resolveSwarmRoutes, createSwarmWorkerRunner, type SwarmWorkerRunner } from './runner.ts'
import {
  SwarmError, acceptSwarm, cloneSwarmState, countSwarm, openSwarm, readySwarmTasks, touchSwarm, verifySwarmCriterion,
  type SwarmRoute, type SwarmState, type SwarmTask,
} from './model.ts'

export const SWARM_BOARD_TOOL = SWARM_BOARD_TOOL_NAME
export const SWARM_GUIDE_TOPICS = ['workflow', 'acceptance', 'recovery'] as const
export type SwarmGuideTopic = typeof SWARM_GUIDE_TOPICS[number]

export const SWARM_BOARD_DESCRIPTION = '蜂窝调度：主代理澄清需求后，用 open 建立目标、验收判据和成员任务；用 dispatch 让自己的独立队列并发派出成员并等待结果；检查真实证据后逐条 verify，最后 accept。任务可由依赖连成波次，模型自动从子代理池分配，数量与深度只读蜂窝自己的设置。'

const SWARM_GUIDES: Record<SwarmGuideTopic, string> = {
  workflow: 'Clarify product decisions first (one frontier question round when needed). Then open with concrete, independently executable tasks in disjoint write scopes. Use scout for read-only investigation, builder for implementation, critic for focused read-only review. Call dispatch repeatedly only while it reports queued work; inspect returned summaries and actual artifacts yourself.',
  acceptance: 'Workers never accept the swarm. For every acceptance criterion run or inspect the evidence yourself, then call verify with that concrete evidence. When every task is done and every criterion verified, call accept with a concise lead verdict and residual risk. If a check fails, retry or reopen with a bounded corrective task.',
  recovery: 'A failed/cancelled task moves the board to blocked. Use retry to requeue failed or cancelled tasks without discarding completed work, or open a new plan after inspecting why dispatch was unavailable. Bounded write scopes and dependencies prevent overlapping edits; never hide a failure by marking it done.',
}

export interface SwarmToolDeps {
  readonly host?: unknown
  readonly registry?: SwarmRegistry
  readonly runWorker?: SwarmWorkerRunner
  readonly getLimits?: () => SwarmLimits
  readonly getRoutes?: (agent: unknown) => SwarmRoute[]
  readonly now?: () => number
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

async function dispatchSwarm(options: {
  state: SwarmState; registry: SwarmRegistry; sessionId: string; agent: unknown; signal: AbortSignal;
  runner: SwarmWorkerRunner; routes: SwarmRoute[]; now: () => number
}): Promise<SwarmState> {
  const { state, registry, sessionId, agent, signal, runner, routes, now } = options
  if (state.stage === 'accepted' || state.stage === 'stopped') throw new SwarmError('INVALID_STAGE', `cannot dispatch a ${state.stage} swarm`)
  if (state.tasks.some(task => task.status === 'running') || registry.controllers.has(sessionId)) throw new SwarmError('BUSY', 'this swarm already has running workers; wait for its dispatch to settle')
  const ready = readySwarmTasks(state)
  if (ready.length === 0) {
    touchSwarm(state, now())
    registry.boards.set(sessionId, state)
    return cloneSwarmState(state)
  }
  if (routes.length === 0) throw new SwarmError('POOL_EMPTY', 'no worker model is available: select a subagent pool model or configure the default subagent model in Subagent settings')
  const controller = new AbortController()
  const relay = (): void => { controller.abort(signal.reason) }
  if (signal.aborted) relay(); else signal.addEventListener('abort', relay, { once: true })
  registry.controllers.set(sessionId, controller)
  const active = new Map<string, Promise<void>>()
  let routeCursor = 0
  const persist = (): void => { registry.boards.set(sessionId, state) }
  const launch = (task: SwarmTask): void => {
    const route = routes[routeCursor % routes.length]!
    routeCursor += 1
    task.status = 'running'
    task.attempts += 1
    task.route = route
    task.memberId = undefined
    task.summary = undefined
    task.error = undefined
    task.finishedAt = undefined
    task.startedAt = now()
    touchSwarm(state, now())
    persist()
    const work = runner({ agent, task, state, route, signal: controller.signal }).then((outcome) => {
      task.status = 'done'
      task.memberId = outcome.memberId
      task.summary = outcome.summary.slice(0, 12000)
      task.finishedAt = now()
      delete task.error
    }).catch((error: unknown) => {
      task.status = controller.signal.aborted ? 'cancelled' : 'failed'
      task.error = controller.signal.aborted ? 'cancelled' : errorMessage(error).slice(0, 2000)
      task.finishedAt = now()
    }).finally(() => {
      active.delete(task.id)
      touchSwarm(state, now())
      persist()
    })
    active.set(task.id, work)
  }
  try {
    while (true) {
      while (active.size < state.limits.maxActiveMembers) {
        const next = readySwarmTasks(state)[0]
        if (next === undefined) break
        launch(next)
      }
      if (active.size === 0) break
      await Promise.race(active.values())
    }
  } finally {
    signal.removeEventListener('abort', relay)
    if (registry.controllers.get(sessionId) === controller) registry.controllers.delete(sessionId)
    touchSwarm(state, now())
    persist()
  }
  if (signal.aborted) throw new Error('swarm dispatch was cancelled by the caller')
  return cloneSwarmState(state)
}

export function createSwarmBoardTool(deps: SwarmToolDeps = {}): ToolDefinition {
  const registry = deps.registry ?? swarmRegistry()
  const now = deps.now ?? (() => Date.now())
  const limits = (): SwarmLimits => deps.getLimits?.() ?? registry.limitsSource?.() ?? DEFAULT_SWARM_LIMITS
  const routes = (agent: unknown): SwarmRoute[] => deps.getRoutes?.(agent) ?? resolveSwarmRoutes(deps.host, agent)
  const runner = deps.runWorker ?? (deps.host === undefined ? undefined : createSwarmWorkerRunner(deps.host))
  const snapshotPayload = (state: SwarmState) => ({ ok: true, state: cloneSwarmState(state), counts: countSwarm(state), limitsSource: 'swarm' })
  return withToolEnvironment(defineTool({
    name: SWARM_BOARD_TOOL,
    description: SWARM_BOARD_DESCRIPTION,
    parameters: {
      action: { type: 'string', required: true, enum: ['open', 'dispatch', 'status', 'verify', 'accept', 'retry', 'stop', 'guide'], description: 'open: lead replaces the plan after clarification; dispatch: lead runs ready wave(s); status: read snapshot; verify: lead marks one criterion with checked evidence; accept: lead final verdict; retry: requeue failed/cancelled tasks; stop: cancel queued/running work; guide: on-demand workflow notes.' },
      topic: { type: 'string', enum: [...SWARM_GUIDE_TOPICS], description: 'guide only: workflow, acceptance, or recovery.' },
      goal: { type: 'string', description: 'open: clarified objective.' },
      criteria: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'open: acceptance criteria [{id?, text}]. The lead verifies each one before accept.' },
      tasks: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'open: worker tasks [{id?, title, brief, role?: scout|builder|critic, dependsOn?: id[], writeScope?: path[]}]. Up to 64; dependencies run in waves.' },
      criterionId: { type: 'string', description: 'verify: criterion id.' },
      evidence: { type: 'string', description: 'verify: concrete evidence the lead checked.' },
      summary: { type: 'string', description: 'accept: concise lead verdict and residual risk.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, state: { type: 'object', additionalProperties: true }, counts: { type: 'object', additionalProperties: true } } },
      render(_args: unknown, value: unknown): ContentBlock[] { return [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    },
    async execute(args: Record<string, unknown>, exec: { agent: unknown; signal: AbortSignal }) {
      const action = String(args.action ?? '')
      const sessionId = sessionOfAgent(exec.agent)
      if (sessionId === '') throw new SwarmError('NO_SESSION', 'swarm_board needs a live session')
      if (action === 'guide') {
        const topic = (SWARM_GUIDE_TOPICS as readonly string[]).includes(String(args.topic)) ? String(args.topic) as SwarmGuideTopic : 'workflow'
        return { ok: true, topic, guide: SWARM_GUIDES[topic] }
      }
      if (action === 'open') {
        const state = openSwarm(registry.boards.get(sessionId), { goal: typeof args.goal === 'string' ? args.goal : '', criteria: args.criteria, tasks: args.tasks, limits: limits(), now: now(), sessionId })
        registry.boards.set(sessionId, state)
        return snapshotPayload(state)
      }
      const state = requireState(registry, sessionId)
      if (action === 'status') return snapshotPayload(state)
      if (action === 'verify') {
        return snapshotPayload(verifySwarmCriterion(state, String(args.criterionId ?? ''), typeof args.evidence === 'string' ? args.evidence : '', now()))
      }
      if (action === 'accept') {
        return snapshotPayload(acceptSwarm(state, typeof args.summary === 'string' ? args.summary : '', now()))
      }
      if (action === 'retry') {
        if (state.stage === 'accepted' || state.stage === 'stopped') throw new SwarmError('INVALID_STAGE', `cannot retry a ${state.stage} swarm`)
        for (const task of state.tasks) if (task.status === 'failed' || task.status === 'cancelled') { task.status = 'queued'; delete task.error; delete task.finishedAt }
        state.stage = 'planned'
        touchSwarm(state, now())
        return snapshotPayload(state)
      }
      if (action === 'stop') {
        if (state.stage === 'accepted') throw new SwarmError('INVALID_STAGE', 'cannot stop an accepted swarm')
        registry.controllers.get(sessionId)?.abort(new Error('stopped by lead'))
        for (const task of state.tasks) if (task.status === 'queued' || task.status === 'running') { task.status = 'cancelled'; task.error = 'stopped by lead'; task.finishedAt = now() }
        state.stage = 'stopped'
        touchSwarm(state, now())
        return snapshotPayload(state)
      }
      if (action === 'dispatch') {
        if (runner === undefined) throw new SwarmError('UNAVAILABLE', 'no swarm worker runner is configured')
        const next = await dispatchSwarm({ state, registry, sessionId, agent: exec.agent, signal: exec.signal, runner, routes: routes(exec.agent), now })
        return { ok: true, state: next, counts: countSwarm(next), limitsSource: 'swarm' }
      }
      throw new SwarmError('INVALID_ACTION', `unknown swarm_board action: ${action}`)
    },
  } as any), 'independent') as ToolDefinition
}
