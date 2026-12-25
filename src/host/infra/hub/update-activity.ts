interface UpdateAgentLike { readonly status?: unknown }
interface UpdateAgentRegistry { list?(): readonly UpdateAgentLike[] }
interface UpdateActivityContext {
  get?(name: string): unknown
  readonly agents?: unknown
}

/** Fail closed when the Host cannot prove that every live Agent is idle. */
export async function readUpdateActiveSessions(ctx: UpdateActivityContext): Promise<number | undefined> {
  try {
    const registry = ((typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents) as UpdateAgentRegistry | undefined
    if (registry === undefined || typeof registry.list !== 'function') return undefined
    const agents = registry.list()
    if (!Array.isArray(agents)) return undefined
    let active = 0
    for (const agent of agents) {
      if (agent.status === 'running') active += 1
      else if (agent.status !== 'idle') return undefined
    }
    return active
  } catch {
    return undefined
  }
}
