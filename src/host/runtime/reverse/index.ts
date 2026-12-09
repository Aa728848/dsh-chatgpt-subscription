/**
 * Install the reverse preset row; imported only by the reverse-board entry, so its
 * tool never appears in another preset's catalog.
 */

import { isRecord } from '../../common/json-utils.ts'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { openReverseStore, reverseRunExists, type ReverseStore } from './store.ts'
import { createReverseTool, REVERSE_BOARD_TOOL, rootSessionId, sessionDepth } from './tool.ts'
import { computeFrontier, isGateAction } from './frontier.ts'
import type { ReverseState } from './types.ts'

export interface ReverseHost {
  get(name: string): unknown
  logger?: {
    info?(message: string): void
    warn?(message: string): void
  }
  on?: (event: 'agent/created' | 'agent/disposed', listener: (payload: { agent: unknown }) => void) => unknown
}

interface AgentContextLike {
  effect?(run: () => (() => void) | undefined): unknown
}

interface AgentLike {
  readonly session?: unknown
  readonly ctx?: AgentContextLike
  followup?(message: unknown): void
  whenIdle?(): Promise<void>
}

interface SessionsLike {
  get(id: string): unknown
}

export interface StewardHeartbeatOptions {
  readonly intervalMs?: number
  readonly storeFor?: (runId: string) => Promise<ReverseStore>
  readonly runExists?: (runId: string) => Promise<boolean>
  readonly now?: () => number
}

export interface StewardHeartbeat {
  /** `fresh` is false when a restarted Agent adopts an existing run; existing milestones become the baseline. */
  start(runId: string, agent: unknown, fresh?: boolean): void
  dispose(): void
}

const HEARTBEAT_MIN_MS = 1_000
const HEARTBEAT_MAX_MS = 600_000
const HEARTBEAT_DEFAULT_MS = 60_000
const HEARTBEAT_MAX_FAILURES = 3

const REVERSE_CHILD_DENIED_TOOLS: ReadonlySet<string> = new Set([
  'ask_user_question',
  'plugin_manager',
  'present',
  'ralph',
  'workflow',
])

interface ReverseGuardExecutionLike {
  readonly name?: unknown
  readonly agent?: unknown
}

/**
 * Enforce plane tool boundaries at execution time: Subworkers (depth >= 3)
 * cannot spawn further agents, and delegated planes write Question nodes instead
 * of calling root-only UI/control tools.
 */
export function reverseRoleGuard(
  execution: ReverseGuardExecutionLike,
  sessions?: SessionsLike,
): string | undefined {
  const name = typeof execution.name === 'string' ? execution.name : ''
  if (name.length === 0) return undefined
  const agent = isRecord(execution.agent) ? execution.agent : undefined
  const session = isRecord(agent?.session) ? agent.session : undefined
  if (session === undefined) return undefined
  const depth = sessionDepth(session as never, sessions as never)
  if (depth <= 0) return undefined
  if (depth >= 3 && name.startsWith('subagent')) {
    return `REVERSE_DENIED:PLANE_DENIED: subworker (depth ${depth}) cannot use ${name}; finish the assigned slice and report back`
  }
  if (REVERSE_CHILD_DENIED_TOOLS.has(name)) {
    return name === 'ask_user_question'
      ? 'REVERSE_DENIED:PLANE_DENIED: only Steward may use ask_user_question; record a Question node via reverse_board instead'
      : `REVERSE_DENIED:PLANE_DENIED: delegated reverse plane cannot use ${name}`
  }
  return undefined
}

/**
 * Decide whether the root Steward actually needs a wakeup turn. Idle runs
 * (no active claims, no pending handoffs/finish proposals, no new deadline or
 * budget exhaustion) and runs currently making progress skip the turn. A live
 * claim that has not written evidence yet is observation noise: silence alone
 * never wakes Steward or interrupts the worker.
 */
export function evaluateHeartbeatWake(
  state: Partial<ReverseState> | undefined,
  now: number,
): { readonly wake: boolean; readonly key: string } {
  if (state === undefined) return { wake: false, key: '' }
  const claims = Object.values(state.claims ?? {})
  const activeClaims = claims.filter(claim => claim.status === 'active')
  const expiredClaims = activeClaims.filter(claim => claim.expiresAt <= now)
  const pendingHandoffs = Object.values(state.handoffs ?? {}).filter(item => item.status === 'requested')
  const proposedFinish = state.finish?.status === 'proposed'
    && (typeof state.lastFactSeq !== 'number' || state.lastFactSeq <= state.finish.proposedSeq)
  const deadlineRaw = state.budget?.deadline
  const deadlineAt = typeof deadlineRaw === 'string' ? Date.parse(deadlineRaw) : Number.NaN
  const deadlineExceeded = Number.isFinite(deadlineAt) && now >= deadlineAt
  const maxActions = state.budget?.maxActions
  const actionsUsed = Object.values(state.routes ?? {}).reduce((sum, stat) => sum + (stat.attempts ?? 0), 0)
  const budgetExhausted = typeof maxActions === 'number' && maxActions > 0 && actionsUsed >= maxActions
  const gateActions = activeClaims.length === 0
    && state.stop === undefined
    && state.finish?.status !== 'settled'
    && state.goal !== undefined
    && state.nodes !== undefined
    && state.routes !== undefined
    ? computeFrontier(state as ReverseState, { limit: 1000, eliteCap: 1000, excludeClaimed: true, now })
      .filter(isGateAction)
    : []

  const signals: string[] = []
  if (expiredClaims.length > 0) signals.push(`expired:${expiredClaims.map(claim => `${claim.actionId}:${claim.fencing}`).sort().join(',')}`)
  if (pendingHandoffs.length > 0) signals.push(`handoff:${pendingHandoffs.map(item => item.id).sort().join(',')}`)
  if (proposedFinish) signals.push(`finish:${state.finish?.proposedSeq ?? 0}:${(state.finish?.findingIds ?? []).join(',')}`)
  if (deadlineExceeded) signals.push(`deadline:${deadlineRaw ?? ''}`)
  if (budgetExhausted) signals.push(`budget:${maxActions ?? 0}:${actionsUsed}`)
  if (gateActions.length > 0) signals.push(`gate:${gateActions.map(action => `${action.actionType}:${action.targetId}`).sort().join(',')}`)
  if (signals.length === 0) return { wake: false, key: '' }
  return { wake: true, key: signals.join('|') }
}

function asAgent(value: unknown): AgentLike | undefined {
  return isRecord(value) ? value as AgentLike : undefined
}

function heartbeatMessage(): unknown {
  return createUserMessage({
    content: [{
      type: 'text',
      text: 'Reverse Steward heartbeat: call reverse_board watchdog, then frontier only for a real action item. A live claim with no new evidence is observation noise: do not hand off, steer, wake, or stop it because watchdog reports stalled or secondsSinceProgress grows. Act on an expired claim, pending handoff, proposed finish, a newly verified Finding, an observed/reproduced Finding with no active reproduce/verify claim, an open Question, deadline/budget exhaustion, or an explicit holder failure. If a required criterion is still uncovered, route a Cell or stop; do not declare completion from shell-only work. Do not poll or wait.',
    }],
    source: {
      kind: PLUGIN_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary('Reverse Steward watchdog heartbeat.'),
    },
  })
}

/**
 * Wake only the root Steward. The timer never mutates the graph or reassigns work;
 * it queues one deduplicated follow-up so the model performs watchdog and routing.
 */
export function installStewardHeartbeat(host: ReverseHost, options: StewardHeartbeatOptions = {}): StewardHeartbeat {
  const requestedInterval = options.intervalMs ?? HEARTBEAT_DEFAULT_MS
  const intervalMs = Number.isFinite(requestedInterval)
    ? Math.max(HEARTBEAT_MIN_MS, Math.min(HEARTBEAT_MAX_MS, Math.trunc(requestedInterval)))
    : HEARTBEAT_DEFAULT_MS
  const storeFor = options.storeFor ?? ((runId: string) => openReverseStore(runId))
  const runExists = options.runExists ?? ((runId: string) => reverseRunExists(runId))
  const now = options.now ?? (() => Date.now())
  const sessions = () => host.get('sessions') as SessionsLike | undefined
  const isArchived = (sessionId: string): boolean => {
    const registry = host.get('workspaceRegistry')
    return isRecord(registry) && Array.isArray(registry.archivedSessionIds)
      && registry.archivedSessionIds.includes(sessionId)
  }
  const active = new Map<object, () => void>()
  const states = new Map<object, {
    readonly sessionId: string
    paused: boolean
    failures: number
    heartbeatAwaiting: boolean
    heartbeatTurn: boolean
    milestonesInitialized: boolean
  }>()
  const disposedAgents = new WeakSet<object>()
  let disposed = false

  function stop(agent: object): void {
    const dispose = active.get(agent)
    if (dispose === undefined) return
    active.delete(agent)
    states.delete(agent)
    dispose()
  }

  function start(runId: string, rawAgent: unknown, fresh = true): void {
    const agent = asAgent(rawAgent)
    if (disposed || agent === undefined || active.has(agent) || disposedAgents.has(agent)) return
    if (typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function' || typeof agent.ctx?.effect !== 'function') return
    let pending = false
    let stopped = false
    let lastStaticWakeKey = ''
    const session = isRecord(agent.session) ? agent.session : undefined
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    const state = {
      sessionId,
      paused: false,
      failures: 0,
      heartbeatAwaiting: false,
      heartbeatTurn: false,
      milestonesInitialized: fresh,
    }
    states.set(agent, state)
    const seenVerified = new Set<string>()
    const seenQuestions = new Set<string>()
    let disposeEffect: (() => void) | undefined
    let disposeTimer: (() => void) | undefined
    const stopAgent = () => {
      if (stopped) return
      stopped = true
      states.delete(agent)
      disposeEffect?.()
    }
    const pulse = async (): Promise<void> => {
      if (pending || stopped || state.paused || state.heartbeatAwaiting || state.heartbeatTurn) return
      pending = true
      try {
        if (isArchived(state.sessionId)) {
          stopAgent()
          active.delete(agent)
          return
        }
        // Never inject a heartbeat into an active round: wait for the Steward to
        // finish, then judge the fresh state and deliver at a turn boundary.
        await agent.whenIdle?.()
        if (stopped || disposed) return
        if (isArchived(state.sessionId)) {
          stopAgent()
          active.delete(agent)
          return
        }
        const store = await storeFor(runId)
        if (stopped || disposed) return
        if (store.state.stop !== undefined || store.state.finish?.status === 'settled') {
          stopAgent()
          active.delete(agent)
          return
        }
        const freshMilestones: string[] = []
        for (const node of Object.values(store.state.nodes ?? {})) {
          if (node.kind === 'Finding' && node.status === 'verified') {
            if (!seenVerified.has(node.id)) seenVerified.add(node.id)
            else continue
            if (state.milestonesInitialized) freshMilestones.push(`verified:${node.id}`)
          }
          if (node.kind === 'Question' && node.status !== 'closed' && node.status !== 'cancelled') {
            if (!seenQuestions.has(node.id)) seenQuestions.add(node.id)
            else continue
            if (state.milestonesInitialized) freshMilestones.push(`question:${node.id}`)
          }
        }
        state.milestonesInitialized = true
        const decision = evaluateHeartbeatWake(store.state, now())
        if (!decision.wake && freshMilestones.length === 0) return
        if (decision.wake && decision.key === lastStaticWakeKey && freshMilestones.length === 0) return
        if (decision.wake) lastStaticWakeKey = decision.key
        state.heartbeatAwaiting = true
        agent.followup?.(heartbeatMessage())
      } finally {
        pending = false
      }
    }
    let effect: unknown
    try {
      effect = agent.ctx.effect(() => {
        const timer = setInterval(() => {
          void pulse().catch(error => host.logger?.warn?.(`[dsh-chatgpt-subscription] reverse Steward heartbeat failed: ${error instanceof Error ? error.message : String(error)}`))
        }, intervalMs)
        disposeTimer = () => clearInterval(timer)
        return disposeTimer
      })
    } catch (error) {
      host.logger?.warn?.(`[dsh-chatgpt-subscription] reverse Steward heartbeat could not start: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    disposeEffect = typeof effect === 'function' ? effect as () => void : disposeTimer
    active.set(agent, stopAgent)
  }

  const releaseCreated = typeof host.on === 'function'
    ? host.on('agent/created', (payload) => {
      const agent = asAgent(payload.agent)
      const session = agent?.session
      if (!isRecord(session)) return
      const available = sessions()
      if (sessionDepth(session as never, available as never) > 0) return
      const runId = rootSessionId(session as never, available as never)
      if (runId.length === 0) return
      void runExists(runId).then(exists => { if (exists) start(runId, agent, false) }).catch(error => {
        host.logger?.warn?.(`[dsh-chatgpt-subscription] reverse run probe failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    })
    : undefined
  const releaseDisposed = typeof host.on === 'function'
    ? host.on('agent/disposed', (payload) => {
      if (!isRecord(payload.agent)) return
      disposedAgents.add(payload.agent)
      stop(payload.agent)
    })
    : undefined
  const sessionOn = host.on as unknown as
    | ((event: 'session/event', listener: (session: unknown, event: unknown) => void) => unknown)
    | undefined
  const releaseSession = typeof sessionOn === 'function'
    ? sessionOn('session/event', (rawSession, rawEvent) => {
      const sessionId = isRecord(rawSession) && typeof rawSession.id === 'string' ? rawSession.id : ''
      const event = isRecord(rawEvent) ? rawEvent : undefined
      const data = isRecord(event?.data) ? event.data : undefined
      for (const state of states.values()) {
        if (state.sessionId !== sessionId) continue
        if (event?.type === 'turn/start') {
          const startedByHeartbeat = state.heartbeatAwaiting && !state.paused
          state.paused = false
          state.failures = 0
          state.heartbeatTurn = startedByHeartbeat
          state.heartbeatAwaiting = false
          continue
        }
        if (event?.type !== 'turn/end') continue
        const reason = isRecord(data?.reason) ? data.reason : undefined
        const kind = typeof reason?.kind === 'string' ? reason.kind : ''
        if (kind === 'aborted') state.paused = true
        if (state.heartbeatTurn) {
          state.heartbeatTurn = false
          if (kind === 'completed') state.failures = 0
          else state.failures += 1
          if (state.failures >= HEARTBEAT_MAX_FAILURES) state.paused = true
        }
      }
    })
    : undefined

  return {
    start,
    dispose() {
      disposed = true
      for (const agent of [...active.keys()]) stop(agent)
      if (typeof releaseCreated === 'function') releaseCreated()
      if (typeof releaseDisposed === 'function') releaseDisposed()
      if (typeof releaseSession === 'function') releaseSession()
    },
  }
}

interface ToolsRegistryLike {
  register(tool: unknown): unknown
  guard?(guard: (execution: ReverseGuardExecutionLike) => string | undefined): (() => void) | undefined
}

export function installReverseBoard(host: ReverseHost, options: StewardHeartbeatOptions = {}): () => void {
  const tools = host.get('tools') as Partial<ToolsRegistryLike> | undefined
  if (tools === undefined || typeof tools.register !== 'function') {
    host.logger?.info?.('[dsh-chatgpt-subscription] reverse-board inactive: no tools registry')
    return () => undefined
  }
  const sessions = () => host.get('sessions') as SessionsLike | undefined
  let disposeGuard: (() => void) | undefined
  if (typeof tools.guard === 'function') {
    try {
      disposeGuard = tools.guard(execution => reverseRoleGuard(execution, sessions()))
    } catch (error) {
      host.logger?.warn?.(`[dsh-chatgpt-subscription] reverse role guard could not be installed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const heartbeat = installStewardHeartbeat(host, options)
  const dispose = tools.register(createReverseTool({
    sessions: sessions as never,
    onInitialized: heartbeat.start,
  }))
  host.logger?.info?.(`[dsh-chatgpt-subscription] ${REVERSE_BOARD_TOOL} mounted by the reverse preset`)
  return () => {
    const releaseGuard = disposeGuard
    disposeGuard = undefined
    releaseGuard?.()
    heartbeat.dispose()
    if (typeof dispose === 'function') dispose()
  }
}

export { REVERSE_BOARD_TOOL }
