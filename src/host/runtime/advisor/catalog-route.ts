/** Discover the first model the live LLM registry can serve, in selector order. */
import type { AdvisorRoute } from '../../../shared/advisor-contracts.ts'

/** The two read-only LLM registry members this fallback needs. */
export interface AdvisorCatalogReader {
  listProviders(): readonly { id?: unknown }[]
  listModels(provider: string): Promise<readonly { id?: unknown }[]>
}

/**
 * Pick the first advertised model without changing model-selection order.
 * A provider that cannot list its catalog is skipped rather than failing the
 * whole fallback, because one disabled route must not hide the next one.
 * @param catalog - live LLM registry, absent in isolated tests.
 * @returns the first usable provider/model route, or null when none is listed.
 */
export async function firstAvailableAdvisorRoute(catalog: AdvisorCatalogReader | undefined): Promise<AdvisorRoute | null> {
  if (catalog === undefined) return null
  let providers: readonly { id?: unknown }[]
  try {
    providers = catalog.listProviders()
  } catch {
    return null
  }
  for (const provider of providers) {
    if (typeof provider.id !== 'string' || provider.id === '') continue
    let models: readonly { id?: unknown }[]
    try {
      models = await catalog.listModels(provider.id)
    } catch {
      continue
    }
    const model = models.find((entry) => typeof entry.id === 'string' && entry.id !== '')
    if (model !== undefined && typeof model.id === 'string') return { provider: provider.id, model: model.id }
  }
  return null
}
