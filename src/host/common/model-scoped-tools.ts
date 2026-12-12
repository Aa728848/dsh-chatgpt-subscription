/**
 * Tools that only some models may see. The cache guards keep a session's tool
 * table constant by ignoring step-level admission, and some hosts have no
 * step-level admission at all; a tool scoped here is still left out of the
 * declarations for models it does not serve. That stays constant per model, so
 * it never rebuilds a cached prefix inside one model's conversation.
 */

export interface ScopeSelection {
  readonly provider?: string
  readonly model?: string
}

type Predicate = (selection: ScopeSelection) => boolean

const scoped = new Map<string, Predicate>()

export function scopeToolToModels(name: string, predicate: Predicate): () => void {
  scoped.set(name, predicate)
  return () => {
    if (scoped.get(name) === predicate) scoped.delete(name)
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function selectionOf(value: unknown): ScopeSelection | undefined {
  const source = record(value)
  const provider = nonEmpty(source?.provider)
  const model = nonEmpty(source?.model)
  return provider !== undefined && model !== undefined ? { provider, model } : undefined
}

/** The model a scope (an agent) is on: its live selection first, then what it last requested. */
export function readScopeSelection(scope: unknown): ScopeSelection | undefined {
  const agent = record(scope)
  if (agent === undefined) return undefined
  const model = record(agent.model)
  if (typeof model?.current === 'function') {
    try {
      const live = selectionOf((model.current as () => unknown).call(model))
      if (live !== undefined) return live
    } catch {
      // Fall through to the logged request header.
    }
  }
  const session = record(agent.session)
  if (typeof session?.requestHeader === 'function') {
    try {
      const header = record((session.requestHeader as () => unknown).call(session))
      const logged = selectionOf(header?.config)
      if (logged !== undefined) return logged
    } catch {
      // Fall through to the agent options.
    }
  }
  return selectionOf(agent.options) ?? selectionOf(agent)
}

/**
 * Drop scoped tools the scope's model does not serve. A scope whose model cannot
 * be read keeps the host's own answer.
 */
export function withoutForeignModelTools<T>(entries: readonly T[], scope: unknown): readonly T[] {
  if (scoped.size === 0 || !Array.isArray(entries)) return entries
  const selection = readScopeSelection(scope)
  if (selection === undefined) return entries
  return entries.filter((entry) => {
    const name = record(entry)?.name
    const predicate = typeof name === 'string' ? scoped.get(name) : undefined
    if (predicate === undefined) return true
    try {
      return predicate(selection)
    } catch {
      return true
    }
  })
}
