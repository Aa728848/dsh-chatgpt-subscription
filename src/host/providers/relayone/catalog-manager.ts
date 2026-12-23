import type { RelayOneCatalogDto, RelayOneEndpointId } from '../../../shared/relayone-contracts.ts'
import { ScopedCatalogManager } from '../../common/scoped-catalog-manager.ts'
import {
  mergeRelayOneCatalog,
  parsePersistedRelayOneModelEntries,
  persistedRelayOneModelRecord,
  relayOneCatalogFingerprint,
  relayOneCatalogGroups,
  type RelayOneModelEntry,
} from './model-catalog.ts'
import {
  relayOneCredentialFingerprint,
  type RelayOneCredentialStore,
  type RelayOneCredentials,
} from './token-store.ts'
import type { RelayOneAccountPool } from './account-pool.ts'
import {
  RELAYONE_CATALOG_TTL_MS,
  RELAYONE_MODELS_URL,
  RELAYONE_PRICING_URL,
  relayOneHeaders,
  relayOneSafeDetail,
  relayOneUrlAt,
} from './types.ts'

async function responseJson(response: Response, apiKey: string): Promise<unknown> {
  const raw = await response.text()
  if (!response.ok) throw new Error('MOSBRIDGE catalog request failed (' + response.status + ')' + (raw ? ': ' + relayOneSafeDetail(raw, apiKey, 500) : '.'))
  try { return JSON.parse(raw) as unknown }
  catch { throw new Error('MOSBRIDGE catalog returned malformed JSON.') }
}

export interface RelayOneCatalogSnapshot {
  entries: readonly RelayOneModelEntry[]
  fetchedAt: number | null
  error: string | null
  state: RelayOneCatalogDto['state']
  credentialScope: string | null
}

export interface RelayOneCatalogManagerOptions {
  fetchFn?: typeof fetch
  /** The selected endpoint; absent means the default one. */
  endpoint?: () => Promise<RelayOneEndpointId | undefined>
  now?: () => number
  ttlMs?: number
  onChanged?: (entries: readonly RelayOneModelEntry[]) => void
}

/** Live, credential-scoped model catalog with local-first rehydration. */
export class RelayOneCatalogManager {
  private readonly inner: ScopedCatalogManager<RelayOneModelEntry, RelayOneCredentials>

  constructor(
    store: RelayOneCredentialStore | RelayOneAccountPool,
    options: RelayOneCatalogManagerOptions = {},
  ) {
    this.inner = new ScopedCatalogManager<RelayOneModelEntry, RelayOneCredentials>({
      providerId: 'relayone',
      defaultTtlMs: RELAYONE_CATALOG_TTL_MS,
      fallbackEntries: () => [],
      readCredentials: () => ('stableCredential' in store ? store.stableCredential() : store.read()).catch(() => null),
      scopeOf: relayOneCredentialFingerprint,
      parsePersisted: parsePersistedRelayOneModelEntries,
      serializeEntry: persistedRelayOneModelRecord,
      fingerprint: relayOneCatalogFingerprint,
      isStaleOnError: entries => entries.length > 0,
      safeErrorDetail: (error, credentials) => relayOneSafeDetail(error, credentials.apiKey),
      fetchFn: options.fetchFn,
      now: options.now,
      ttlMs: options.ttlMs,
      onChanged: options.onChanged,
      fetchModels: async (credentials, fetchFn) => {
        const endpoint = await options.endpoint?.()
        const [modelsResult, pricingResult] = await Promise.allSettled([
          fetchFn(relayOneUrlAt(RELAYONE_MODELS_URL, endpoint), { headers: relayOneHeaders(credentials.apiKey, false) }),
          fetchFn(relayOneUrlAt(RELAYONE_PRICING_URL, endpoint), { headers: { accept: 'application/json', 'user-agent': 'dsh-chatgpt-subscription' } }),
        ])
        if (modelsResult.status === 'rejected') throw modelsResult.reason
        const listing = await responseJson(modelsResult.value, credentials.apiKey)
        if (typeof listing !== 'object' || listing === null || !Array.isArray((listing as { data?: unknown }).data)) {
          throw new Error('MOSBRIDGE model listing is missing its data array.')
        }
        let pricing: unknown = undefined
        if (pricingResult.status === 'fulfilled' && pricingResult.value.ok) {
          pricing = await pricingResult.value.json().catch(() => undefined)
        } else {
          await (pricingResult.status === 'fulfilled' ? pricingResult.value.body?.cancel().catch(() => undefined) : undefined)
        }
        return mergeRelayOneCatalog(listing, pricing)
      },
    })
  }

  snapshot(): RelayOneCatalogSnapshot {
    const { entries, fetchedAt, error, state, credentialScope } = this.inner.snapshot()
    return { entries, fetchedAt, error, state, credentialScope }
  }

  dto(): RelayOneCatalogDto {
    const { state, fetchedAt, error, entries } = this.inner.snapshot()
    return { state, fetchedAt, error, groups: relayOneCatalogGroups(entries) }
  }

  reset(): void { this.inner.reset() }
  warm(): Promise<string> { return this.inner.warm() }
  startRefresh(force = false): void { this.inner.startRefresh(force) }
  refresh(force = false): Promise<boolean> { return this.inner.refresh(force) }
}
