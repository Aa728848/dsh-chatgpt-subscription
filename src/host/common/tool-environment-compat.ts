/**
 * 跨代工具执行环境兼容辅助（DSH 0.2.3-alpha.4+ `ToolDefinition.environment` / `origin`）。
 *
 * 在 `<= 0.2.3-alpha.3` 的 `@deepseek-ai/dsh-tools` 类型声明中尚未定义 `environment`，
 * 直接写在 `defineTool({ ... })` 字面量里会触发旧代洁净室的 TS2353 报错；
 * 运行时原地附加可保持对象引用与 Symbol 元数据不变，且旧代内核会直接忽略该字段。
 */

export type ToolEnvironmentModeCompat = 'bound' | 'explicit' | 'independent'

/** 为工具定义原地标记 `environment` 模式并返回原引用。 */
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

/**
 * 判断 `candidate` 是否等于 `target`，或沿 `origin` 派生链（如 `tool-environment` 包装副本）指向 `target`。
 */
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
