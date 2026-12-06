/**
 * Skip the automatic session-title request on this plugin's own lines. DSH titles a fresh
 * session with an extra `llm/stream` call through the same provider/model; skipping it saves
 * an auxiliary request and keeps the routed provider untouched.
 */

export interface SessionTitleStreamOptions {
  readonly provider?: string | undefined
  /** `session-title` on the auxiliary title call; absent on a conversation turn. */
  readonly purpose?: string | undefined
}

export interface SessionTitleChunk {
  readonly type: string
  readonly reason?: { readonly kind?: string | undefined } | undefined
}

export type SessionTitleStreamListener = (
  options: SessionTitleStreamOptions,
  next: () => AsyncIterable<SessionTitleChunk>,
) => AsyncIterable<SessionTitleChunk>

export interface SessionTitleGuardDeps {
  /** The providers whose sessions skip the automatic title request. */
  readonly providers: readonly string[]
  /** Live switch, read per request so a settings change applies at once. */
  readonly enabled?: (() => boolean) | undefined
}

export interface SessionTitleGuardContext {
  on?(
    event: 'llm/stream',
    listener: SessionTitleStreamListener,
    options?: { readonly global?: boolean },
  ): unknown
}

export interface SessionTitleGuardHandle {
  dispose(): void
}

/**
 * Install the `llm/stream` listener; undefined when the host exposes no event bus, so
 * installation can be skipped instead of failing the plugin load.
 */
export function installSessionTitleGuard(
  ctx: SessionTitleGuardContext,
  deps: SessionTitleGuardDeps,
): SessionTitleGuardHandle | undefined {
  const on = ctx.on
  if (typeof on !== 'function') return undefined
  const providers = new Set(deps.providers)
  const skipped: SessionTitleStreamListener = async function* skipTitle(options, next) {
    if (options.purpose !== 'session-title') return yield* next()
    if (options.provider === undefined || !providers.has(options.provider)) return yield* next()
    if (deps.enabled !== undefined && !deps.enabled()) return yield* next()
    // No `next()`: the adapter is never dispatched, so no title request is sent.
    // An empty stop stream makes the title provider reject cleanly and keep its fallback title.
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const dispose = on('llm/stream', skipped, { global: true })
  return { dispose: () => { if (typeof dispose === 'function') dispose() } }
}
