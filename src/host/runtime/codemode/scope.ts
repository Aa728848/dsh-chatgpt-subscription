// 注册表不公开作用域标签，只能比较全局视图与本预设视图；探测失败退化为纯名字匹配，绝不误遮蔽。

import { DISABLED_VIEW, type CodemodeView } from './rules.ts'

export { DISABLED_VIEW } from './rules.ts'

const SCOPE_SYMBOL_DESCRIPTION = 'dsh.scope'

interface RegistryLike {
  get(name: string, scope?: object): unknown
}

export function findScopeKey(ctx: unknown): object | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const found = scanForScope(ctx as Record<PropertyKey, unknown>, 0)
  return found
}

function scanForScope(source: Record<PropertyKey, unknown>, depth: number): object | undefined {
  if (depth > 4) return undefined
  let symbols: symbol[]
  try {
    symbols = Object.getOwnPropertySymbols(source)
  } catch {
    return undefined
  }
  for (const symbol of symbols) {
    if (symbol.description !== SCOPE_SYMBOL_DESCRIPTION) continue
    let value: unknown
    try {
      value = (source as Record<symbol, unknown>)[symbol]
    } catch {
      continue
    }
    if (typeof value === 'object' && value !== null) return value
  }
  const proto = Object.getPrototypeOf(source) as Record<PropertyKey, unknown> | null
  if (proto === null || proto === Object.prototype) return undefined
  return scanForScope(proto, depth + 1)
}

export function resolveCatalogView(
  tools: unknown,
  scopeKey: object | undefined,
  names: readonly string[],
): CodemodeView {
  const registry = asRegistry(tools)
  if (scopeKey === undefined || registry === undefined) return DISABLED_VIEW
  const globalNames = new Set<string>()
  const presetNames = new Set<string>()
  for (const name of names) {
    if (typeof name !== 'string' || name.length === 0) continue
    if (probes(registry, name, undefined)) globalNames.add(name)
    if (probes(registry, name, scopeKey)) presetNames.add(name)
  }
  return { enabled: true, globalNames, presetNames }
}

export function resolveNameView(tools: unknown, scopeKey: object | undefined, name: string): CodemodeView {
  const registry = asRegistry(tools)
  if (scopeKey === undefined || registry === undefined) return DISABLED_VIEW
  const globalNames = new Set<string>()
  const presetNames = new Set<string>()
  if (probes(registry, name, undefined)) globalNames.add(name)
  if (probes(registry, name, scopeKey)) presetNames.add(name)
  return { enabled: true, globalNames, presetNames }
}

function probes(registry: RegistryLike, name: string, scope: object | undefined): boolean {
  try {
    return registry.get(name, scope) !== undefined
  } catch {
    return false
  }
}

function asRegistry(tools: unknown): RegistryLike | undefined {
  if (typeof tools !== 'object' || tools === null) return undefined
  const get = (tools as { get?: unknown }).get
  if (typeof get !== 'function') return undefined
  return tools as RegistryLike
}
