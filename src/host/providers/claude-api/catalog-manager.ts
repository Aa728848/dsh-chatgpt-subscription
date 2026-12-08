import type { ClaudeApiCatalogDto } from '../../../shared/claude-api-contracts.ts'
import { ScopedCatalogManager, type ScopedCatalogSnapshot } from '../../common/scoped-catalog-manager.ts'
import { listClaudeApiModels } from './client.ts'
import { ClaudeApiClientVersionResolver } from './client-version.ts'
import {
  claudeApiFallbackEntries,
  parsePersistedClaudeApiModelEntries,
  persistedClaudeApiModelRecord,
  type ClaudeApiModelEntry,
} from './model-catalog.ts'
import {
  claudeApiCredentialFingerprint,
  type ClaudeApiCredentialStore,
  type ClaudeApiSettingsStore,
} from './token-store.ts'
import { CLAUDE_API_CATALOG_TTL_MS, claudeApiSafeDetail } from './types.ts'
import { ClaudeApiAccountPool, claudeApiPoolFor, type ClaudeApiPoolCredentials } from './account-pool.ts'

export type ClaudeApiCatalogSnapshot = ScopedCatalogSnapshot<ClaudeApiModelEntry>

export interface ClaudeApiCatalogManagerOptions {
  version: ClaudeApiClientVersionResolver
  fetchFn?: typeof fetch
  now?: () => number
  ttlMs?: number
  onChanged?: (entries: readonly ClaudeApiModelEntry[]) => void
}

/** Credential-and-endpoint-scoped model catalog with local-first rehydration. */
export class ClaudeApiCatalogManager extends ScopedCatalogManager<ClaudeApiModelEntry, ClaudeApiPoolCredentials> {
  constructor(
    store: ClaudeApiCredentialStore | ClaudeApiAccountPool,
    settingsStore: ClaudeApiSettingsStore,
    options: ClaudeApiCatalogManagerOptions,
  ) {
    const pool = claudeApiPoolFor(store, settingsStore)
    super({
      providerId: 'claude-api',
      defaultTtlMs: CLAUDE_API_CATALOG_TTL_MS,
      fallbackEntries: claudeApiFallbackEntries,
      readCredentials: async () => (await pool.stableAccount())?.credentials ?? null,
      scopeOf: (credentials) => claudeApiCredentialFingerprint(credentials, credentials.baseUrl),
      parsePersisted: parsePersistedClaudeApiModelEntries,
      serializeEntry: persistedClaudeApiModelRecord,
      fetchModels: async (credentials, fetchFn) => {
        await options.version.warm()
        return listClaudeApiModels({
          baseUrl: credentials.baseUrl,
          apiKey: credentials.apiKey,
          version: options.version.current().value,
          fetchFn,
        })
      },
      safeErrorDetail: (error, credentials) => claudeApiSafeDetail(error, credentials.apiKey),
      fetchFn: options.fetchFn,
      now: options.now,
      ttlMs: options.ttlMs,
      onChanged: options.onChanged,
    })
  }

  override dto(): ClaudeApiCatalogDto {
    return super.dto()
  }
}
