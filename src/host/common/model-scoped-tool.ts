/**
 * Offer one tool only to Agents on the models it serves, on every supported
 * harness generation.
 *
 * - DSH 0.2.3-alpha.2+ has no step-time tool conditions: a provider includes an
 *   `AgentToolRegistry` and sets each Agent's tools as its state changes
 *   (`agent/created`, a model or preset change in its Session, and at load).
 * - DSH 0.2.2 takes `register(tool, { when })`; the PTC SDK cache guard ignores
 *   that step filter on protected lines, so the declarations also drop the tool
 *   for models it does not serve (`scopeToolToModels`).
 */

import { scopeToolToModels, type ScopeSelection } from './model-scoped-tools.ts'

interface ToolLike {
  readonly name: string
}

interface AgentLike {
  readonly model?: { current?(): { provider?: string; model?: string } | undefined }
}

interface AgentToolRegistryLike {
  register(tool: ToolLike): () => void
  set(agent: AgentLike, names: readonly string[]): void
}

export type AgentToolRegistryClass = new () => AgentToolRegistryLike

interface HostLike {
  effect(setup: () => () => void, label?: string): unknown
  on(event: string, listener: (...args: never[]) => unknown): unknown
  get(name: string): unknown
  readonly tools: {
    register(tool: never, options?: never): () => void
    include?(registry: never): () => void
  }
}

const SESSION_CHANGES = new Set(['model/selection', 'request/header', 'agent-preset/selected'])

/** The per-Agent registry class this harness exports, or undefined before DSH 0.2.3-alpha.2. */
export async function loadAgentToolRegistry(): Promise<AgentToolRegistryClass | undefined> {
  try {
    // A namespace read: a named import of a class an older harness lacks would fail to link.
    const pipeline = await import('@deepseek-ai/dsh-tools/pipeline') as Record<string, unknown>
    const candidate = pipeline['AgentToolRegistry']
    return typeof candidate === 'function' ? candidate as AgentToolRegistryClass : undefined
  } catch {
    return undefined
  }
}

/**
 * Register `tool` so that only Agents whose current model `serves` can see and call it.
 * @returns which mechanism carries it, for logs and tests.
 */
export function offerToModels(
  ctx: unknown,
  tool: ToolLike,
  serves: (selection: ScopeSelection) => boolean,
  Registry: AgentToolRegistryClass | undefined,
  label: string,
): 'per-agent' | 'step-condition' {
  const host = ctx as HostLike
  const agents = (): { list?(): readonly AgentLike[]; get?(id: string): AgentLike | undefined } | undefined =>
    host.get('agents') as { list?(): readonly AgentLike[]; get?(id: string): AgentLike | undefined } | undefined
  if (Registry !== undefined && typeof host.tools.include === 'function') {
    const registry = new Registry()
    let closed = false
    const update = (agent: AgentLike | undefined): void => {
      if (closed || agent === undefined) return
      let selection: ScopeSelection = {}
      try {
        selection = agent.model?.current?.() ?? {}
      } catch {
        // An Agent without a readable selection sees no model-scoped tool.
      }
      registry.set(agent, serves(selection) ? [tool.name] : [])
    }
    host.effect(() => {
      const unregister = registry.register(tool)
      const uninclude = host.tools.include!(registry as never)
      return () => {
        closed = true
        uninclude()
        unregister()
      }
    }, label)
    host.on('agent/created', ((event: { agent?: AgentLike }) => update(event.agent)) as never)
    host.on('session/event', ((session: { id?: string }, event: { type?: string }) => {
      if (event?.type === undefined || !SESSION_CHANGES.has(event.type) || typeof session?.id !== 'string') return
      update(agents()?.get?.(session.id))
    }) as never)
    for (const agent of agents()?.list?.() ?? []) update(agent)
    return 'per-agent'
  }
  host.effect(() => {
    const register = host.tools.register as unknown as (tool: ToolLike, options: { when(context: { modelSelection: ScopeSelection }): boolean }) => () => void
    const unregister = register.call(host.tools, tool, { when: ({ modelSelection }) => serves(modelSelection) })
    const unscope = scopeToolToModels(tool.name, serves)
    return () => {
      unscope()
      unregister()
    }
  }, label)
  return 'step-condition'
}

/**
 * Offer a tool after a line gate and the host registry lookup settle. The
 * enclosing effect cancels a late result, so unloading the plugin never leaves
 * a tool registered after its line was disposed.
 */
export function offerToModelsWhenEnabled(
  ctx: unknown,
  tool: ToolLike,
  enabled: boolean | Promise<boolean>,
  serves: (selection: ScopeSelection) => boolean,
  loadRegistry: () => Promise<AgentToolRegistryClass | undefined>,
  label: string,
): void {
  const host = ctx as HostLike & { readonly logger?: { warn(message: string): void } }
  host.effect(() => {
    let closed = false
    const report = (error: unknown): void => {
      if (closed) return
      const detail = error instanceof Error ? error.message : String(error)
      host.logger?.warn('[' + label + '] tool could not be mounted: ' + detail)
    }
    const start = (allowed: boolean): void => {
      if (closed || !allowed) return
      void Promise.resolve().then(() => closed ? undefined : loadRegistry()).then((Registry) => {
        if (!closed) offerToModels(ctx, tool, serves, Registry, label)
      }).catch(report)
    }
    if (typeof enabled === 'boolean') start(enabled)
    else void Promise.resolve(enabled).then(start).catch(report)
    return () => { closed = true }
  }, label)
}
