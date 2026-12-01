import { catalogSnapshotName, catalogSnapshotPath, rehydrateCatalogCache, writeCatalogSnapshot } from '../../common/catalog-snapshot.ts'
import type { Sub2ApiCatalogDto, Sub2ApiModelDto } from '../../../shared/sub2api-contracts.ts'
import type { Sub2ApiSettings } from './token-store.ts'
import { fetchSub2ApiModels } from './client.ts'

export interface Sub2ApiModelEntry {
  id: string
  name: string
  vendor: string | null
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
}

const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}
function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}
function imageFlag(raw: Record<string, unknown>): boolean {
  if (raw.supports_images === true || raw.supportsImages === true) return true
  const caps = isRecord(raw.capabilities) ? raw.capabilities : undefined
  if (caps?.vision === true || caps?.image_input === true || caps?.supports_vision === true) return true
  const architecture = isRecord(raw.architecture) ? raw.architecture : undefined
  const inputs = Array.isArray(architecture?.input_modalities) ? architecture.input_modalities
    : Array.isArray(raw.input_modalities) ? raw.input_modalities
      : isRecord(raw.modalities) && Array.isArray(raw.modalities.input) ? raw.modalities.input : []
  return inputs.some(item => typeof item === 'string' && (item === 'image' || item.startsWith('image/')))
}

/**
 * Parse every listing shape Sub2API deployments use for `/v1/models`:
 * OpenAI (`data[].id`), Anthropic (`data[].id` + `display_name`) and Gemini
 * (`models[].name = "models/..."`). Capabilities are read only when the gateway
 * actually sends them; nothing is guessed from a model name.
 */
export function parseSub2ApiModelListing(payload: unknown): Sub2ApiModelEntry[] {
  if (!isRecord(payload)) return []
  const rawEntries = Array.isArray(payload.data) ? payload.data
    : Array.isArray(payload.models) ? payload.models : []
  const entries: Sub2ApiModelEntry[] = []
  const seen = new Set<string>()
  for (const raw of rawEntries) {
    if (!isRecord(raw)) continue
    const rawId = text(raw.id) ?? text(raw.model) ?? text(raw.name)
    if (rawId === null) continue
    const id = rawId.startsWith('models/') ? rawId.slice('models/'.length) : rawId
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const display = text(raw.display_name) ?? text(raw.displayName)
    const name = display !== null && display !== id ? display : id
    const owned = text(raw.owned_by) ?? text(raw.ownedBy) ?? text(raw.vendor)
    const slash = id.indexOf('/')
    const vendor = owned ?? (slash > 0 ? id.slice(0, slash) : null)
    const contextWindow = positiveInt(raw.context_window) ?? positiveInt(raw.context_length)
      ?? positiveInt(raw.max_context_window) ?? positiveInt(raw.inputTokenLimit) ?? DEFAULT_CONTEXT_WINDOW
    const maxOutputTokens = positiveInt(raw.max_output_tokens) ?? positiveInt(raw.max_tokens)
      ?? positiveInt(raw.outputTokenLimit) ?? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, contextWindow)
    entries.push({ id, name, vendor, contextWindow, maxOutputTokens, supportsImages: imageFlag(raw) })
  }
  return entries
}

/**
 * Read the group shape from a model listing. This is only a save-time default:
 * an explicit account protocol always wins, and a shape we cannot name falls
 * back to the Chat entry every deployment supports.
 */
export function detectSub2ApiProtocol(payload: unknown): 'responses' | 'messages' | 'gemini' | 'chat' {
  if (!isRecord(payload)) return 'chat'
  if (Array.isArray(payload.models)) return 'gemini'
  if (!Array.isArray(payload.data)) return 'chat'
  const anthropicShaped = payload.data.some(raw => isRecord(raw)
    && (typeof raw.display_name === 'string' || typeof raw.displayName === 'string'))
  return anthropicShaped ? 'messages' : 'responses'
}

export function persistedSub2ApiModelEntries(entries: readonly Sub2ApiModelEntry[]): Sub2ApiModelEntry[] {
  return entries.map(entry => ({ ...entry }))
}

export function parsePersistedSub2ApiModelEntries(value: unknown): Sub2ApiModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: Sub2ApiModelEntry[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const id = text(raw.id)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    const contextWindow = positiveInt(raw.contextWindow) ?? DEFAULT_CONTEXT_WINDOW
    entries.push({
      id,
      name: text(raw.name) ?? id,
      vendor: text(raw.vendor),
      contextWindow,
      maxOutputTokens: positiveInt(raw.maxOutputTokens) ?? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, contextWindow),
      supportsImages: raw.supportsImages === true,
    })
  }
  return entries
}

export function resolveSub2ApiModel(entries: readonly Sub2ApiModelEntry[], id: string): Sub2ApiModelEntry | undefined {
  return entries.find(entry => entry.id === id)
}

function capacityLabel(tokens: number): string {
  return tokens >= 1_000_000 ? Math.round(tokens / 100_000) / 10 + 'M' : Math.round(tokens / 1000) + 'K'
}

export function sub2ApiModelOptions(entries: readonly Sub2ApiModelEntry[], settings: Sub2ApiSettings): Sub2ApiModelDto[] {
  return entries.map(entry => {
    const contextWindow = settings.contextWindowOverrides[entry.id] ?? entry.contextWindow
    // The checklist already groups by vendor; repeating it in every row is the
    // duplicate fact the UI discipline forbids.
    const hint = [capacityLabel(contextWindow), entry.supportsImages ? 'text+image' : 'text'].join(' · ')
    return {
      id: entry.id,
      name: entry.name,
      hint,
      enabled: settings.enabledModelIds === null || settings.enabledModelIds.includes(entry.id),
      contextWindow,
      defaultContextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      supportsImages: entry.supportsImages,
      vendor: entry.vendor,
    }
  })
}

export class Sub2ApiCatalogManager {
  private scope = ''
  private entries: Sub2ApiModelEntry[] = []
  private fetchedAt = 0
  private rehydrated = false
  private state: Sub2ApiCatalogDto['state'] = 'idle'
  private error: string | null = null
  private inFlight: Promise<Sub2ApiModelEntry[]> | null = null
  private readonly ttlMs: number

  constructor(ttlMs = 5 * 60_000) { this.ttlMs = ttlMs }

  snapshot(): { entries: readonly Sub2ApiModelEntry[]; fetchedAt: number; scope: string } {
    return { entries: this.entries, fetchedAt: this.fetchedAt, scope: this.scope }
  }

  dto(): Sub2ApiCatalogDto {
    return { state: this.state, fetchedAt: this.fetchedAt > 0 ? this.fetchedAt : null, error: this.error, count: this.entries.length }
  }

  fingerprint(): string {
    return this.entries.map(entry => entry.id).join('\0')
  }

  reset(): void {
    this.entries = []
    this.fetchedAt = 0
    this.rehydrated = false
    this.scope = ''
    this.state = 'idle'
    this.error = null
  }

  async restore(scope: string): Promise<readonly Sub2ApiModelEntry[]> {
    await this.rehydrate(scope)
    return this.entries
  }

  private async rehydrate(scope: string): Promise<void> {
    if (this.rehydrated && this.scope === scope) return
    this.scope = scope
    this.rehydrated = true
    this.entries = []
    this.fetchedAt = 0
    this.state = 'idle'
    this.error = null
    await rehydrateCatalogCache(catalogSnapshotName('sub2api', scope), parsePersistedSub2ApiModelEntries, (fetchedAt, models) => {
      this.entries = models
      this.fetchedAt = fetchedAt
      this.state = 'stale'
    }, this.fetchedAt)
  }

  async warm(target: { accountId: string; baseUrl: string; apiKey: string }, fetchFn: typeof fetch = fetch): Promise<readonly Sub2ApiModelEntry[]> {
    await this.rehydrate(target.accountId)
    if (this.entries.length > 0) {
      if (Date.now() - this.fetchedAt < this.ttlMs) return this.entries
      this.startRefresh(target, fetchFn)
      return this.entries
    }
    return this.refresh(target, fetchFn)
  }

  startRefresh(target: { accountId: string; baseUrl: string; apiKey: string }, fetchFn: typeof fetch = fetch): void {
    void this.refresh(target, fetchFn).catch(() => undefined)
  }

  /** Refresh behind a status answer only when the cached listing is missing or stale. */
  startWarm(target: { accountId: string; baseUrl: string; apiKey: string }, fetchFn: typeof fetch = fetch): void {
    if (this.scope !== target.accountId) { void this.warm(target, fetchFn).catch(() => undefined); return }
    if (this.entries.length > 0 && Date.now() - this.fetchedAt < this.ttlMs) return
    this.startRefresh(target, fetchFn)
  }

  async refresh(target: { accountId: string; baseUrl: string; apiKey: string }, fetchFn: typeof fetch = fetch): Promise<Sub2ApiModelEntry[]> {
    if (this.inFlight !== null && this.scope === target.accountId) return this.inFlight
    if (this.inFlight !== null) await this.inFlight.catch(() => undefined)
    const scope = target.accountId
    this.scope = scope
    this.rehydrated = true
    this.inFlight = (async () => {
      try {
        const payload = await fetchSub2ApiModels(target.baseUrl, target.apiKey, fetchFn)
        const entries = parseSub2ApiModelListing(payload)
        if (entries.length === 0) throw new Error('Sub2API returned no usable models for this key')
        const fetchedAt = Date.now()
        void writeCatalogSnapshot(catalogSnapshotName('sub2api', scope), persistedSub2ApiModelEntries(entries), fetchedAt)
        if (this.scope !== scope) return entries
        this.entries = entries
        this.fetchedAt = fetchedAt
        this.state = 'ready'
        this.error = null
        return entries
      } catch (error) {
        if (this.scope === scope) {
          this.state = this.entries.length > 0 ? 'stale' : 'error'
          this.error = error instanceof Error ? error.message : String(error)
        }
        throw error
      }
    })()
    return this.inFlight.finally(() => { this.inFlight = null })
  }
}

export { catalogSnapshotPath }
