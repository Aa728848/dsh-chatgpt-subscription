/** Only Vercel's documented featured IDs enter this plan catalog; live data never adds billable pay-as-you-go models. */
import { isRecord } from '../../common/json-utils.ts'
import { catalogSnapshotName, rehydrateCatalogCache, writeCatalogSnapshot } from '../../common/catalog-snapshot.ts'
import {
  VERCEL_TOKEN_PASS_REASONING_EFFORTS,
  type VercelTokenPassCatalogSource,
  type VercelTokenPassModelOption,
  type VercelTokenPassReasoningEffort,
} from '../../../shared/vercel-token-pass-contracts.ts'
import type { VercelTokenPassSettings } from './token-store.ts'
import {
  VERCEL_AI_GATEWAY_MODELS_URL,
  VERCEL_TOKEN_PASS_DEFAULT_CACHE_TTL_MS,
  VERCEL_TOKEN_PASS_DEEPSEEK_CACHE_TTL_MS,
  VERCEL_TOKEN_PASS_USER_AGENT,
} from './types.ts'

export interface VercelTokenPassModelEntry {
  id: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  reasoningEfforts: readonly VercelTokenPassReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  supportsTools: boolean
  supportsExplicitCache: boolean
  automaticRouting: boolean
  cacheTtlMs: number
  described: boolean
  description: string | null
}

type EntryInput = Pick<VercelTokenPassModelEntry, 'id' | 'name' | 'contextWindow' | 'maxOutputTokens'> & Partial<VercelTokenPassModelEntry>
function entry(input: EntryInput): VercelTokenPassModelEntry {
  return {
    reasoningEfforts: [],
    thinkingDisableable: false,
    supportsImages: false,
    supportsTools: true,
    supportsExplicitCache: false,
    automaticRouting: false,
    cacheTtlMs: VERCEL_TOKEN_PASS_DEFAULT_CACHE_TTL_MS,
    described: true,
    description: null,
    ...input,
  }
}

const KIMI_EFFORTS: readonly VercelTokenPassReasoningEffort[] = ['low', 'high', 'max']
const DEEPSEEK_EFFORTS: readonly VercelTokenPassReasoningEffort[] = ['none', 'low', 'high', 'max']
const ERGO_EFFORTS: readonly VercelTokenPassReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export const VERCEL_TOKEN_PASS_MODEL_CATALOG: readonly VercelTokenPassModelEntry[] = [
  entry({ id: 'moonshotai/kimi-k3', name: 'Kimi K3', contextWindow: 1_000_000, maxOutputTokens: 131_072, reasoningEfforts: KIMI_EFFORTS, supportsImages: true, supportsExplicitCache: true }),
  entry({ id: 'moonshotai/kimi-k3.1-pro', name: 'Kimi K3.1 Pro', contextWindow: 1_000_000, maxOutputTokens: 262_144, reasoningEfforts: KIMI_EFFORTS, supportsImages: true }),
  entry({ id: 'zai/glm-5.3', name: 'GLM 5.3', contextWindow: 1_000_000, maxOutputTokens: 1_000_000, reasoningEfforts: KIMI_EFFORTS, supportsExplicitCache: true }),
  entry({ id: 'zai/glm-5.3-flash', name: 'GLM 5.3 Flash', contextWindow: 1_000_000, maxOutputTokens: 131_000, reasoningEfforts: KIMI_EFFORTS, supportsImages: true }),
  entry({ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1_048_576, maxOutputTokens: 32_768, reasoningEfforts: DEEPSEEK_EFFORTS, thinkingDisableable: true, supportsImages: true, automaticRouting: true, cacheTtlMs: VERCEL_TOKEN_PASS_DEEPSEEK_CACHE_TTL_MS }),
  entry({ id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', contextWindow: 1_048_576, maxOutputTokens: 262_144, reasoningEfforts: DEEPSEEK_EFFORTS, thinkingDisableable: true, supportsImages: true, cacheTtlMs: VERCEL_TOKEN_PASS_DEEPSEEK_CACHE_TTL_MS }),
  entry({ id: 'deepseek/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', contextWindow: 1_048_576, maxOutputTokens: 262_144, reasoningEfforts: DEEPSEEK_EFFORTS, thinkingDisableable: true, supportsImages: true, cacheTtlMs: VERCEL_TOKEN_PASS_DEEPSEEK_CACHE_TTL_MS }),
  entry({ id: 'amazon/ergo-1.0', name: 'Amazon Ergo 1.0', contextWindow: 1_048_576, maxOutputTokens: 131_072, reasoningEfforts: ERGO_EFFORTS, supportsExplicitCache: true }),
]
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = VERCEL_TOKEN_PASS_MODEL_CATALOG.map(item => item.id)
const bundledById = new Map(VERCEL_TOKEN_PASS_MODEL_CATALOG.map(item => [item.id, item]))

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}
function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}
function liveEfforts(raw: Record<string, unknown>, fallback: readonly VercelTokenPassReasoningEffort[]): readonly VercelTokenPassReasoningEffort[] {
  if (!Array.isArray(raw.reasoning_options)) return fallback
  for (const option of raw.reasoning_options) {
    if (!isRecord(option) || option.type !== 'effort' || !Array.isArray(option.values)) continue
    return [...new Set(option.values.filter((value): value is VercelTokenPassReasoningEffort =>
      (VERCEL_TOKEN_PASS_REASONING_EFFORTS as readonly string[]).includes(String(value))))]
  }
  return []
}

/** Parse the public Gateway listing, updating known featured rows only. */
export function parseVercelTokenPassModelList(value: unknown): VercelTokenPassModelEntry[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.data)) return undefined
  const entries: VercelTokenPassModelEntry[] = []
  const seen = new Set<string>()
  for (const raw of value.data) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue
    const known = bundledById.get(raw.id.trim())
    if (known === undefined || seen.has(known.id)) continue
    seen.add(known.id)
    const modalities = isRecord(raw.modalities) && Array.isArray(raw.modalities.input) ? raw.modalities.input : null
    const tags = Array.isArray(raw.tags) ? raw.tags : null
    const efforts = liveEfforts(raw, known.reasoningEfforts)
    const description = typeof raw.description === 'string' && raw.description.trim() !== '' ? raw.description.trim() : null
    entries.push({
      ...known,
      name: text(raw.name, known.name),
      contextWindow: positiveInt(raw.context_window, known.contextWindow),
      maxOutputTokens: positiveInt(raw.max_tokens, known.maxOutputTokens),
      reasoningEfforts: efforts,
      thinkingDisableable: efforts.includes('none'),
      supportsImages: modalities === null ? known.supportsImages : modalities.includes('image'),
      supportsTools: tags === null ? known.supportsTools : tags.includes('tool-use'),
      supportsExplicitCache: tags === null ? known.supportsExplicitCache : tags.includes('explicit-caching'),
      described: description !== null || known.described,
      description,
    })
  }
  return entries
}

export function persistedVercelTokenPassModelEntries(entries: readonly VercelTokenPassModelEntry[]): VercelTokenPassModelEntry[] {
  return entries.map(item => ({ ...item, reasoningEfforts: [...item.reasoningEfforts] }))
}
export function parsePersistedVercelTokenPassModelEntries(value: unknown): VercelTokenPassModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: VercelTokenPassModelEntry[] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue
    const known = bundledById.get(raw.id.trim())
    if (known === undefined) continue
    const efforts = Array.isArray(raw.reasoningEfforts)
      ? raw.reasoningEfforts.filter((effort): effort is VercelTokenPassReasoningEffort => known.reasoningEfforts.includes(effort as VercelTokenPassReasoningEffort))
      : known.reasoningEfforts
    entries.push({
      ...known,
      name: text(raw.name, known.name),
      contextWindow: positiveInt(raw.contextWindow, known.contextWindow),
      maxOutputTokens: positiveInt(raw.maxOutputTokens, known.maxOutputTokens),
      reasoningEfforts: [...new Set(efforts)],
      thinkingDisableable: raw.thinkingDisableable === true && efforts.includes('none'),
      supportsImages: raw.supportsImages === true,
      supportsTools: raw.supportsTools !== false,
      supportsExplicitCache: raw.supportsExplicitCache === true,
      cacheTtlMs: known.cacheTtlMs,
      described: raw.described === true,
      description: typeof raw.description === 'string' && raw.description !== '' ? raw.description : null,
    })
  }
  return entries.length === 0 ? undefined : entries
}

export function resolveVercelTokenPassModel(entries: readonly VercelTokenPassModelEntry[], id: string): VercelTokenPassModelEntry {
  const wanted = id.trim()
  const found = entries.find(item => item.id === wanted) ?? bundledById.get(wanted)
  if (found !== undefined) return found
  return entry({
    id: wanted,
    name: wanted || 'Unknown model',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    reasoningEfforts: [],
    supportsTools: false,
    described: false,
    description: 'Not a documented Token Pass featured model; conservative text-only limits apply.',
  })
}

function capacity(value: number): string {
  return value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'
}
export function describeVercelTokenPassModel(item: VercelTokenPassModelEntry): string {
  const reasoning = item.reasoningEfforts.length > 0 ? '可调思考' : '上游默认思考'
  return [reasoning, item.supportsImages ? '图像' : '文本', capacity(item.contextWindow)].join('｜')
}

export function vercelTokenPassModelOptions(
  entries: readonly VercelTokenPassModelEntry[],
  settings: Pick<VercelTokenPassSettings, 'enabledModelIds' | 'contextWindowOverrides'>,
): VercelTokenPassModelOption[] {
  const selected = settings.enabledModelIds
  return entries.map(item => ({
    id: item.id,
    name: item.name,
    hint: describeVercelTokenPassModel(item),
    enabled: selected === null || selected.includes(item.id),
    defaultContextWindow: item.contextWindow,
    contextWindow: settings.contextWindowOverrides[item.id] ?? item.contextWindow,
    defaultMaxTokens: item.maxOutputTokens,
    maxOutputTokens: item.maxOutputTokens,
    reasoningEfforts: item.reasoningEfforts,
    thinkingDisableable: item.thinkingDisableable,
    supportsImages: item.supportsImages,
    supportsTools: item.supportsTools,
    supportsExplicitCache: item.supportsExplicitCache,
    described: item.described,
    description: item.description,
  }))
}

export interface VercelTokenPassCatalogSnapshotState {
  entries: readonly VercelTokenPassModelEntry[]
  fetchedAt: number
  source: VercelTokenPassCatalogSource
}
const SNAPSHOT_NAME = catalogSnapshotName('vercel-token-pass', 'api')
export const VERCEL_TOKEN_PASS_CATALOG_TTL_MS = 5 * 60_000

export class VercelTokenPassCatalogManager {
  private entries: VercelTokenPassModelEntry[] = []
  private fetchedAt = 0
  private source: VercelTokenPassCatalogSource = 'bundled'
  private rehydrated = false
  private inFlight: Promise<VercelTokenPassModelEntry[]> | null = null

  snapshot(): VercelTokenPassCatalogSnapshotState {
    return this.entries.length === 0
      ? { entries: VERCEL_TOKEN_PASS_MODEL_CATALOG, fetchedAt: 0, source: 'bundled' }
      : { entries: this.entries, fetchedAt: this.fetchedAt, source: this.source }
  }
  fingerprint(): string { return this.snapshot().entries.map(item => item.id).join('\0') }

  async restore(): Promise<void> {
    if (this.rehydrated) return
    this.rehydrated = true
    await rehydrateCatalogCache(SNAPSHOT_NAME, parsePersistedVercelTokenPassModelEntries, (fetchedAt, models) => {
      this.entries = models
      this.fetchedAt = fetchedAt
      this.source = 'snapshot'
    }, this.fetchedAt)
  }

  async warm(fetchFn: typeof fetch = fetch, force = false): Promise<void> {
    await this.restore()
    if (!force && this.entries.length > 0 && Date.now() - this.fetchedAt < VERCEL_TOKEN_PASS_CATALOG_TTL_MS) return
    await this.refresh(fetchFn)
  }

  async refresh(fetchFn: typeof fetch = fetch): Promise<VercelTokenPassModelEntry[]> {
    if (this.inFlight !== null) return this.inFlight
    this.inFlight = (async () => {
      const response = await fetchFn(VERCEL_AI_GATEWAY_MODELS_URL, {
        headers: { accept: 'application/json', 'user-agent': VERCEL_TOKEN_PASS_USER_AGENT },
      })
      if (!response.ok) throw new Error('Vercel AI Gateway model list returned HTTP ' + response.status)
      const entries = parseVercelTokenPassModelList(await response.json() as unknown) ?? []
      if (entries.length === 0) throw new Error('Vercel AI Gateway returned no documented Token Pass featured models')
      const fetchedAt = Date.now()
      void writeCatalogSnapshot(SNAPSHOT_NAME, persistedVercelTokenPassModelEntries(entries), fetchedAt)
      this.rehydrated = true
      this.entries = entries
      this.fetchedAt = fetchedAt
      this.source = 'live'
      return entries
    })()
    return this.inFlight.finally(() => { this.inFlight = null })
  }
}
