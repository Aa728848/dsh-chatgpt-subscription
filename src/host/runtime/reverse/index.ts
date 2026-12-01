/**
 * Host installer for the reverse preset row.
 *
 * This module is imported only by src/entries/reverse-board.ts, which is mounted
 * only by presets/reverse. It is not imported by src/index.ts, so reverse_board
 * never appears in another preset's tool catalog.
 *
 * @module dsh-chatgpt-subscription/host/runtime/reverse/index
 */

import { createReverseTool, REVERSE_BOARD_TOOL } from './tool.ts'

export interface ReverseHost {
  get(name: string): unknown
  logger?: {
    info?(message: string): void
    warn?(message: string): void
  }
}

interface ToolsRegistryLike {
  register(tool: unknown): unknown
}

interface SessionsLike {
  get(id: string): unknown
}

export function installReverseBoard(host: ReverseHost): () => void {
  const tools = host.get('tools') as Partial<ToolsRegistryLike> | undefined
  if (tools === undefined || typeof tools.register !== 'function') {
    host.logger?.info?.('[dsh-chatgpt-subscription] reverse-board inactive: no tools registry')
    return () => undefined
  }
  const sessions = () => host.get('sessions') as SessionsLike | undefined
  const dispose = tools.register(createReverseTool({ sessions: sessions as never }))
  host.logger?.info?.(`[dsh-chatgpt-subscription] ${REVERSE_BOARD_TOOL} mounted by the reverse preset`)
  return () => {
    if (typeof dispose === 'function') dispose()
  }
}

export { REVERSE_BOARD_TOOL }
