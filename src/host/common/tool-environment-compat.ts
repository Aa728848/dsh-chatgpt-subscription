/**
 * Attach both generations' execution-target declaration without changing object identity.
 * Older kernels read `environment`; current kernels read `host` and ignore the legacy key.
 */

export type ToolEnvironmentModeCompat = 'bound' | 'explicit' | 'independent'

export function withToolEnvironment<T extends object>(definition: T, mode: ToolEnvironmentModeCompat): T {
  try {
    return Object.assign(definition, { environment: mode, host: mode })
  } catch {
    const fallback = Object.create(Object.getPrototypeOf(definition)) as T
    Object.defineProperties(fallback, {
      environment: { value: mode, enumerable: true, configurable: true },
      host: { value: mode, enumerable: true, configurable: true },
    })
    return fallback
  }
}

export function executionHostOf(exec: unknown): unknown {
  if (typeof exec !== 'object' || exec === null) return undefined
  const value = exec as { readonly host?: unknown; readonly environment?: unknown }
  return value.host ?? value.environment
}

/** 判断值是否等于 target，或沿 `origin` 派生链指向 target。 */
export function derivesFromTool(candidate: unknown, target: unknown): boolean {
  let current: unknown = candidate
  for (let depth = 0; depth < 16 && typeof current === 'object' && current !== null; depth += 1) {
    if (current === target) return true
    const next = (current as { readonly origin?: unknown }).origin
    if (next === current) break
    current = next
  }
  return false
}
