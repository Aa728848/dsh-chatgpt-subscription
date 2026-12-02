/**
 * The LongCat model table and its live listing.
 *
 * LongCat answers GET /openai/v1/models with `{ object: "list", data: [{ id }] }`
 * (magpie internal/provider/longcat_test.go pins that shape), so the line keeps the
 * live listing as its catalog and a small bundled table for the capabilities the
 * listing does not carry.
 *
 * Capability source: models.dev's `longcat` provider (LongCat-2.5 lists text, image and
 * video input; LongCat-2.0 text only; both declare reasoning and tool calls, and both
 * publish a 1M context window). This line maps image input only, so it advertises
 * text+image until a video wire path is verified; everything else is a conservative
 * local budget and is overridable per model in the settings card.
 */
import { catalogSnapshotName, rehydrateCatalogCache, writeCatalogSnapshot } from '../../common/catalog-snapshot.ts'
import {
  LONGCAT_REASONING_EFFORTS,
  type LongcatCatalogSource,
  type LongcatModelOption,
  type LongcatReasoningEffort,
} from '../../../shared/longcat-contracts.ts'
import { longcatModelsUrl, longcatHeaders } from './types.ts'
import type { LongcatSettings } from './token-store.ts'

export interface LongcatModelEntry {
  id: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  reasoningEfforts: readonly LongcatReasoningEffort[]
  supportsImages: boolean
  supportsTools: boolean
  described: boolean
  description: string | null
}

type Input = Pick<LongcatModelEntry, 'id' | 'name'> & Partial<LongcatModelEntry>
function entry(input: Input): LongcatModelEntry {
  return {
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    reasoningEfforts: [],
    supportsImages: false,
    supportsTools: true,
    described: false,
    description: null,
    ...input,
  }
}

const LONG_BUDGET = { contextWindow: 1_048_576 } as const

/** The bundled fallback table: never filtered against a live listing (see §5.10). */
export const LONGCAT_MODEL_CATALOG: readonly LongcatModelEntry[] = [
  entry({ id: 'LongCat-2.5', name: 'LongCat-2.5', ...LONG_BUDGET, maxOutputTokens: 262_144, reasoningEfforts: LONGCAT_REASONING_EFFORTS, supportsImages: true, described: true }),
  entry({ id: 'LongCat-2.0', name: 'LongCat-2.0', ...LONG_BUDGET, maxOutputTokens: 131_072, reasoningEfforts: LONGCAT_REASONING_EFFORTS, described: true }),
]

export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = LONGCAT_MODEL_CATALOG.map(item => item.id)

export function resolveLongcatModel(entries: readonly LongcatModelEntry[], id: string): LongcatModelEntry {
  const wanted = id.trim()
  return entries.find(item => item.id === wanted)
    ?? LONGCAT_MODEL_CATALOG.find(item => item.id === wanted)
    ?? entry({ id: wanted, name: wanted || '未声明模型', description: '不在实时目录与随包表中：能力按最保守的纯文本预算处理。' })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/** The live listing envelope, merged with the bundled capabilities for the ids it names. */
export function parseLongcatModelList(value: unknown): LongcatModelEntry[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.data)) return undefined
  const bundled = new Map(LONGCAT_MODEL_CATALOG.map(item => [item.id, item]))
  const seen = new Set<string>()
  const entries: LongcatModelEntry[] = []
  for (const raw of value.data) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') continue
    const id = raw.id.trim()
    if (seen.has(id)) continue
    seen.add(id)
    const known = bundled.get(id)
    entries.push(known === undefined ? entry({ id, name: id }) : { ...known })
  }
  return entries
}

/* --------------------------------------------------------------------------- */
/* Catalog snapshot: written and read by the pair below, never by hand (§5.9).   */
/* --------------------------------------------------------------------------- */

/** The writer half of the codec. */
export function persistedLongcatModelEntries(entries: readonly LongcatModelEntry[]): LongcatModelEntry[] {
  return entries.map(item => ({ ...item, reasoningEfforts: [...item.reasoningEfforts] }))
}

/** The reader half: it accepts exactly what `persistedLongcatModelEntries` emits. */
export function parsePersistedLongcatModelEntries(value: unknown): LongcatModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: LongcatModelEntry[] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') continue
    const efforts = Array.isArray(raw.reasoningEfforts)
      ? raw.reasoningEfforts.filter((effort): effort is LongcatReasoningEffort => (LONGCAT_REASONING_EFFORTS as readonly string[]).includes(String(effort)))
      : []
    entries.push({
      id: raw.id.trim(),
      name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : raw.id,
      contextWindow: positiveInt(raw.contextWindow, 128_000),
      maxOutputTokens: positiveInt(raw.maxOutputTokens, 32_768),
      reasoningEfforts: [...new Set(efforts)],
      supportsImages: raw.supportsImages === true,
      supportsTools: raw.supportsTools !== false,
      described: raw.described === true,
      description: typeof raw.description === 'string' && raw.description !== '' ? raw.description : null,
    })
  }
  return entries.length === 0 ? undefined : entries
}

const capacity = (value: number): string => value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'
export function describeLongcatModel(item: LongcatModelEntry): string {
  const reasoning = item.reasoningEfforts.length === 0 ? '上游默认思考' : '思考开关'
  const modality = item.supportsImages ? '图像' : '文本'
  return [reasoning, modality, capacity(item.contextWindow)].join('｜')
}

/**
 * The whitelist is captured against the live catalog, so it is only applied while a
 * live catalog exists: a cold start answering from the bundled table must not be
 * filtered down to nothing (§5.10).
 */
export function longcatModelOptions(
  entries: readonly LongcatModelEntry[],
  settings: Pick<LongcatSettings, 'enabledModelIds' | 'contextWindowOverrides'>,
  source: LongcatCatalogSource,
): LongcatModelOption[] {
  const selected = settings.enabledModelIds
  return entries.map(item => ({
    id: item.id,
    name: item.name,
    hint: describeLongcatModel(item),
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

export interface LongcatCatalogSnapshotState {
  entries: readonly LongcatModelEntry[]
  fetchedAt: number
  source: LongcatCatalogSource
}

const SNAPSHOT_SCOPE = 'api'
export const LONG_CATALOG_TTL_MS = 5 * 60_000

/**
 * Keeps the live listing in memory, rehydrates it from the persisted snapshot at
 * startup (a local read), and refreshes it behind whatever the caller is rendering.
 */
export class LongcatCatalogManager {
  private entries: LongcatModelEntry[] = []
  private fetchedAt = 0
  private rehydrated = false
  private inFlight: Promise<LongcatModelEntry[]> | null = null

  snapshot(): LongcatCatalogSnapshotState {
    return this.entries.length === 0
      ? { entries: LONGCAT_MODEL_CATALOG, fetchedAt: 0, source: 'bundled' }
      : { entries: this.entries, fetchedAt: this.fetchedAt, source: 'live' }
  }
  fingerprint(): string {
    return this.snapshot().entries.map(item => item.id).join('\0')
  }

  /** Rehydrate from the persisted snapshot; no network is involved. */
  async restore(): Promise<void> {
    if (this.rehydrated) return
    this.rehydrated = true
    await rehydrateCatalogCache(catalogSnapshotName('longcat', SNAPSHOT_SCOPE), parsePersistedLongcatModelEntries, (fetchedAt, models) => {
      this.entries = models
      this.fetchedAt = fetchedAt
    }, this.fetchedAt)
  }

  /** A best-effort warm-up: never awaited on a cold read, never allowed to throw. */
  async warm(apiKey: string, fetchFn: typeof fetch = fetch, force = false): Promise<void> {
    await this.restore()
    if (!force && this.entries.length > 0 && Date.now() - this.fetchedAt < LONG_CATALOG_TTL_MS) return
    await this.refresh(apiKey, fetchFn)
  }

  async refresh(apiKey: string, fetchFn: typeof fetch = fetch): Promise<LongcatModelEntry[]> {
    if (this.inFlight !== null) return this.inFlight
    this.inFlight = (async () => {
      const response = await fetchFn(longcatModelsUrl(), { headers: longcatHeaders(apiKey) })
      if (!response.ok) throw new Error('LongCat 模型列表返回 HTTP ' + response.status)
      const entries = parseLongcatModelList(await response.json() as unknown) ?? []
      if (entries.length === 0) throw new Error('LongCat 没有返回可用的聊天模型')
      const fetchedAt = Date.now()
      void writeCatalogSnapshot(catalogSnapshotName('longcat', SNAPSHOT_SCOPE), persistedLongcatModelEntries(entries), fetchedAt)
      this.rehydrated = true
      this.entries = entries
      this.fetchedAt = fetchedAt
      return entries
    })()
    return this.inFlight.finally(() => { this.inFlight = null })
  }
}
