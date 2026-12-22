/** Managed worker adapter: pool routes first, then the default subagent model; worker presets follow remaining depth. */
import { liveSubagentModelSelectionPreference, effectiveAllowedRoutes } from '../guards/subagent-model-authorization.ts'
import type { SwarmState, SwarmTask, SwarmRoute } from './model.ts'

export interface SwarmWorkerRequest {
  readonly agent: unknown
  readonly task: SwarmTask
  readonly state: SwarmState
  readonly route: SwarmRoute
  readonly signal: AbortSignal
}
export interface SwarmWorkerOutcome { memberId?: string; summary: string; stopReason?: string }
export type SwarmWorkerRunner = (request: SwarmWorkerRequest) => Promise<SwarmWorkerOutcome>

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}
function safeGet(host: unknown, name: string): unknown {
  try { return (host as { get?: (name: string) => unknown })?.get?.(name) } catch { return undefined }
}
function normalizedRoute(value: unknown): SwarmRoute | undefined {
  const route = recordOf(value)
  if (route === undefined) return undefined
  const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
  const model = typeof route.model === 'string' ? route.model.trim() : ''
  return provider === '' || model === '' ? undefined : { provider, model }
}
function routeKey(route: SwarmRoute): string { return route.provider + '/' + route.model }
function dedupeRoutes(values: readonly unknown[]): SwarmRoute[] {
  const selected: SwarmRoute[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const route = normalizedRoute(value)
    if (route === undefined) continue
    const key = routeKey(route)
    if (seen.has(key)) continue
    seen.add(key)
    selected.push(route)
  }
  return selected
}

/** The subagent default setting: an explicit route, otherwise inheritance of this agent's live route. */
export function defaultSubagentRoute(agent: unknown): SwarmRoute | undefined {
  const record = recordOf(agent)
  try {
    const current = normalizedRoute((record?.model as { current?: () => unknown } | undefined)?.current?.())
    if (current !== undefined) return current
  } catch { /* fall through to the session creation route */ }
  const session = recordOf(record?.session)
  const header = recordOf(session?.header)
  const options = recordOf(session?.options)
  return normalizedRoute(header?.provider !== undefined ? header : options)
}

/** Pool routes win while non-empty; an empty/disabled pool falls back to the default subagent setting. */
export function resolveSwarmRoutes(host: unknown, agent: unknown): SwarmRoute[] {
  const preference = liveSubagentModelSelectionPreference(host)
  let routes: readonly SwarmRoute[] | undefined
  if (preference !== undefined) {
    const sessions = safeGet(host, 'sessions')
    try { routes = effectiveAllowedRoutes(agent as never, preference, sessions as never, 'session') } catch { routes = undefined }
    if (routes === undefined || routes.length === 0) routes = preference.allowedModels
    const pool = dedupeRoutes(routes ?? [])
    if (pool.length > 0) return pool
  }
  const fallback = normalizedRoute(preference?.defaultModel) ?? defaultSubagentRoute(agent)
  return fallback === undefined ? [] : [fallback]
}

function outputText(output: unknown): string {
  if (!Array.isArray(output)) return typeof output === 'string' ? output : ''
  return output.map((block) => {
    const record = recordOf(block)
    return record !== undefined && record.type === 'text' && typeof record.text === 'string' ? record.text : ''
  }).filter(Boolean).join('\n').trim()
}

function integerDepth(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}
/** Depth recorded by the managed subagent runtime; runtime options may deepen but never lower it. */
export function delegationDepthOf(agent: unknown): number {
  const record = recordOf(agent)
  const session = recordOf(record?.session)
  const header = recordOf(session?.header)
  const options = recordOf(record?.options)
  return Math.max(integerDepth(header?.delegationDepth), integerDepth(options?.subagentDepth))
}

/** Only a launched swarm lead receives the policy preset; exhausted workers get the plain direct preset. */
export function workerPreset(childDepth: number, state: SwarmState): { agentPreset: 'swarm' | 'direct'; nestedAllowed: boolean } {
  const nestedAllowed = childDepth < state.limits.maxDepth
  return { agentPreset: nestedAllowed ? 'swarm' : 'direct', nestedAllowed }
}

/** A normal worker is direct-only; a worker with remaining configured depth may lead its own nested swarm. */
export function workerPrompt(task: SwarmTask, state: SwarmState, nestedAllowed = false): string {
  const role = nestedAllowed
    ? 'You are a worker for the parent swarm and also the lead of any nested swarm you open in your own session. Use the assigned brief as the already-clarified scope: do not interview the user. You may call swarm_board inside your own session when a nested decomposition is genuinely useful; never mutate or accept the parent swarm. Keep nesting within the remaining configured depth; leaf workers must execute directly.'
    : 'You are a worker, not a lead. The swarm policy is disabled for this task and swarm_board is not available. Perform the task directly with your own tools and do not delegate or spawn another swarm or subagent.'
  return [
    '[Swarm worker task]',
    `Swarm: ${state.goal}`,
    `Task: ${task.id} — ${task.title}`,
    `Role: ${task.role}`,
    `Brief: ${task.brief}`,
    task.dependsOn.length > 0 ? `Completed prerequisites: ${task.dependsOn.join(', ')}` : 'Prerequisites: none',
    task.writeScope.length > 0 ? `Write scope: ${task.writeScope.join(', ')}` : 'Write scope: the paths named in the brief; do not widen it',
    'Acceptance criteria for the whole swarm:',
    ...state.criteria.map(item => `- [${item.id}] ${item.text}`),
    '',
    role,
    'Do not overwrite files outside your write scope. Keep other workers\' edits intact.',
    'Return a compact result: what you changed or found, commands/checks run, exact evidence paths or output, and any remaining risk. Do not claim an ancestor swarm is accepted; only its own lead can accept it.',
  ].join('\n')
}

export function createSwarmWorkerRunner(host: unknown, _fallbackRootSession?: string): SwarmWorkerRunner {
  return async ({ agent, task, state, route, signal }) => {
    const subagents = safeGet(host, 'subagents') as {
      getProvider?: (name: string) => unknown
      startActivation?: (spec: Record<string, unknown>) => Promise<{ childId?: unknown; name?: unknown; result?: Promise<unknown> }>
    } | undefined
    if (subagents === undefined || typeof subagents.startActivation !== 'function' || typeof subagents.getProvider !== 'function') {
      throw new Error('swarm worker unavailable: this host does not expose the managed subagents service')
    }
    if (subagents.getProvider('spawn') === undefined) throw new Error('swarm worker unavailable: the managed "spawn" subagent provider is not registered')
    const childDepth = delegationDepthOf(agent) + 1
    const { agentPreset, nestedAllowed } = workerPreset(childDepth, state)
    const started = await subagents.startActivation({
      provider: 'spawn',
      label: `swarm:${task.id}`,
      prompt: [{ type: 'text', text: workerPrompt(task, state, nestedAllowed) }],
      parent: agent,
      signal,
      delivery: 'caller',
      agentPreset,
      agentOptions: { provider: route.provider, model: route.model },
      maxDepth: state.limits.maxDepth,
    })
    if (started === undefined || started.result === undefined) throw new Error('swarm worker did not return a completion handle')
    const result = recordOf(await started.result) ?? {}
    const stopReason = typeof result.stopReason === 'string' ? result.stopReason : undefined
    const summary = outputText(result.output)
    const diagnostic = typeof result.diagnostic === 'string' ? result.diagnostic.trim() : ''
    if (stopReason !== undefined && stopReason !== 'completed') {
      throw new Error(diagnostic || summary || `worker stopped with ${stopReason}`)
    }
    return {
      ...(typeof started.childId === 'string' ? { memberId: started.childId } : typeof started.name === 'string' ? { memberId: started.name } : {}),
      summary: summary || (diagnostic || '(worker returned no text)'),
      ...(stopReason === undefined ? {} : { stopReason }),
    }
  }
}
