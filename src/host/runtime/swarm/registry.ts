/** Process-wide live swarm boards shared by the preset-scoped tool and the host routes. */
import type { SwarmLimits } from '../../../shared/swarm-config.ts'
import type { SubagentRoleModelsDto } from '../../../shared/contracts.ts'
import type { OrchestrationSettings } from '../../../shared/orchestration.ts'
import type { SwarmRole, SwarmState } from './model.ts'

export interface SwarmRouteHealth {
  consecutiveFailures: number
  cooldownUntil: number
  lastFailureAt?: number
}

export interface SwarmWorkerRoleRecord {
  role: SwarmRole
  taskId: string
  depth?: number
  instanceId?: string
  enforceReadOnly?: boolean
  writeScope?: readonly string[]
  ancestorScopes?: readonly (readonly string[])[]
  cwd?: string
}

/** A member this runtime started. Retained after settlement so delayed host notices can be recognized. */
export interface SwarmWorkerSessionRecord {
  ownerSessionId: string
  label: string
}

/** Per-running-task control that interrupts only that child session. Never serialized onto state. */
export interface SwarmTaskControl {
  cancel: (reason: string) => void
  /** Current member session, only while its attempt is still live and not unwinding. */
  activeMemberId: () => string | undefined
}

export interface SwarmActiveRun {
  budget?: { active: number; limit: number }
  instanceId?: string
  stopping?: boolean
  tasks: Map<string, SwarmTaskControl>
}

export interface SwarmSessionAgentEntry {
  agent: unknown
  /** Optional callback to relaunch a retried board using the host tool's configured runner and routes. */
  redispatch?: () => boolean
}

export interface SwarmRegistry {
  readonly boards: Map<string, SwarmState>
  readonly controllers: Map<string, AbortController>
  limitsSource?: () => SwarmLimits
  orchestrationSource?: () => OrchestrationSettings
  roleModelsSource?: () => Readonly<SubagentRoleModelsDto> | undefined
  runSettledSource?: (sessionId: string) => void
  routeHealth?: Map<string, SwarmRouteHealth>
  workerRoles?: Map<string, SwarmWorkerRoleRecord>
  workerSessions?: Map<string, SwarmWorkerSessionRecord>
  runs?: Map<string, SwarmActiveRun>
  sessionAgents?: Map<string, SwarmSessionAgentEntry>
  rootGuardCount?: number
  persistSource?: () => void
}

const REGISTRY_KEY = Symbol.for('@eddyskywalker/dsh-chatgpt-subscription/swarm-registry-v1')

export const MAX_RETAINED_BOARDS = 256
const MAX_RETAINED_WORKER_SESSIONS = 4096

/** Lazily attach runtime-only maps so tests can pass minimal {boards, controllers} registries. */
export function ensureSwarmRuntimeMaps(registry: SwarmRegistry): {
  routeHealth: Map<string, SwarmRouteHealth>
  workerRoles: Map<string, SwarmWorkerRoleRecord>
  workerSessions: Map<string, SwarmWorkerSessionRecord>
  runs: Map<string, SwarmActiveRun>
  sessionAgents: Map<string, SwarmSessionAgentEntry>
} {
  registry.routeHealth ??= new Map<string, SwarmRouteHealth>()
  registry.workerRoles ??= new Map<string, SwarmWorkerRoleRecord>()
  registry.workerSessions ??= new Map<string, SwarmWorkerSessionRecord>()
  registry.runs ??= new Map<string, SwarmActiveRun>()
  registry.sessionAgents ??= new Map<string, SwarmSessionAgentEntry>()
  return {
    routeHealth: registry.routeHealth,
    workerRoles: registry.workerRoles,
    workerSessions: registry.workerSessions,
    runs: registry.runs,
    sessionAgents: registry.sessionAgents,
  }
}

/** Remember a worker before its result can arrive. A bounded tail is enough for late notifications. */
export function rememberSwarmWorker(registry: SwarmRegistry, memberId: string, ownerSessionId: string, taskId: string): void {
  const sessions = ensureSwarmRuntimeMaps(registry).workerSessions
  sessions.delete(memberId)
  sessions.set(memberId, { ownerSessionId, label: `swarm:${taskId}` })
  while (sessions.size > MAX_RETAINED_WORKER_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined) break
    sessions.delete(oldest)
  }
}

/** Insert or refresh a board with LRU eviction; live boards are never evicted. */
export function rememberSwarmBoard(
  registry: SwarmRegistry,
  sessionId: string,
  state: SwarmState,
  maxBoards = MAX_RETAINED_BOARDS,
  persist = true,
): void {
  const boards = registry.boards
  boards.delete(sessionId)
  boards.set(sessionId, state)
  if (boards.size > maxBoards) {
    for (const [id, candidate] of boards) {
      if (boards.size <= maxBoards) break
      if (id === sessionId) continue
      if (registry.controllers.has(id) || candidate.tasks.some(task => task.status === 'running')) continue
      boards.delete(id)
      registry.sessionAgents?.delete(id)
    }
  }
  if (persist) scheduleSwarmPersist(registry)
}

export function scheduleSwarmPersist(registry: SwarmRegistry): void {
  try { registry.persistSource?.() } catch { /* persistence is best-effort */ }
}

export function swarmRegistry(): SwarmRegistry {
  const holder = globalThis as unknown as Record<PropertyKey, unknown>
  let value = holder[REGISTRY_KEY] as SwarmRegistry | undefined
  if (value === undefined) {
    value = {
      boards: new Map<string, SwarmState>(),
      controllers: new Map<string, AbortController>(),
      routeHealth: new Map<string, SwarmRouteHealth>(),
      workerRoles: new Map<string, SwarmWorkerRoleRecord>(),
      workerSessions: new Map<string, SwarmWorkerSessionRecord>(),
      runs: new Map<string, SwarmActiveRun>(),
      sessionAgents: new Map<string, SwarmSessionAgentEntry>(),
      rootGuardCount: 0,
    }
    holder[REGISTRY_KEY] = value
  }
  ensureSwarmRuntimeMaps(value)
  return value
}

/** The plugin owns this provider; the swarm tool never reads the host-wide subagent limits. */
export function setSwarmLimitsSource(source: (() => SwarmLimits) | undefined): () => void {
  const registry = swarmRegistry()
  const previous = registry.limitsSource
  registry.limitsSource = source
  return () => {
    if (registry.limitsSource === source) registry.limitsSource = previous
  }
}

/** Let wait-time cache maintenance release its timer as soon as the whole swarm queue drains. */
export function setSwarmRunSettledSource(source: ((sessionId: string) => void) | undefined): () => void {
  const registry = swarmRegistry()
  const previous = registry.runSettledSource
  registry.runSettledSource = source
  return () => {
    if (registry.runSettledSource === source) registry.runSettledSource = previous
  }
}

/** Reuse the plugin's existing subagentRoleModels map for swarm role routing. */
export function setSwarmRoleModelsSource(source: (() => Readonly<SubagentRoleModelsDto> | undefined) | undefined): () => void {
  const registry = swarmRegistry()
  const previous = registry.roleModelsSource
  registry.roleModelsSource = source
  return () => {
    if (registry.roleModelsSource === source) registry.roleModelsSource = previous
  }
}

export function setOrchestrationSource(source: () => OrchestrationSettings): () => void {
  const registry = swarmRegistry()
  const previous = registry.orchestrationSource
  registry.orchestrationSource = source
  return () => {
    if (registry.orchestrationSource === source) registry.orchestrationSource = previous
  }
}
