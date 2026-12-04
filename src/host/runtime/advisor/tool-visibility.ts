/**
 * Session-scoped visibility attached to a registered tool definition.
 *
 * The symbol is process-global on purpose: the Host plugin and the separately
 * bundled Code Mode entry must read the same predicate without importing each
 * other's module instance.
 */
export const TOOL_VISIBILITY = Symbol.for('dsh-chatgpt-subscription.tool-visibility')
const TOOL_VISIBILITY_REGISTRY = Symbol.for('dsh-chatgpt-subscription.tool-visibility-registry')

/** Whether one caller may see a tool in its model-facing or program catalog. */
export type ToolVisibility = (agent: unknown) => boolean

interface VisibilityRegistration {
  readonly tool: object
  readonly visibility: ToolVisibility
}

/** Name lookup shared by separately bundled entries that only receive a name. */
function visibilityRegistry(): Map<string, VisibilityRegistration> {
  const host = globalThis as Record<PropertyKey, unknown>
  const existing = host[TOOL_VISIBILITY_REGISTRY]
  if (existing instanceof Map) return existing as Map<string, VisibilityRegistration>
  const created = new Map<string, VisibilityRegistration>()
  host[TOOL_VISIBILITY_REGISTRY] = created
  return created
}

/** Attach a non-enumerable visibility predicate without changing the tool schema. */
export function setToolVisibility(tool: object, visibility: ToolVisibility): void {
  Object.defineProperty(tool, TOOL_VISIBILITY, { value: visibility, enumerable: false })
  const name = (tool as { readonly name?: unknown }).name
  if (typeof name === 'string' && name !== '') visibilityRegistry().set(name, { tool, visibility })
}

/** Remove one definition's name lookup without touching a newer registration. */
export function removeToolVisibility(tool: object): void {
  const name = (tool as { readonly name?: unknown }).name
  if (typeof name !== 'string' || name === '') return
  const registry = visibilityRegistry()
  if (registry.get(name)?.tool === tool) registry.delete(name)
}

/** Read one definition's visibility predicate, when it declares one. */
export function toolVisibilityOf(tool: unknown): ToolVisibility | undefined {
  if (typeof tool !== 'object' || tool === null) return undefined
  const value = (tool as Record<PropertyKey, unknown>)[TOOL_VISIBILITY]
  return typeof value === 'function' ? value as ToolVisibility : undefined
}

/**
 * Resolve one definition's visibility. A throwing predicate fails closed so a
 * broken session lookup can never advertise a tool the caller may not use.
 */
export function isToolVisible(tool: unknown, agent: unknown): boolean {
  const visibility = toolVisibilityOf(tool)
  if (visibility === undefined) return true
  try {
    return visibility(agent) === true
  } catch {
    return false
  }
}

/** Resolve a dynamically hidden tool by name when no definition is at hand. */
export function isToolNameVisible(name: string, agent: unknown): boolean {
  const visibility = visibilityRegistry().get(name)?.visibility
  if (visibility === undefined) return true
  try {
    return visibility(agent) === true
  } catch {
    return false
  }
}
