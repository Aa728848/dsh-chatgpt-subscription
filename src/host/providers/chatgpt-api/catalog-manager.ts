import type { ChatGptApiCatalogDto } from '../../../shared/chatgpt-api-contracts.ts'
import { ScopedCatalogManager, type ScopedCatalogSnapshot } from '../../common/scoped-catalog-manager.ts'
import { listChatGptApiModels } from './client.ts'
import { chatGptApiAccountKey, ChatGptApiAccountPool, type ChatGptApiPoolCredentials } from './account-pool.ts'
import {
  chatGptApiFallbackEntries,
  parsePersistedChatGptApiModelEntries,
  persistedChatGptApiModelRecord,
  type ChatGptApiModelEntry,
} from './model-catalog.ts'
import type { ChatGptApiSettingsStore } from './token-store.ts'
import { CHATGPT_API_CATALOG_TTL_MS, chatGptApiSafeDetail } from './types.ts'

export type ChatGptApiCatalogSnapshot = ScopedCatalogSnapshot<ChatGptApiModelEntry>

export interface ChatGptApiCatalogManagerOptions {
  fetchFn?: typeof fetch
  now?: () => number
  ttlMs?: number
  onChanged?: (entries: readonly ChatGptApiModelEntry[]) => void
}

/** Live, endpoint-and-key-scoped model catalog with local-first rehydration. */
export class ChatGptApiCatalogManager extends ScopedCatalogManager<ChatGptApiModelEntry, ChatGptApiPoolCredentials> {
  constructor(
    pool: ChatGptApiAccountPool,
    _settingsStore: ChatGptApiSettingsStore,
    options: ChatGptApiCatalogManagerOptions = {},
  ) {
    super({
      providerId: 'chatgpt-api',
      defaultTtlMs: CHATGPT_API_CATALOG_TTL_MS,
      fallbackEntries: chatGptApiFallbackEntries,
      readCredentials: async () => (await pool.stableAccount())?.credentials ?? null,
      scopeOf: chatGptApiAccountKey,
      parsePersisted: parsePersistedChatGptApiModelEntries,
      serializeEntry: persistedChatGptApiModelRecord,
      fetchModels: (credentials, fetchFn) => listChatGptApiModels({ baseUrl: credentials.baseUrl, apiKey: credentials.apiKey, fetchFn }),
      safeErrorDetail: (error, credentials) => chatGptApiSafeDetail(error, credentials.apiKey),
      ...options,
    })
  }

  override dto(): ChatGptApiCatalogDto {
    return super.dto()
  }
}
