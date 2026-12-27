/** Shared event-host subscription and feature-flag helpers for runtime hooks. */

export interface RuntimeEventHost {
  on?(name: string, listener: (...args: never[]) => unknown, options?: unknown): unknown
  off?(name: string, listener: (...args: never[]) => unknown): unknown
  get?(name: string): unknown
  readonly logger?: { warn?(message: string, ...rest: unknown[]): void }
  readonly agents?: { get?(id: unknown): unknown }
}

export function asRuntimeEventHost(ctx: unknown): RuntimeEventHost | undefined {
  return typeof ctx === 'object' && ctx !== null ? (ctx as RuntimeEventHost) : undefined
}

/** Reads an optional boolean toggle callback, failing closed if the getter throws. */
export function isRuntimeHookEnabled(read: (() => boolean) | undefined): boolean {
  if (read === undefined) return true
  try {
    return read() !== false
  } catch {
    return false
  }
}

/** Subscribes with `{ global: true }` first, falling back to plain `on()` for older/mock hosts. */
export function subscribeRuntimeEvent(
  host: RuntimeEventHost | undefined,
  event: string,
  listener: (...args: never[]) => unknown,
  global = true,
): (() => void) | undefined {
  if (typeof host?.on !== 'function') return undefined
  const attempts: readonly unknown[] = global ? [{ global: true }, undefined] : [undefined]
  for (const options of attempts) {
    try {
      const handle = options === undefined ? host.on(event, listener) : host.on(event, listener, options)
      if (typeof handle === 'function') return handle as () => void
      if (handle !== null && typeof handle === 'object' && typeof (handle as { dispose?: unknown }).dispose === 'function') {
        return () => { (handle as { dispose(): void }).dispose() }
      }
      return () => {
        try {
          host.off?.(event, listener)
        } catch {
        }
      }
    } catch {
      continue
    }
  }
  return undefined
}

export function disposeRuntimeSubscriptions(offs: readonly ((() => void) | undefined)[]): void {
  for (const off of offs) {
    try {
      off?.()
    } catch {
    }
  }
}

export interface AssembledPromptSection {
  readonly name: string
  readonly order: number
  readonly text: string
  readonly interpolate: boolean
}

interface PresentationLike {
  readonly sections?: readonly { readonly name?: unknown; readonly text?: unknown }[]
  readonly [key: string]: unknown
}

interface AssembleContextLike {
  readonly scope?: unknown
  readonly agent?: unknown
  readonly modelSelection?: unknown
}

/** Appends a static section at the tail of `system-prompt/assemble` without disturbing leading prefix cache. */
export function installSystemPromptTailSection(
  ctx: unknown,
  config: {
    readonly enabled?: () => boolean
    readonly resolveSection: (
      scope: unknown, modelSelection: unknown, sections: NonNullable<PresentationLike['sections']>,
    ) => AssembledPromptSection | undefined
  },
): () => void {
  const host = asRuntimeEventHost(ctx)
  let disposed = false
  const onAssemble = async (
    _assembly: PresentationLike,
    context: AssembleContextLike,
    next: () => Promise<PresentationLike>,
  ): Promise<PresentationLike> => {
    const result = await next()
    if (disposed || !isRuntimeHookEnabled(config.enabled)) return result
    const sections = result?.sections
    if (!Array.isArray(sections)) return result
    const entry = config.resolveSection(context?.scope ?? context?.agent, context?.modelSelection, sections)
    if (!entry || sections.some(section => section?.name === entry.name)) return result
    return { ...result, sections: [...sections, entry] }
  }
  const off = subscribeRuntimeEvent(host, 'system-prompt/assemble', onAssemble as never)
  return () => {
    if (disposed) return
    disposed = true
    disposeRuntimeSubscriptions([off])
  }
}
