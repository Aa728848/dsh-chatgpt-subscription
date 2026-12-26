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

/** Per-running-task control that interrupts only that child session. Never serialized onto state. */
export interface SwarmTaskControl {
  cancel: (reason: string) => void
  /** Current member session, only while its attempt is still live and not unwinding. */
  activeMemberId: () => string | undefined
}

export interface SwarmActiveRun {
  tasks: Map<string, SwarmTaskControl>
  /** Resolves after the queue settles and all runtime ownership is released. */
  done?: Promise<void>
}

export interface SwarmRegistry {
  readonly boards: Map<string, SwarmState>
  readonly controllers: Map<string, AbortController>
  limitsSource?: () => SwarmLimits
  routeHealth?: Map<string, SwarmRouteHealth>
  workerRoles?: Map<string, SwarmWorkerRoleRecord>
  runs?: Map<string, SwarmActiveRun>
}

const REGISTRY_KEY = Symbol.for('@eddyskywalker/dsh-chatgpt-subscription/swarm-registry-v1')

/** Lazily attach runtime-only maps so tests can pass minimal {boards, controllers} registries. */
export function ensureSwarmRuntimeMaps(registry: SwarmRegistry): {
  routeHealth: Map<string, SwarmRouteHealth>
  workerRoles: Map<string, SwarmWorkerRoleRecord>
  runs: Map<string, SwarmActiveRun>
} {
  registry.routeHealth ??= new Map<string, SwarmRouteHealth>()
  registry.workerRoles ??= new Map<string, SwarmWorkerRoleRecord>()
  registry.runs ??= new Map<string, SwarmActiveRun>()
  return { routeHealth: registry.routeHealth, workerRoles: registry.workerRoles, runs: registry.runs }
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
