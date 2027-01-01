import type { SwarmRole, SwarmRoute, SwarmState } from '../../shared/swarm-types.ts'
import type { OrchestrationSettings } from '../../shared/orchestration.ts'
import { matchOpenModelFamily } from './open-models/identity.ts'
import { isDeepSeekV41Flash } from './deepseek-v41-flash/match.ts'

/** Provisional tie-breakers only, never a capability or an authorization decision. */
const preferred: ReadonlyMap<string, readonly SwarmRole[]> = new Map([
  ['deepseek-v41', ['scout', 'critic']], ['deepseek-v4', ['scout', 'builder']],
  ['kimi-k32-flash', ['builder', 'scout']], ['kimi-k31', ['scout']],
  ['glm-54', ['builder']], ['minimax-m4', ['critic']], ['step-5', ['scout']],
  ['gpt-6.3-astra', ['scout', 'builder']], ['claude-fable-5-2', ['critic']],
  ['gemini-4-carbon', ['builder']],
])

function family(route: SwarmRoute): string {
  if (isDeepSeekV41Flash(route.model, route.provider)) return 'deepseek-v41'
  if (route.model === 'claude-fable-5.2') return 'claude-fable-5-2'
  return matchOpenModelFamily(route.model, route.provider) ?? route.model
}

/** Rank only already authorized, healthy routes. A single route always covers every role. */
export function chooseWorkerRoute(routes: readonly SwarmRoute[], state: SwarmState, role: SwarmRole,
  policy: OrchestrationSettings['routing']): SwarmRoute {
  if (routes.length === 1 || policy === 'fixed' || policy === 'parent') return routes[0]!
  const counts = routes.map(route => {
    const identity = family(route)
    let load = 0
    let used = 0
    for (const task of state.tasks) {
      if (!task.route) continue
      if (task.status === 'running' && task.route.provider === route.provider && task.route.model === route.model) load++
      if ((task.role === role || role === 'critic') && family(task.route) === identity) used++
    }
    const variety = policy === 'diverse' ? used : 0
    const fit = preferred.get(identity)?.includes(role) ? 1 : 0
    return { route, variety, load, fit }
  })
  return counts.sort((a, b) => a.variety - b.variety || a.load - b.load || b.fit - a.fit)[0]!.route
}
