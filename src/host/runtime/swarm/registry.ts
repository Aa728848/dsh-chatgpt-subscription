/** Process-wide live swarm boards shared by the preset-scoped tool and the host read route. */
import type { SwarmLimits } from '../../../shared/swarm-config.ts'
import type { SwarmState } from './model.ts'

export interface SwarmRegistry {
  readonly boards: Map<string, SwarmState>
  readonly controllers: Map<string, AbortController>
  limitsSource?: () => SwarmLimits
}

const REGISTRY_KEY = Symbol.for('@eddyskywalker/dsh-chatgpt-subscription/swarm-registry-v1')

export function swarmRegistry(): SwarmRegistry {
  const holder = globalThis as unknown as Record<PropertyKey, unknown>
  let value = holder[REGISTRY_KEY] as SwarmRegistry | undefined
  if (value === undefined) {
    value = { boards: new Map<string, SwarmState>(), controllers: new Map<string, AbortController>() }
    holder[REGISTRY_KEY] = value
  }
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
