/** Preset-mounted swarm coordinator registration. */
import { createSwarmBoardTool, SWARM_BOARD_TOOL } from './tool.ts'
import { swarmRegistry, type SwarmRegistry } from './registry.ts'

export { installSwarmContinuationGuard } from './continuation-guard.ts'

interface ToolsRegistry {
  register(tool: unknown): unknown
  guard?(guard: (exec: { name?: unknown; agent?: unknown }) => { reason: string } | undefined): unknown
}
interface SwarmHost { get(name: string): unknown; logger?: { info?(message: string): void } }

const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch', 'multi_edit', 'str_replace_editor', 'create_file', 'delete_file', 'move_file', 'notebook_edit'])

/** Host-level read-only gate for scout/critic sessions spawned by this board; leads and builders pass through. */
export function createSwarmReadOnlyGuard(registry: SwarmRegistry): (exec: { name?: unknown; agent?: unknown }) => { reason: string } | undefined {
  const WRITE_SET = WRITE_TOOL_NAMES
  return (exec) => {
    try {
      const roles = registry.workerRoles
      if (roles === undefined) return undefined
      const agent = typeof exec.agent === 'object' && exec.agent !== null ? exec.agent as Record<string, unknown> : undefined
      const session = agent !== undefined && typeof agent.session === 'object' && agent.session !== null ? agent.session as Record<string, unknown> : undefined
      const sessionId = typeof session?.id === 'string' ? session.id : typeof agent?.id === 'string' ? agent.id : ''
      if (sessionId === '') return undefined
      const rec = roles.get(sessionId)
      if (rec === undefined || (rec.role !== 'scout' && rec.role !== 'critic')) return undefined
      const name = typeof exec.name === 'string' ? exec.name : ''
      if (!WRITE_SET.has(name)) return undefined
      return { reason: `Swarm ${rec.role} task ${rec.taskId} is read-only by policy: tool "${name}" is blocked. Return your findings in your final message instead.` }
    } catch {
      return undefined
    }
  }
}

/** Install on the host/root context so independently mounted `direct` leaf sessions inherit the gate too. */
export function installSwarmReadOnlyGuard(host: unknown, registry: SwarmRegistry = swarmRegistry()): () => void {
  let tools: Pick<ToolsRegistry, 'guard'> | undefined
  try {
    tools = (host as { tools?: Pick<ToolsRegistry, 'guard'> } | undefined)?.tools
  } catch {
    return () => undefined
  }
  if (tools === undefined || typeof tools.guard !== 'function') return () => undefined
  let dispose: unknown
  try {
    dispose = tools.guard(createSwarmReadOnlyGuard(registry))
  } catch {
    return () => undefined
  }
  return typeof dispose === 'function' ? dispose as () => void : () => undefined
}

export function installSwarmBoard(host: SwarmHost): () => void {
  let tools: ToolsRegistry | undefined
  try { tools = host.get('tools') as ToolsRegistry | undefined } catch { tools = undefined }
  if (tools === undefined || typeof tools.register !== 'function') return () => undefined
  const registry = swarmRegistry()
  const dispose = tools.register(createSwarmBoardTool({ host, registry }))
  let disposeGuard: unknown
  if (typeof tools.guard === 'function') {
    try { disposeGuard = tools.guard(createSwarmReadOnlyGuard(registry)) } catch { disposeGuard = undefined }
  }
  host.logger?.info?.(`[dsh-chatgpt-subscription] ${SWARM_BOARD_TOOL} mounted by the swarm preset`)
  return () => {
    if (typeof disposeGuard === 'function') (disposeGuard as () => void)()
    if (typeof dispose === 'function') (dispose as () => void)()
  }
}
