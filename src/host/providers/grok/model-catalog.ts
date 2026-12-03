/** Grok catalog: official Grok Build defaults plus the live /v1/models listing. */
import { catalogSnapshotName, rehydrateCatalogCache, writeCatalogSnapshot } from '../../common/catalog-snapshot.ts'
import {
  GROK_REASONING_EFFORTS,
  type GrokCatalogSource,
  type GrokModelOption,
  type GrokReasoningEffort,
} from '../../../shared/grok-contracts.ts'
import type { GrokCredentials, GrokSettings } from './token-store.ts'
import { grokHeaders, grokModelsUrl } from './types.ts'

export type GrokApiBackend = 'responses' | 'chat-completions'

export interface GrokModelEntry {
  id: string
  apiBackend: GrokApiBackend
  name: string
  contextWindow: number
  /**
   * Numeric output reservation. Where xAI publishes a default but no hard text
   * output limit, this holds the default and is not a claim of a hard ceiling.
   */
  maxOutputTokens: number
  reasoningEfforts: readonly GrokReasoningEffort[]
  supportsImages: boolean
  supportsTools: boolean
  described: boolean
  description: string | null
}

type Input = Pick<GrokModelEntry, 'id' | 'name'> & Partial<GrokModelEntry>
function entry(input: Input): GrokModelEntry {
  return {
    contextWindow: 500_000,
    maxOutputTokens: 64_000,
    apiBackend: 'responses',
    reasoningEfforts: GROK_REASONING_EFFORTS,
    supportsImages: true,
    supportsTools: true,
    described: false,
    description: null,
    ...input,
  }
}

/** Source: xai-org/grok-build xai-grok-models/default_models.json (grok-4.7, grok-4.6, grok-4.5). */
export const GROK_MODEL_CATALOG: readonly GrokModelEntry[] = [
  // Grok 4.7 documents 500K context and 128K as the DEFAULT max_output_tokens,
  // not a hard text-output ceiling; there is no published 64K limit. This DTO is
  // numeric-only, so record the default rather than inventing a null hard cap.
  entry({ id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 500_000, maxOutputTokens: 128_000, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], described: true, description: 'Grok 4.7 coding and agentic model.' }),
  entry({ id: 'grok-4.6', name: 'Grok 4.6', contextWindow: 500_000, maxOutputTokens: 64_000, reasoningEfforts: ['low', 'medium', 'high'], described: true, description: "SpaceXAI's frontier coding model." }),
  entry({ id: 'grok-4.5', name: 'Grok 4.5', contextWindow: 500_000, maxOutputTokens: 64_000, reasoningEfforts: ['low', 'medium', 'high'], described: true, description: 'Grok 4.5 coding and agentic model.' }),
]
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = GROK_MODEL_CATALOG.map(item => item.id)

export function resolveGrokModel(entries: readonly GrokModelEntry[], id: string): GrokModelEntry {
  const wanted = id.trim()
  return entries.find(item => item.id === wanted)
    ?? GROK_MODEL_CATALOG.find(item => item.id === wanted)
    ?? entry({ id: wanted, name: wanted || 'Unknown model', description: 'Not in the live or bundled catalog; conservative text-only limits are used.' })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function parseGrokModelList(value: unknown): GrokModelEntry[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.data)) return undefined
  const bundled = new Map(GROK_MODEL_CATALOG.map(item => [item.id, item]))
  const seen = new Set<string>()
  const entries: GrokModelEntry[] = []
  for (const raw of value.data) {
    if (!isRecord(raw)) continue
    const id = stringValue(raw.id)
    if (id === undefined || seen.has(id)) continue
    if (raw.supported_in_api === false || raw.hidden === true || /(?:image|imagine|video)/i.test(id)) continue
    seen.add(id)
    const known = bundled.get(id)
    if (known !== undefined) { entries.push({ ...known }); continue }
    const context = positiveInt(raw.context_window, positiveInt(raw.context_length, 500_000))
    entries.push(entry({
      id,
      name: stringValue(raw.name) ?? id,
      contextWindow: context,
      apiBackend: raw.api_backend === 'chat_completions' ? 'chat-completions' : 'responses',
      description: stringValue(raw.description) ?? null,
      supportsImages: raw.supports_images !== false,
      supportsTools: raw.supports_tools !== false,
    }))
  }
  return entries.length === 0 ? undefined : entries
}

export function persistedGrokModelEntries(entries: readonly GrokModelEntry[]): GrokModelEntry[] {
  return entries.map(item => ({ ...item, reasoningEfforts: [...item.reasoningEfforts] }))
}

export function parsePersistedGrokModelEntries(value: unknown): GrokModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: GrokModelEntry[] = []
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const id = stringValue(raw.id)
    if (id === undefined) continue
    const efforts = Array.isArray(raw.reasoningEfforts)
      ? raw.reasoningEfforts.filter((effort): effort is GrokReasoningEffort => (GROK_REASONING_EFFORTS as readonly string[]).includes(String(effort)))
      : []
    entries.push({
      id,
      name: stringValue(raw.name) ?? id,
      apiBackend: raw.apiBackend === 'chat-completions' ? 'chat-completions' : 'responses',
      contextWindow: positiveInt(raw.contextWindow, 500_000),
      maxOutputTokens: positiveInt(raw.maxOutputTokens, 64_000),
      reasoningEfforts: [...new Set(efforts)],
      supportsImages: raw.supportsImages === true,
      supportsTools: raw.supportsTools !== false,
      described: raw.described === true,
      description: stringValue(raw.description) ?? null,
    })
  }
  return entries.length === 0 ? undefined : entries
}

const capacity = (value: number): string => value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'
export function describeGrokModel(item: GrokModelEntry): string {
  return [item.reasoningEfforts.length === 0 ? 'no reasoning control' : 'reasoning', item.supportsImages ? 'image' : 'text', capacity(item.contextWindow)].join(' | ')
}

export function grokModelOptions(
  entries: readonly GrokModelEntry[],
  settings: Pick<GrokSettings, 'enabledModelIds' | 'contextWindowOverrides'>,
  source: GrokCatalogSource,
): GrokModelOption[] {
  const selected = settings.enabledModelIds
  return entries.map(item => ({
    id: item.id,
    name: item.name,
    hint: describeGrokModel(item),
    enabled: source === 'bundled' || selected === null || selected.includes(item.id),
    defaultContextWindow: item.contextWindow,
    contextWindow: settings.contextWindowOverrides[item.id] ?? item.contextWindow,
    defaultMaxTokens: item.maxOutputTokens,
    maxOutputTokens: item.maxOutputTokens,
    reasoningEfforts: item.reasoningEfforts,
    supportsImages: item.supportsImages,
    supportsTools: item.supportsTools,
    described: item.described,
    description: item.description,
  }))
}

export interface GrokCatalogSnapshotState {
  entries: readonly GrokModelEntry[]
  fetchedAt: number
  source: GrokCatalogSource
}

export const GROK_CATALOG_TTL_MS = 5 * 60_000
const SNAPSHOT_SCOPE = 'api'

export class GrokCatalogManager {
  private entries: GrokModelEntry[] = []
  private fetchedAt = 0
  private rehydrated = false
  private inFlight: Promise<GrokModelEntry[]> | null = null

  snapshot(): GrokCatalogSnapshotState {
    return this.entries.length === 0
      ? { entries: GROK_MODEL_CATALOG, fetchedAt: 0, source: 'bundled' }
      : { entries: this.entries, fetchedAt: this.fetchedAt, source: 'live' }
  }
  fingerprint(): string {
    return this.snapshot().entries.map(item => item.id).join('\0')
  }
  async restore(): Promise<void> {
    if (this.rehydrated) return
    this.rehydrated = true
    await rehydrateCatalogCache(catalogSnapshotName('grok', SNAPSHOT_SCOPE), parsePersistedGrokModelEntries, (fetchedAt, models) => {
      this.entries = models
      this.fetchedAt = fetchedAt
    }, this.fetchedAt)
  }
  async warm(credentials: GrokCredentials, fetchFn: typeof fetch = fetch, force = false): Promise<void> {
    await this.restore()
    if (!force && this.entries.length > 0 && Date.now() - this.fetchedAt < GROK_CATALOG_TTL_MS) return
    await this.refresh(credentials, fetchFn)
  }
  async refresh(credentials: GrokCredentials, fetchFn: typeof fetch = fetch): Promise<GrokModelEntry[]> {
    if (this.inFlight !== null) return this.inFlight
    const subscription = credentials.mode === 'subscription'
    const token = subscription ? credentials.accessToken : credentials.apiKey
    if (token === null) throw new Error('Grok credentials are incomplete.')
    this.inFlight = (async () => {
      const response = await fetchFn(grokModelsUrl(subscription), { headers: grokHeaders({ subscription, token }) })
      if (!response.ok) throw new Error('Grok model list returned HTTP ' + response.status)
      const entries = parseGrokModelList(await response.json() as unknown) ?? []
      if (entries.length === 0) throw new Error('Grok returned no usable chat models.')
      const fetchedAt = Date.now()
      void writeCatalogSnapshot(catalogSnapshotName('grok', SNAPSHOT_SCOPE), persistedGrokModelEntries(entries), fetchedAt)
      this.rehydrated = true
      this.entries = entries
      this.fetchedAt = fetchedAt
      return entries
    })()
    return this.inFlight.finally(() => { this.inFlight = null })
  }
}
