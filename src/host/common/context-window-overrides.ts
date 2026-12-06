/**
 * A null patch drops an override back to the catalog default. Persisted settings
 * stay `Record<string, number>`; null only travels over the wire.
 */
export type ContextWindowOverridePatch = Record<string, number | null>

export function mergeContextWindowOverrides(
  current: Record<string, number> | undefined,
  patch: ContextWindowOverridePatch,
): Record<string, number> {
  const merged: Record<string, number> = { ...(current ?? {}) }
  for (const [model, contextWindow] of Object.entries(patch)) {
    if (contextWindow === null) delete merged[model]
    else merged[model] = contextWindow
  }
  return merged
}
