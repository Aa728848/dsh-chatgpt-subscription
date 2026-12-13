import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

interface GateHost {
  effect(setup: () => () => void, label?: string): unknown
  readonly tools: { register(tool: ToolDefinition): () => void }
  readonly logger?: { warn(message: string): void }
}

/**
 * Register one tool only when its line gate allows it. The gate is evaluated once
 * while the plugin loads: a line setting saved later takes effect on the next load,
 * matching the global media-tools switch. A failed gate read registers nothing, so
 * an unreadable line document cannot expose a tool that the user turned off.
 */
export function registerToolWhenEnabled(
  ctx: Context,
  tool: ToolDefinition,
  enabled: boolean | Promise<boolean>,
  label: string,
): void {
  const host = ctx as unknown as GateHost
  host.effect(() => {
    let closed = false
    let unregister: (() => void) | undefined
    const mount = (allowed: boolean): void => {
      if (closed || !allowed || unregister !== undefined) return
      unregister = host.tools.register(tool)
    }
    if (typeof enabled === 'boolean') {
      mount(enabled)
    } else {
      void enabled.then(mount, (error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error)
        host.logger?.warn('[' + label + '] line gate could not be read: ' + detail)
      })
    }
    return () => {
      closed = true
      unregister?.()
      unregister = undefined
    }
  }, label)
}
