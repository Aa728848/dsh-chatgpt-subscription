import {
  catalogSnapshotName,
  readCatalogSnapshot,
  writeCatalogSnapshot,
} from '../../common/catalog-snapshot.ts'
import type { CopilotAccountPool } from './account-pool.ts'
import {
  parseCopilotModelsListing,
  parsePersistedCopilotModelEntries,
  persistedCopilotModelRecord,
  type CopilotCatalogSource,
  type CopilotModelRecord,
} from './model-catalog.ts'
import type { CopilotSessionTokenCache } from './session-token.ts'
import { COPILOT_MODELS_URL, copilotHeaders } from './types.ts'

/** Snapshot base name; one file per credential scope, as the listing is per plan. */
const SNAPSHOT_BASE = 'copilot'
const DEFAULT_TTL_MS = 10 * 60_000

export interface CopilotCatalogManagerOptions {
  fetchFn?: typeof fetch
  /** Called only when the id sequence actually changed, never on a TTL refresh. */
  onChanged?: () => void
  ttlMs?: number
  now?: () => number
}

/**
 * The live `/models` catalog for the Copilot line.
 *
 * Three jobs the adapter cannot do on its own: hold the listing the picker reads,
 * persist it so a cold start answers without the network (the codec pair in
 * `model-catalog.ts` is what writes and reads that file), and announce a change so a
 * picker that already read the old listing rebuilds itself. The announcement is gated
 * on the id sequence, because a TTL refresh that returns the same models must not
 * rebuild anything.
 */
export class CopilotCatalogManager {
  private models: CopilotModelRecord[] = []
  private source: CopilotCatalogSource = 'fallback'
  private fetchedAt = 0
  private scope: string | null = null
  private inflight: Promise<void> | null = null
  private restored: Promise<void> | null = null

  constructor(
    private readonly pool: CopilotAccountPool,
    private readonly sessions: CopilotSessionTokenCache,
    private readonly options: CopilotCatalogManagerOptions = {},
  ) {}

  snapshot(): { models: readonly CopilotModelRecord[]; source: CopilotCatalogSource } {
    return { models: this.models, source: this.source }
  }

  /** Stable digest of the current id sequence, for "did the catalog change" tests. */
  fingerprint(): string {
    return this.models.map(model => model.id).join('\u0000')
  }

  /**
   * Load the persisted listing once per scope, without touching the network.
   *
   * Returns the fingerprint *after* rehydration: a caller that computed its own
   * baseline first would compare against an empty catalog and always see a change.
   */
  async warm(scope: string): Promise<string> {
    if (this.scope !== scope) {
      this.scope = scope
      this.restored = null
    }
    if (this.restored === null) this.restored = this.rehydrate(scope)
    await this.restored
    return this.fingerprint()
  }

  private async rehydrate(scope: string): Promise<void> {
    const saved = await readCatalogSnapshot(catalogSnapshotName(SNAPSHOT_BASE, scope), (value) => {
      const models = parsePersistedCopilotModelEntries(value)
      return models.length === 0 ? undefined : models
    })
    if (saved === undefined) return
    this.models = saved.models
    this.source = 'snapshot'
    this.fetchedAt = saved.fetchedAt
  }

  /** Refetch when the listing is older than the TTL, or unconditionally when forced. */
  async refresh(force = false): Promise<void> {
    if (this.inflight !== null) return this.inflight
    const now = this.options.now?.() ?? Date.now()
    if (!force && this.fetchedAt > 0 && now - this.fetchedAt < (this.options.ttlMs ?? DEFAULT_TTL_MS)) return
    this.inflight = this.fetchAndStore(now).finally(() => { this.inflight = null })
    return this.inflight
  }

  private async fetchAndStore(now: number): Promise<void> {
    const fetchFn = this.options.fetchFn ?? fetch
    const { account, credentials } = await this.pool.getEffectiveAccount(undefined, fetchFn, false)
    const bearer = await this.sessions.bearerFor(account.id, credentials, fetchFn)
    const response = await fetchFn(COPILOT_MODELS_URL, {
      method: 'GET',
      headers: { ...copilotHeaders(bearer.token), Accept: 'application/json' },
    })
    if (!response.ok) throw new Error(`Copilot model listing answered ${response.status}`)
    const models = parseCopilotModelsListing(await response.json())
    if (models.length === 0) return
    const changed = this.fingerprint() !== models.map(model => model.id).join('\u0000')
    this.models = models
    this.source = 'live'
    this.fetchedAt = now
    const scope = account.id
    void writeCatalogSnapshot(
      catalogSnapshotName(SNAPSHOT_BASE, scope),
      models.map(model => persistedCopilotModelRecord(model, now)),
      now,
    )
    if (changed) this.options.onChanged?.()
  }
}
