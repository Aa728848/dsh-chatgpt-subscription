/**
 * Shared endpoint-and-key-scoped live model catalog with local-first snapshot rehydration.
 */
import fs from 'node:fs/promises'
import {
  catalogSnapshotName,
  catalogSnapshotPath,
  readCatalogSnapshot,
  writeCatalogSnapshot,
} from './catalog-snapshot.ts'

export type ScopedCatalogState = 'idle' | 'ready' | 'stale' | 'error'

export interface ScopedCatalogDto {
  state: ScopedCatalogState
  fetchedAt: number | null
  error: string | null
}

export interface ScopedCatalogSnapshot<TEntry> {
  entries: readonly TEntry[]
  fetchedAt: number | null
  error: string | null
  state: ScopedCatalogState
  credentialScope: string | null
  /** False while entries are the shipped fallback table rather than a live listing. */
  live: boolean
}

export interface ScopedCatalogHooks<TEntry, TCredentials> {
  readonly providerId: string
  readonly defaultTtlMs: number
  readonly fallbackEntries: () => readonly TEntry[]
  readonly readCredentials: () => Promise<TCredentials | null>
  readonly scopeOf: (credentials: TCredentials) => string
  readonly parsePersisted: (raw: unknown) => readonly TEntry[] | undefined
  readonly serializeEntry: (entry: TEntry) => object
  readonly fetchModels: (credentials: TCredentials, fetchFn: typeof fetch) => Promise<readonly TEntry[]>
  readonly safeErrorDetail: (error: unknown, credentials: TCredentials) => string
  readonly fingerprint?: (entries: readonly TEntry[]) => string
  readonly isStaleOnError?: (entries: readonly TEntry[], live: boolean) => boolean
  readonly fetchFn?: typeof fetch
  readonly now?: () => number
  readonly ttlMs?: number
  readonly onChanged?: (entries: readonly TEntry[]) => void
}

function fingerprint<TEntry>(entries: readonly TEntry[]): string {
  return JSON.stringify(entries)
}

export class ScopedCatalogManager<TEntry, TCredentials> {
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly onChanged: (entries: readonly TEntry[]) => void
  private entries: readonly TEntry[]
  private fetchedAt: number | null = null
  private error: string | null = null
  private state: ScopedCatalogState = 'idle'
  private live = false
  private credentialScope: string | null = null
  private warmedScope: string | null = null
  private warming: Promise<string> | null = null
  private refreshing: Promise<boolean> | null = null
  private refreshScope: string | null = null
  private epoch = 0

  constructor(private readonly hooks: ScopedCatalogHooks<TEntry, TCredentials>) {
    this.entries = hooks.fallbackEntries()
    this.fetchFn = hooks.fetchFn ?? fetch
    this.now = hooks.now ?? Date.now
    this.ttlMs = hooks.ttlMs ?? hooks.defaultTtlMs
    this.onChanged = hooks.onChanged ?? (() => undefined)
  }

  snapshot(): ScopedCatalogSnapshot<TEntry> {
    return {
      entries: this.entries,
      fetchedAt: this.fetchedAt,
      error: this.error,
      state: this.state,
      credentialScope: this.credentialScope,
      live: this.live,
    }
  }

  dto(): ScopedCatalogDto {
    return { state: this.state, fetchedAt: this.fetchedAt, error: this.error }
  }

  reset(): void {
    this.epoch += 1
    this.clearToFallback(true)
    this.warming = null
    this.refreshing = null
    this.refreshScope = null
  }

  private clearToFallback(clearScopes: boolean): void {
    this.entries = this.hooks.fallbackEntries()
    this.fetchedAt = null
    this.error = null
    this.state = 'idle'
    this.live = false
    if (clearScopes) {
      this.credentialScope = null
      this.warmedScope = null
    }
  }

  private fingerprintOf(entries: readonly TEntry[]): string {
    return this.hooks.fingerprint ? this.hooks.fingerprint(entries) : fingerprint(entries)
  }

  /** Local disk only; network refresh never blocks this answer. */
  warm(): Promise<string> {
    if (this.warming !== null) return this.warming
    const epoch = this.epoch
    this.warming = (async () => {
      const credentials = await this.hooks.readCredentials()
      if (credentials === null) {
        if (epoch === this.epoch) this.clearToFallback(true)
        return this.fingerprintOf(this.entries)
      }
      const scope = this.hooks.scopeOf(credentials)
      if (epoch !== this.epoch) return this.fingerprintOf(this.entries)
      if (this.warmedScope === scope && this.credentialScope === scope) return this.fingerprintOf(this.entries)
      if (this.credentialScope !== null && this.credentialScope !== scope) {
        this.entries = this.hooks.fallbackEntries()
        this.fetchedAt = null
        this.error = null
        this.live = false
      }
      this.credentialScope = scope
      const before = this.fingerprintOf(this.entries)
      const snapshot = await readCatalogSnapshot(
        catalogSnapshotName(this.hooks.providerId, scope),
        this.hooks.parsePersisted as never,
      )
      if (epoch !== this.epoch) return this.fingerprintOf(this.entries)
      if (snapshot !== undefined) {
        this.entries = snapshot.models as readonly TEntry[]
        this.fetchedAt = snapshot.fetchedAt
        this.state = 'ready'
        this.error = null
        this.live = true
      } else {
        this.clearToFallback(false)
      }
      this.warmedScope = scope
      const after = this.fingerprintOf(this.entries)
      if (before !== after) this.onChanged(this.entries)
      return after
    })().finally(() => { if (epoch === this.epoch) this.warming = null })
    return this.warming
  }

  startRefresh(force = false): void {
    void this.refresh(force).catch(() => undefined)
  }

  /** Network refresh, deduplicated per credential scope. */
  async refresh(force = false): Promise<boolean> {
    await this.warm()
    const credentials = await this.hooks.readCredentials()
    if (credentials === null) return false
    const scope = this.hooks.scopeOf(credentials)
    if (this.credentialScope !== null && this.credentialScope !== scope) {
      this.entries = this.hooks.fallbackEntries()
      this.fetchedAt = null
      this.live = false
      this.warmedScope = scope
    }
    this.credentialScope = scope
    if (!force && this.fetchedAt !== null && this.now() - this.fetchedAt < this.ttlMs) return false
    if (this.refreshing !== null && this.refreshScope === scope) return this.refreshing
    const epoch = this.epoch
    const before = this.fingerprintOf(this.entries)
    const promise = (async (): Promise<boolean> => {
      try {
        const entries = await this.hooks.fetchModels(credentials, this.fetchFn)
        if (epoch !== this.epoch || this.credentialScope !== scope) return false
        this.entries = entries
        this.fetchedAt = this.now()
        this.error = null
        this.state = 'ready'
        this.live = true
        this.warmedScope = scope
        const after = this.fingerprintOf(entries)
        const snapshotName = catalogSnapshotName(this.hooks.providerId, scope)
        if (entries.length > 0) {
          await writeCatalogSnapshot(snapshotName, entries.map(this.hooks.serializeEntry), this.fetchedAt)
        } else {
          // A valid empty listing is authoritative; do not resurrect old models on restart.
          await fs.unlink(catalogSnapshotPath(snapshotName)).catch(() => undefined)
        }
        if (before !== after) {
          this.onChanged(entries)
          return true
        }
        return false
      } catch (error) {
        if (epoch === this.epoch && this.credentialScope === scope) {
          this.error = this.hooks.safeErrorDetail(error, credentials)
          const stale = this.hooks.isStaleOnError ? this.hooks.isStaleOnError(this.entries, this.live) : this.live
          this.state = stale ? 'stale' : 'error'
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
