import type { SwarmRole, SwarmRoute } from './swarm-types.ts'

export const EXECUTION_MODES = ['auto', 'lead', 'delegate', 'swarm', 'strict'] as const
export const COMPETITION_MODES = ['auto', 'off', 'prefer'] as const
export const SWARM_STRATEGIES = ['auto', 'parallel', 'explore', 'tournament', 'adversarial'] as const
export const ROUTING_MODES = ['fixed', 'parent', 'balanced', 'diverse'] as const
export const MEMBER_ROLES = ['builder', 'scout', 'architect', 'critic', 'uiux'] as const
export const MAX_ROLE_CANDIDATES = 8
export type SwarmStrategy = typeof SWARM_STRATEGIES[number]

export interface OrchestrationSettings {
  execution: typeof EXECUTION_MODES[number]
  competition: typeof COMPETITION_MODES[number]
  candidateLimit: 2 | 3
  strategy: SwarmStrategy
  routing: typeof ROUTING_MODES[number]
  candidates: Partial<Record<SwarmRole, SwarmRoute[]>>
}

export function defaultOrchestration(): OrchestrationSettings {
  return { execution: 'auto', competition: 'auto', candidateLimit: 2, strategy: 'auto', routing: 'fixed', candidates: {} }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Reject malformed choices as a unit. Candidate lists grant per-role access, not an open model pool. */
export function parseOrchestration(value: unknown): OrchestrationSettings | undefined {
  const raw = object(value)
  const candidates = object(raw?.candidates)
  if (!raw || !candidates) return undefined
  const prefs = defaultOrchestration()
  const execution = EXECUTION_MODES.find(v => v === raw.execution)
  const competition = COMPETITION_MODES.find(v => v === raw.competition)
  const strategy = SWARM_STRATEGIES.find(v => v === raw.strategy)
  const routing = ROUTING_MODES.find(v => v === raw.routing)
  if (!execution || !competition || !strategy || !routing || (raw.candidateLimit !== 2 && raw.candidateLimit !== 3)) return undefined
  if (competition === 'off' && strategy === 'tournament') return undefined
  if (Object.keys(candidates).some(key => !MEMBER_ROLES.some(role => role === key))) return undefined
  for (const role of MEMBER_ROLES) {
    const choices = candidates[role]
    if (choices === undefined) continue
    if (!Array.isArray(choices) || choices.length > MAX_ROLE_CANDIDATES) return undefined
    const routes: SwarmRoute[] = []
    for (const choice of choices) {
      const row = object(choice)
      if (!row || typeof row.provider !== 'string' || typeof row.model !== 'string') return undefined
      const provider = row.provider.trim()
      const model = row.model.trim()
      if (!provider || !model || provider.length > 160 || model.length > 320 || /[\x00-\x1f\x7f]/.test(provider + model)) return undefined
      if (!routes.some(r => r.provider === provider && r.model === model)) routes.push({ provider, model })
    }
    if (routes.length) prefs.candidates[role] = routes
  }
  return { execution, competition, candidateLimit: raw.candidateLimit, strategy, routing, candidates: prefs.candidates }
}
