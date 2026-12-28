/** Process-wide live swarm boards shared by the preset-scoped tool and the host read route. */
import type { SwarmLimits } from '../../../shared/swarm-config.ts'
import type { SwarmRole, SwarmState } from './model.ts'

export interface SwarmRouteHealth {
  consecutiveFailures: number
  cooldownUntil: number
  lastFailureAt?: number
}

export interface SwarmWorkerRoleRecord {
  role: SwarmRole
  taskId: string
  instanceId?: string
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
  tasks: Map<string, SwarmTaskControl>
}

export interface SwarmRegistry {
  readonly boards: Map<string, SwarmState>
  readonly controllers: Map<string, AbortController>
  limitsSource?: () => SwarmLimits
  runSettledSource?: (sessionId: string) => void
  routeHealth?: Map<string, SwarmRouteHealth>
  workerRoles?: Map<string, SwarmWorkerRoleRecord>
  workerSessions?: Map<string, SwarmWorkerSessionRecord>
  runs?: Map<string, SwarmActiveRun>
}

const REGISTRY_KEY = Symbol.for('@eddyskywalker/dsh-chatgpt-subscription/swarm-registry-v1')

/** Lazily attach runtime-only maps so tests can pass minimal {boards, controllers} registries. */
export function ensureSwarmRuntimeMaps(registry: SwarmRegistry): {
  routeHealth: Map<string, SwarmRouteHealth>
  workerRoles: Map<string, SwarmWorkerRoleRecord>
  workerSessions: Map<string, SwarmWorkerSessionRecord>
  runs: Map<string, SwarmActiveRun>
} {
  registry.routeHealth ??= new Map<string, SwarmRouteHealth>()
  registry.workerRoles ??= new Map<string, SwarmWorkerRoleRecord>()
  registry.workerSessions ??= new Map<string, SwarmWorkerSessionRecord>()
  registry.runs ??= new Map<string, SwarmActiveRun>()
  return {
    routeHealth: registry.routeHealth,
    workerRoles: registry.workerRoles,
    workerSessions: registry.workerSessions,
    runs: registry.runs,
  }
}

const MAX_RETAINED_WORKER_SESSIONS = 4096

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
