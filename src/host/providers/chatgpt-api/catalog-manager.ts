import fs from 'node:fs/promises'
import type { ChatGptApiCatalogDto } from '../../../shared/chatgpt-api-contracts.ts'
import {
  catalogSnapshotName,
  catalogSnapshotPath,
  readCatalogSnapshot,
  writeCatalogSnapshot,
} from '../../common/catalog-snapshot.ts'
import { listChatGptApiModels } from './client.ts'
import { chatGptApiAccountKey, ChatGptApiAccountPool } from './account-pool.ts'
import {
  chatGptApiFallbackEntries,
  parsePersistedChatGptApiModelEntries,
  persistedChatGptApiModelRecord,
  type ChatGptApiModelEntry,
} from './model-catalog.ts'
import type { ChatGptApiSettingsStore } from './token-store.ts'
import { CHATGPT_API_CATALOG_TTL_MS, chatGptApiSafeDetail } from './types.ts'

export interface ChatGptApiCatalogSnapshot {
  entries: readonly ChatGptApiModelEntry[]
  fetchedAt: number | null
  error: string | null
  state: ChatGptApiCatalogDto['state']
  credentialScope: string | null
  /** false while entries are the shipped fallback table rather than a live listing. */
  live: boolean
}

export interface ChatGptApiCatalogManagerOptions {
  fetchFn?: typeof fetch
  now?: () => number
  ttlMs?: number
  onChanged?: (entries: readonly ChatGptApiModelEntry[]) => void
}

function fingerprint(entries: readonly ChatGptApiModelEntry[]): string {
  return JSON.stringify(entries)
}

/** Live, endpoint-and-key-scoped model catalog with local-first rehydration. */
export class ChatGptApiCatalogManager {
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly onChanged: (entries: readonly ChatGptApiModelEntry[]) => void
  private entries: readonly ChatGptApiModelEntry[] = chatGptApiFallbackEntries()
  private fetchedAt: number | null = null
  private error: string | null = null
  private state: ChatGptApiCatalogDto['state'] = 'idle'
  private live = false
  private credentialScope: string | null = null
  private warmedScope: string | null = null
  private warming: Promise<string> | null = null
  private refreshing: Promise<boolean> | null = null
  private refreshScope: string | null = null
  private epoch = 0

  constructor(
    private readonly pool: ChatGptApiAccountPool,
    private readonly settingsStore: ChatGptApiSettingsStore,
    options: ChatGptApiCatalogManagerOptions = {},
  ) {
    this.fetchFn = options.fetchFn ?? fetch
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? CHATGPT_API_CATALOG_TTL_MS
    this.onChanged = options.onChanged ?? (() => undefined)
  }

  snapshot(): ChatGptApiCatalogSnapshot {
    return {
      entries: this.entries,
      fetchedAt: this.fetchedAt,
      error: this.error,
      state: this.state,
      credentialScope: this.credentialScope,
      live: this.live,
    }
  }

  dto(): ChatGptApiCatalogDto {
    return { state: this.state, fetchedAt: this.fetchedAt, error: this.error }
  }

  reset(): void {
    this.epoch += 1
    this.entries = chatGptApiFallbackEntries()
    this.fetchedAt = null
    this.error = null
    this.state = 'idle'
    this.live = false
    this.credentialScope = null
    this.warmedScope = null
    this.warming = null
    this.refreshing = null
    this.refreshScope = null
  }

  /** Local disk only; network refresh never blocks this answer. */
  warm(): Promise<string> {
    if (this.warming !== null) return this.warming
    const epoch = this.epoch
    this.warming = (async () => {
      const account = await this.pool.stableAccount()
      if (account === null) {
        if (epoch === this.epoch) {
          this.entries = chatGptApiFallbackEntries()
          this.fetchedAt = null
          this.error = null
          this.credentialScope = null
          this.warmedScope = null
          this.state = 'idle'
          this.live = false
        }
        return fingerprint(this.entries)
      }
      const scope = chatGptApiAccountKey(account.credentials)
      if (epoch !== this.epoch) return fingerprint(this.entries)
      if (this.warmedScope === scope && this.credentialScope === scope) return fingerprint(this.entries)
      if (this.credentialScope !== null && this.credentialScope !== scope) {
        this.entries = chatGptApiFallbackEntries()
        this.fetchedAt = null
        this.error = null
        this.live = false
      }
      this.credentialScope = scope
      const before = fingerprint(this.entries)
      const snapshot = await readCatalogSnapshot(
        catalogSnapshotName('chatgpt-api', scope),
        parsePersistedChatGptApiModelEntries,
      )
      if (epoch !== this.epoch) return fingerprint(this.entries)
      if (snapshot !== undefined) {
        this.entries = snapshot.models
        this.fetchedAt = snapshot.fetchedAt
        this.state = 'ready'
        this.error = null
        this.live = true
      } else {
        this.entries = chatGptApiFallbackEntries()
        this.fetchedAt = null
        this.state = 'idle'
        this.live = false
      }
      this.warmedScope = scope
      const after = fingerprint(this.entries)
      if (before !== after) this.onChanged(this.entries)
      return after
    })().finally(() => { if (epoch === this.epoch) this.warming = null })
    return this.warming
  }

  startRefresh(force = false): void {
    void this.refresh(force).catch(() => undefined)
  }

  async refresh(force = false): Promise<boolean> {
    await this.warm()
    const account = await this.pool.stableAccount()
    const credentials = account?.credentials ?? null
    if (credentials === null) return false
    const scope = chatGptApiAccountKey(credentials)
    if (this.credentialScope !== null && this.credentialScope !== scope) {
      this.entries = chatGptApiFallbackEntries()
      this.fetchedAt = null
      this.live = false
      this.warmedScope = scope
    }
    this.credentialScope = scope
    if (!force && this.fetchedAt !== null && this.now() - this.fetchedAt < this.ttlMs) return false
    if (this.refreshing !== null && this.refreshScope === scope) return this.refreshing
    const epoch = this.epoch
    const before = fingerprint(this.entries)
    const promise = (async (): Promise<boolean> => {
      try {
        const entries = await listChatGptApiModels({
          baseUrl: credentials.baseUrl,
          apiKey: credentials.apiKey,
          fetchFn: this.fetchFn,
        })
        if (epoch !== this.epoch || this.credentialScope !== scope) return false
        this.entries = entries
        this.fetchedAt = this.now()
        this.error = null
        this.state = 'ready'
        this.live = true
        this.warmedScope = scope
        const after = fingerprint(entries)
        const snapshotName = catalogSnapshotName('chatgpt-api', scope)
        if (entries.length > 0) {
          await writeCatalogSnapshot(snapshotName, entries.map(persistedChatGptApiModelRecord), this.fetchedAt)
        } else {
          await fs.unlink(catalogSnapshotPath(snapshotName)).catch(() => undefined)
        }
        if (before !== after) {
          this.onChanged(entries)
          return true
        }
        return false
      } catch (error) {
        if (epoch === this.epoch && this.credentialScope === scope) {
          this.error = chatGptApiSafeDetail(error, credentials.apiKey)
          this.state = this.live ? 'stale' : 'error'
        }
        return false
      }
    })().finally(() => {
      if (this.refreshing === promise) {
        this.refreshing = null
        this.refreshScope = null
      }
    })
    this.refreshing = promise
    this.refreshScope = scope
    return promise
  }
}
