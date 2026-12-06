/**
 * A contested provider route. Registration is all-or-nothing and DSH rejects a
 * duplicate, so a claim takes the route when free, reports a conflict when not,
 * and re-claims it when the owner releases.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'

type RegisterAdapter = LlmRuntime['registerAdapter']

type ProviderRouteAdapter = Parameters<RegisterAdapter>[1]

type ProviderRouteRegistration = ReturnType<RegisterAdapter>

export interface ProviderRouteClaim {
  serving(): boolean
  conflict(): string | null
  /** Release the update watch first, then the registration handle. */
  dispose(): void
}

/**
 * Claim immediately and re-claim on every `llm/adapters-updated`; a rejected
 * claim is remembered rather than thrown so the status route can still render.
 */
export function claimProviderRoute(
  ctx: Context,
  options: {
    providerId: string
    label: string
    adapter: ProviderRouteAdapter
    /**
     * Default true. Ollama passes false because it never watches the event and keeps
     * its single setup claim.
     */
    watch?: boolean
  },
): ProviderRouteClaim {
  let registration: ProviderRouteRegistration | undefined
  let conflict: string | null = null

  const claim = (): void => {
    if (registration !== undefined) return
    try {
      registration = ctx.llm.registerAdapter([options.providerId], options.adapter)
      if (conflict !== null) {
        ctx.logger.info(`[dsh-chatgpt-subscription] ${options.label} route "${options.providerId}" is now served by this plugin`)
      }
      conflict = null
    } catch (error) {
      conflict = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(
        `[dsh-chatgpt-subscription] provider route "${options.providerId}" is already owned by another adapter; `
        + `${options.label} models keep being served by that one until its configuration is removed (${conflict})`,
      )
    }
  }
  claim()
  const watch = options.watch === false || typeof ctx.on !== 'function'
    ? undefined
    : ctx.on('llm/adapters-updated', () => {
        claim()
      })

  return {
    serving: () => registration !== undefined,
    conflict: () => conflict,
    dispose: () => {
      releaseHandle(watch)
      registration?.()
      registration = undefined
    },
  }
}

function releaseHandle(handle: unknown): void {
  if (typeof handle === 'function') {
    (handle as () => void)()
    return
  }
  const disposable = handle as { dispose?: () => void } | null | undefined
  disposable?.dispose?.()
}
