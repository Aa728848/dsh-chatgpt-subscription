/** Mount the explore-only Supervisor tool and its session projection. @module */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createSupervisorTool } from './tool.ts'
import { supervisorProjection } from './projection.ts'
import { emptySupervisorState, type SupervisorState } from './types.ts'

interface ProjectionHandleLike {
  stateOf(session: unknown): SupervisorState
  dispose?(): Promise<void>
}

interface SessionProjectionsLike {
  register(definition: unknown): unknown
}

interface ToolsLike {
  register(definition: unknown): () => void
  execute(input: {
    calls: readonly { type: 'tool-call'; id: string; name: string; arguments: string }[]
    signal: AbortSignal
    agent?: unknown
  }): Promise<{ results: readonly { result: { isError: boolean; value?: unknown; content?: unknown; error?: unknown } }[] }>
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map((block) => typeof block === 'object' && block !== null && !Array.isArray(block)
    && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
    ? (block as { text: string }).text : '').filter(Boolean).join('\n')
}

function logWarn(ctx: Context, message: string): void {
  try { ctx.logger.warn('[dsh-chatgpt-subscription] ' + message) } catch { /* logger is optional in tests */ }
}

/**
 * Install the supervisor tool when the host has the projection service.
 * Registration is asynchronous; the effect disposer releases both registrations.
 */
export function installSupervisor(ctx: Context): () => void {
  const projections = ctx.get('sessionProjections') as SessionProjectionsLike | undefined
  const tools = ctx.get('tools') as ToolsLike | undefined
  if (projections === undefined || typeof projections.register !== 'function' || tools === undefined) {
    logWarn(ctx, 'supervisor tool is unavailable: sessionProjections or tools is missing')
    return () => undefined
  }
  let disposed = false
  let handle: ProjectionHandleLike | undefined
  let disposeTool: (() => void) | undefined
  const start = async (): Promise<void> => {
    try {
      const registration = await Promise.resolve(projections.register(supervisorProjection()))
      const candidate = registration as ProjectionHandleLike | (() => void)
      if (typeof candidate === 'function') {
        // Older projection registrations return a disposer; read through the
        // registry's legacy stateOf path for those hosts.
        const registry = projections as unknown as { stateOf?: (session: unknown, key: string) => unknown }
        handle = { stateOf: (session) => (registry.stateOf?.(session, 'supervisor') as SupervisorState | undefined) ?? emptySupervisorState() }
        const legacy = candidate as unknown as { dispose?: () => Promise<void> }
        legacy.dispose = async () => { candidate() }
      } else {
        handle = candidate
      }
      if (disposed) { await handle.dispose?.(); return }
      disposeTool = tools.register(createSupervisorTool({
        stateOf: (session) => {
          try { return handle?.stateOf(session) ?? emptySupervisorState() } catch { return emptySupervisorState() }
        },
        runCommand: async ({ command, workdir, signal, agent }) => {
          const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
          const batch = await tools.execute({
            calls: [{
              type: 'tool-call', id: randomUUID(), name: shell,
              arguments: JSON.stringify({ command, ...(workdir === undefined ? {} : { workdir }) }),
            }],
            signal,
            ...(agent === undefined ? {} : { agent }),
          })
          const result = batch.results[0]?.result
          if (result === undefined) return { exitCode: 1, output: 'the shell tool returned no result' }
          const text = contentText(result.content)
          const value = typeof result.value === 'object' && result.value !== null ? result.value as { exitCode?: unknown } : undefined
          const inferred = /\[exit code: (\d+)\]/.exec(text)?.[1]
          const exitCode = typeof value?.exitCode === 'number' ? value.exitCode : inferred === undefined ? (result.isError ? 1 : 0) : Number(inferred)
          return { exitCode, output: text || JSON.stringify(result.value ?? result.error ?? '') }
        },
      }))
    } catch (error) {
      logWarn(ctx, 'supervisor tool could not be installed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  void start()
  return () => {
    disposed = true
    disposeTool?.()
    void handle?.dispose?.()
  }
}
