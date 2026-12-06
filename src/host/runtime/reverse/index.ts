/**
 * Host installer for the reverse preset row.
 *
 * This module is imported only by src/entries/reverse-board.ts, which is mounted
 * only by presets/reverse. It is not imported by src/index.ts, so reverse_board
 * never appears in another preset's tool catalog.
 *
 * @module dsh-chatgpt-subscription/host/runtime/reverse/index
 */

import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { openReverseStore, reverseRunExists, type ReverseStore } from './store.ts'
import { createReverseTool, REVERSE_BOARD_TOOL, rootSessionId, sessionDepth } from './tool.ts'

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
  /** Wake interval; defaults to the persona's 90-second watchdog cadence. */
  readonly intervalMs?: number
  readonly storeFor?: (runId: string) => Promise<ReverseStore>
  readonly runExists?: (runId: string) => Promise<boolean>
}

export interface StewardHeartbeat {
  start(runId: string, agent: unknown): void
  dispose(): void
}

const HEARTBEAT_MIN_MS = 1_000
const HEARTBEAT_MAX_MS = 600_000
const HEARTBEAT_DEFAULT_MS = 90_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asAgent(value: unknown): AgentLike | undefined {
  return isRecord(value) ? value as AgentLike : undefined
}

function heartbeatMessage(): unknown {
  return createUserMessage({
    content: [{
      type: 'text',
      text: 'Reverse Steward heartbeat: call reverse_board watchdog, then frontier. If it reports a deadline, exhausted budget, a stalled route or needsHuman, stop or reroute; do not poll or wait.',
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
 * it queues one deduplicated follow-up so the model performs watchdog/rerouting.
 */
export function installStewardHeartbeat(host: ReverseHost, options: StewardHeartbeatOptions = {}): StewardHeartbeat {
  const requestedInterval = options.intervalMs ?? HEARTBEAT_DEFAULT_MS
  const intervalMs = Number.isFinite(requestedInterval)
    ? Math.max(HEARTBEAT_MIN_MS, Math.min(HEARTBEAT_MAX_MS, Math.trunc(requestedInterval)))
    : HEARTBEAT_DEFAULT_MS
  const storeFor = options.storeFor ?? ((runId: string) => openReverseStore(runId))
  const runExists = options.runExists ?? ((runId: string) => reverseRunExists(runId))
  const sessions = () => host.get('sessions') as SessionsLike | undefined
  const active = new Map<object, () => void>()
  const disposedAgents = new WeakSet<object>()
  let disposed = false

  function stop(agent: object): void {
    const dispose = active.get(agent)
    if (dispose === undefined) return
    active.delete(agent)
    dispose()
  }

  function start(runId: string, rawAgent: unknown): void {
    const agent = asAgent(rawAgent)
    if (disposed || agent === undefined || active.has(agent) || disposedAgents.has(agent)) return
    if (typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function' || typeof agent.ctx?.effect !== 'function') return
    let pending = false
    let stopped = false
    let disposeEffect: (() => void) | undefined
    let disposeTimer: (() => void) | undefined
    const stopAgent = () => {
      if (stopped) return
      stopped = true
      disposeEffect?.()
    }
    const pulse = async (): Promise<void> => {
      if (pending || stopped) return
      pending = true
      try {
        const store = await storeFor(runId)
        if (stopped || disposed) return
        if (store.state.stop !== undefined || store.state.finish?.status === 'settled') {
          stopAgent()
          active.delete(agent)
          return
        }
        agent.followup?.(heartbeatMessage())
        await agent.whenIdle?.()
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
      void runExists(runId).then(exists => { if (exists) start(runId, agent) }).catch(error => {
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

  return {
    start,
    dispose() {
      disposed = true
      for (const agent of [...active.keys()]) stop(agent)
      if (typeof releaseCreated === 'function') releaseCreated()
      if (typeof releaseDisposed === 'function') releaseDisposed()
    },
  }
}

interface ToolsRegistryLike {
  register(tool: unknown): unknown
}

export function installReverseBoard(host: ReverseHost, options: StewardHeartbeatOptions = {}): () => void {
  const tools = host.get('tools') as Partial<ToolsRegistryLike> | undefined
  if (tools === undefined || typeof tools.register !== 'function') {
    host.logger?.info?.('[dsh-chatgpt-subscription] reverse-board inactive: no tools registry')
    return () => undefined
  }
  const heartbeat = installStewardHeartbeat(host, options)
  const sessions = () => host.get('sessions') as SessionsLike | undefined
  const dispose = tools.register(createReverseTool({
    sessions: sessions as never,
    onInitialized: heartbeat.start,
  }))
  host.logger?.info?.(`[dsh-chatgpt-subscription] ${REVERSE_BOARD_TOOL} mounted by the reverse preset`)
  return () => {
    heartbeat.dispose()
    if (typeof dispose === 'function') dispose()
  }
}

export { REVERSE_BOARD_TOOL }
