/**
 * Shared route-scoped catalog entry parsers, exact-ID lookup, option-hint builder,
 * and snapshot-backed manager base for `opencode-go` and `opencode-zen`.
 * Each line retains its own exact model IDs, protocol whitelist, and fallback table.
 */
import {
  catalogSnapshotName,
  rehydrateCatalogCache,
  writeCatalogSnapshot,
} from '../../common/catalog-snapshot.ts'
import { isRecord } from '../../common/json-utils.ts'
import { LlmError } from '../../common/llm-compat.ts'

export interface OpenCodeBaseModelEntry<TEffort extends string, TProtocol extends string> {
  id: string
  name: string
  description: string | null
  canonicalId: string | null
  contextWindow: number
  maxOutputTokens: number
  reasoningEfforts: readonly TEffort[]
  supportsTools: boolean
  supportsImages: boolean
  protocol: TProtocol
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function filterEfforts<TEffort extends string>(
  value: unknown,
  allowed: readonly TEffort[],
  dedupe: boolean,
): TEffort[] {
  if (!Array.isArray(value)) return []
  const out = value.filter((effort): effort is TEffort => (allowed as readonly string[]).includes(String(effort)))
  return dedupe ? [...new Set(out)] : out
}

export function mapOpenCodeArray<T>(
  value: unknown,
  mapItem: (raw: Record<string, unknown>, id: string) => T | null,
  requireChatType = false,
): T[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: T[] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') continue
    if (requireChatType && raw.type !== 'chat') continue
    const item = mapItem(raw, raw.id)
    if (item !== null) entries.push(item)
  }
  return entries
}

/** Parse shared fields from a live listing record or persisted snapshot without altering `id`. */
export function parseOpenCodeChatBase<TEffort extends string>(
  raw: Record<string, unknown>,
  id: string,
  allowedEfforts: readonly TEffort[],
  source: 'live' | 'persisted',
  dedupeEfforts = true,
): Omit<OpenCodeBaseModelEntry<TEffort, never>, 'protocol'> {
  const name = typeof raw.name === 'string' && raw.name !== '' ? raw.name : id
  const description = typeof raw.description === 'string' && raw.description !== '' ? raw.description : null
  if (source === 'live') {
    const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {}
    const limit = isRecord(raw.limit) ? raw.limit : {}
    const reasoning = isRecord(capabilities.reasoning) ? capabilities.reasoning : {}
    const modalities = isRecord(raw.modalities) && Array.isArray(raw.modalities.input) ? raw.modalities.input : []
    const contextWindow = positiveInt(limit.context, 128_000)
    return {
      id,
      name,
      description,
      canonicalId: typeof raw.canonical_id === 'string' ? raw.canonical_id : null,
      contextWindow,
      maxOutputTokens: positiveInt(limit.output, contextWindow),
      // Models declaring no effort values accept none; sending one triggers an upstream 400.
      reasoningEfforts: filterEfforts(reasoning.effort, allowedEfforts, true),
      supportsTools: !isRecord(capabilities.tools) || capabilities.tools.supported !== false,
      supportsImages: modalities.some((item) => typeof item === 'string' && item.startsWith('image/')),
    }
  }
  const contextWindow = positiveInt(raw.contextWindow, 128_000)
  return {
    id,
    name,
    description,
    canonicalId: typeof raw.canonicalId === 'string' ? raw.canonicalId : null,
    contextWindow,
    maxOutputTokens: positiveInt(raw.maxOutputTokens, contextWindow),
    reasoningEfforts: filterEfforts(raw.reasoningEfforts, allowedEfforts, dedupeEfforts),
    supportsTools: raw.supportsTools !== false,
    supportsImages: raw.supportsImages === true,
  }
}

export function clonePersistedOpenCodeEntries<TEntry extends { reasoningEfforts: readonly string[] }>(
  entries: readonly TEntry[],
): TEntry[] {
  return entries.map((entry) => ({ ...entry, reasoningEfforts: [...entry.reasoningEfforts] }))
}

/** Exact-ID lookup with optional bundled fallback; never strips suffixes or aliases across routes. */
export function findOpenCodeModel<T extends { id: string }>(
  id: string,
  primary: readonly T[],
  notFoundMessage: string,
  fallback?: readonly T[],
): T {
  const match = primary.find((item) => item.id === id) ?? fallback?.find((item) => item.id === id)
  if (match === undefined) throw new LlmError(notFoundMessage, 'NOT_FOUND')
  return match
}

export function buildOpenCodeModelOptionBase<TEffort extends string, TProtocol extends string>(
  entry: OpenCodeBaseModelEntry<TEffort, TProtocol>,
  settings: {
    readonly enabledModelIds: readonly string[] | null
    readonly contextWindowOverrides: Readonly<Record<string, number>>
  },
  extraTags?: { readonly beforeEffort?: readonly string[]; readonly afterTools?: readonly string[] },
) {
  const contextWindow = settings.contextWindowOverrides[entry.id] ?? entry.contextWindow
  const capabilities: string[] = [
    contextWindow >= 1_000_000 ? '1M' : Math.round(contextWindow / 1000) + 'K',
    entry.supportsImages ? 'text+image' : 'text',
    entry.protocol,
    ...(extraTags?.beforeEffort ?? []),
  ]
  if (entry.reasoningEfforts.length > 0) capabilities.push('effort ' + entry.reasoningEfforts.join('/'))
  if (!entry.supportsTools) capabilities.push('no tools')
  if (extraTags?.afterTools !== undefined) capabilities.push(...extraTags.afterTools)
  return {
    id: entry.id,
    name: entry.name,
    hint: capabilities.join(' · '),
    enabled: settings.enabledModelIds === null || settings.enabledModelIds.includes(entry.id),
    defaultContextWindow: entry.contextWindow,
    contextWindow,
    defaultMaxTokens: entry.maxOutputTokens,
    reasoningEfforts: entry.reasoningEfforts,
    supportsTools: entry.supportsTools,
    supportsImages: entry.supportsImages,
    description: entry.description,
    canonicalId: entry.canonicalId,
    protocol: entry.protocol,
  }
}

/** Scope-keyed live catalog manager with disk snapshot rehydration and in-flight deduplication. */
export class OpenCodeScopedCatalogStore<TEntry extends { id: string }, TTarget> {
  private scope = ''
  protected entries: TEntry[]
  private fetchedAt = 0
  private rehydrated = false
  private inFlight: Promise<TEntry[]> | null = null
  private readonly config: {
    readonly providerId: string
    readonly ttlMs: number
    readonly initialEntries: () => TEntry[]
    readonly scopeOf: (target: TTarget) => string
    readonly isCacheFresh: (entries: readonly TEntry[], fetchedAt: number, now: number, ttlMs: number) => boolean
    readonly parsePersisted: (value: unknown) => TEntry[] | undefined
    readonly serializeEntries: (entries: readonly TEntry[]) => TEntry[]
    readonly fetchRaw: (target: TTarget, fetchFn: typeof fetch) => Promise<unknown>
    readonly parseLive: (value: unknown) => TEntry[] | undefined
    readonly emptyErrorMessage: string
  }

  constructor(config: OpenCodeScopedCatalogStore<TEntry, TTarget>['config']) {
    this.config = config
    this.entries = config.initialEntries()
  }

  snapshot(): { entries: readonly TEntry[]; fetchedAt: number; scope: string } {
    return { entries: this.entries, fetchedAt: this.fetchedAt, scope: this.scope }
  }

  async restore(scope: string): Promise<readonly TEntry[]> {
    await this.rehydrate(scope)
    return this.entries
  }

  fingerprint(): string {
    return this.entries.map((entry) => entry.id).join('\0')
  }

  private async rehydrate(scope: string): Promise<void> {
    if (this.rehydrated && this.scope === scope) return
    this.scope = scope
    this.rehydrated = true
    this.entries = this.config.initialEntries()
    this.fetchedAt = 0
    await rehydrateCatalogCache(
      catalogSnapshotName(this.config.providerId, scope),
      this.config.parsePersisted,
      (fetchedAt, models) => {
        this.entries = models
        this.fetchedAt = fetchedAt
      },
      this.fetchedAt,
    )
  }

  async warm(target: TTarget, fetchFn: typeof fetch = fetch, force = false): Promise<readonly TEntry[]> {
    await this.rehydrate(this.config.scopeOf(target))
    if (!force && this.config.isCacheFresh(this.entries, this.fetchedAt, Date.now(), this.config.ttlMs)) {
      return this.entries
    }
    return this.refresh(target, fetchFn)
  }

  async refresh(target: TTarget, fetchFn: typeof fetch = fetch): Promise<TEntry[]> {
    const scope = this.config.scopeOf(target)
    if (this.inFlight !== null && this.scope === scope) return this.inFlight
    if (this.inFlight !== null) await this.inFlight.catch(() => undefined)
    this.scope = scope
    this.rehydrated = true
    this.inFlight = (async () => {
      const raw = await this.config.fetchRaw(target, fetchFn)
      const entries = this.config.parseLive(raw) ?? []
      if (entries.length === 0) throw new Error(this.config.emptyErrorMessage)
      const fetchedAt = Date.now()
      void writeCatalogSnapshot(catalogSnapshotName(this.config.providerId, scope), this.config.serializeEntries(entries), fetchedAt)
      // A concurrent caller may have switched scopes; return this caller's catalog without clobbering state.
      if (this.scope !== scope) return entries
      this.entries = entries
      this.fetchedAt = fetchedAt
      return entries
    })()
    return this.inFlight.finally(() => { this.inFlight = null })
  }
}
