/**
 * 旧代 `@deepseek-ai/dsh-tools` 未声明 `environment`，直接写入字面量会触发
 * TS2353；原地附加保持对象引用与 Symbol 元数据不变，旧代内核会忽略该字段。
 */

export type ToolEnvironmentModeCompat = 'bound' | 'explicit' | 'independent'

export function withToolEnvironment<T extends object>(definition: T, mode: ToolEnvironmentModeCompat): T {
  try {
    return Object.assign(definition, { environment: mode })
  } catch {
    return Object.defineProperty(Object.create(Object.getPrototypeOf(definition)), 'environment', {
      value: mode,
      enumerable: true,
      configurable: true,
    }) as T
  }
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
