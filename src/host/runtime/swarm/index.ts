/** Preset-mounted swarm coordinator registration. */
import { createSwarmBoardTool, SWARM_BOARD_TOOL } from './tool.ts'

interface ToolsRegistry { register(tool: unknown): unknown }
interface SwarmHost { get(name: string): unknown; logger?: { info?(message: string): void } }

export function installSwarmBoard(host: SwarmHost): () => void {
  let tools: ToolsRegistry | undefined
  try { tools = host.get('tools') as ToolsRegistry | undefined } catch { tools = undefined }
  if (tools === undefined || typeof tools.register !== 'function') return () => undefined
  const dispose = tools.register(createSwarmBoardTool({ host }))
  host.logger?.info?.(`[dsh-chatgpt-subscription] ${SWARM_BOARD_TOOL} mounted by the swarm preset`)
  return () => { if (typeof dispose === 'function') dispose() }
}
