/**
 * The Alibaba Token Plan model table.
 *
 * The plans publish no usable listing: /compatible-mode/v1 answers the plan's own
 * inference surface, which needs the plan key to even list, and the console lists the
 * plan's models by product page rather than by API. So the table below is the source of
 * truth and it is never filtered against a live listing.
 *
 * Ids: magpie internal/provider/presets.go, `alibabaPlanModels` (shared by the Bailian,
 * Alibaba Cloud and Qwen Cloud plans; its comment cites Alibaba's Token Plan overview
 * pages). Context windows and output caps are NOT published by the plan: the values below
 * are conservative local budgets and every one of them is overridable per model in the
 * settings card. Image input is only claimed for the Qwen families whose own model pages
 * list vision; everything else stays text-only until a plan document says otherwise.
 */
import type { AtpModelOption, AtpReasoningEffort } from '../../../shared/alibaba-token-plan-contracts.ts'
import { ATP_REASONING_EFFORTS } from '../../../shared/alibaba-token-plan-contracts.ts'

export interface AtpModelEntry {
  id: string
  name: string
  automaticRouting: boolean
  defaultContextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly AtpReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
}

type Input = Pick<AtpModelEntry, 'id' | 'name' | 'defaultContextWindow' | 'defaultMaxTokens' | 'maxOutputTokens'> & Partial<AtpModelEntry>
function model(input: Input): AtpModelEntry {
  return {
    automaticRouting: false,
    reasoningEfforts: ATP_REASONING_EFFORTS,
    thinkingDisableable: true,
    supportsImages: false,
    description: null,
    ...input,
  }
}

const AUTO_BUDGET = { defaultContextWindow: 256_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const MAX_BUDGET = { defaultContextWindow: 256_000, defaultMaxTokens: 65_536, maxOutputTokens: 65_536 } as const
const LONG_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 65_536, maxOutputTokens: 65_536 } as const
const DEEPSEEK_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const
const GLM_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const

const LOCAL_BUDGET_NOTE = '窗口与输出为本地保守预算，套餐文档未公布，可在上方按模型覆盖。'

export const ATP_MODEL_CATALOG: readonly AtpModelEntry[] = [
  model({ id: 'auto', name: 'Auto（套餐动态路由）', automaticRouting: true, ...AUTO_BUDGET, description: '由套餐在可用模型里挑选；' + LOCAL_BUDGET_NOTE }),
  model({ id: 'qwen4-max', name: 'Qwen4 Max', ...LONG_BUDGET, supportsImages: true, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'qwen4-max-preview', name: 'Qwen4 Max Preview', ...LONG_BUDGET, supportsImages: true, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'qwen3.8-max', name: 'Qwen3.8 Max', ...MAX_BUDGET, supportsImages: true, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', ...LONG_BUDGET, supportsImages: true, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'qwen3.7-max', name: 'Qwen3.7 Max', ...MAX_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', ...LONG_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'qwen3.6-flash', name: 'Qwen3.6 Flash', ...LONG_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', ...DEEPSEEK_BUDGET, supportsImages: true, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash（1017）', ...DEEPSEEK_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', ...DEEPSEEK_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro（0813）', ...DEEPSEEK_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash（0731）', ...DEEPSEEK_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'glm-5.3', name: 'GLM 5.3', ...GLM_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'glm-5.2', name: 'GLM 5.2', ...GLM_BUDGET, description: LOCAL_BUDGET_NOTE }),
]

/** The first-run selection: every plan model. Explicitly [] still means all off. */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = ATP_MODEL_CATALOG.map(item => item.id)

export function resolveAtpModel(id: string): AtpModelEntry {
  const wanted = id.trim()
  return ATP_MODEL_CATALOG.find(item => item.id === wanted)
    ?? model({ id: wanted, name: wanted || '未声明模型', ...AUTO_BUDGET, description: '不在随包套餐表中：能力按最保守的纯文本预算处理。' })
}

const capacity = (value: number): string => value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'
export function describeAtpModel(item: AtpModelEntry): string {
  const reasoning = item.automaticRouting ? '动态路由' : item.reasoningEfforts.length > 0 ? '思考开关' : '上游默认思考'
  const modality = item.supportsImages ? '图像' : '文本'
  return [reasoning, modality, capacity(item.defaultContextWindow)].filter(Boolean).join('｜')
}

export function catalogModelOptions(settings: { enabledModelIds?: readonly string[] | null; contextWindowOverrides?: Readonly<Record<string, number>> } = {}): AtpModelOption[] {
  const selected = settings.enabledModelIds ?? DEFAULT_VISIBLE_MODEL_IDS
  return ATP_MODEL_CATALOG.map(item => ({
    ...item,
    hint: describeAtpModel(item),
    enabled: selected.includes(item.id),
    contextWindow: settings.contextWindowOverrides?.[item.id] ?? item.defaultContextWindow,
  }))
}

/* ------------------------------------------------------------------ */
/* Catalog snapshot: written and read by the pair below, never by hand. */
/* ------------------------------------------------------------------ */

export const ATP_CATALOG_SNAPSHOT_VERSION = 1

export interface AtpCatalogSnapshotModel {
  id: string
  name: string
  supportsImages: boolean
  contextWindow: number
  maxOutputTokens: number
}
export interface AtpCatalogSnapshot {
  version: number
  capturedAt: number
  /** Plan models a live listing acknowledged in this capture. */
  acknowledgedIds: string[]
  models: AtpCatalogSnapshotModel[]
}

export function snapshotFromCatalog(capturedAt: number, acknowledgedIds: readonly string[] = []): AtpCatalogSnapshot {
  return {
    version: ATP_CATALOG_SNAPSHOT_VERSION,
    capturedAt,
    acknowledgedIds: acknowledgedIds.filter(id => ATP_MODEL_CATALOG.some(item => item.id === id)),
    models: ATP_MODEL_CATALOG.map(item => ({
      id: item.id,
      name: item.name,
      supportsImages: item.supportsImages,
      contextWindow: item.defaultContextWindow,
      maxOutputTokens: item.maxOutputTokens,
    })),
  }
}

/** The writer half of the codec. */
export function serializeAtpCatalogSnapshot(snapshot: AtpCatalogSnapshot): string {
  return JSON.stringify({
    version: ATP_CATALOG_SNAPSHOT_VERSION,
    capturedAt: snapshot.capturedAt,
    acknowledgedIds: [...snapshot.acknowledgedIds],
    models: snapshot.models.map(item => ({
      id: item.id,
      name: item.name,
      supportsImages: item.supportsImages,
      contextWindow: item.contextWindow,
      maxOutputTokens: item.maxOutputTokens,
    })),
  })
}

/** The reader half: it accepts exactly what `serializeAtpCatalogSnapshot` emits. */
export function parseAtpCatalogSnapshot(text: unknown): AtpCatalogSnapshot | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  let raw: unknown
  try { raw = JSON.parse(text) as unknown } catch { return null }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.version !== ATP_CATALOG_SNAPSHOT_VERSION) return null
  if (typeof record.capturedAt !== 'number' || !Number.isFinite(record.capturedAt)) return null
  if (!Array.isArray(record.models) || !Array.isArray(record.acknowledgedIds)) return null
  const models: AtpCatalogSnapshotModel[] = []
  for (const entry of record.models) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null
    const item = entry as Record<string, unknown>
    if (typeof item.id !== 'string' || item.id.trim() === '') return null
    if (typeof item.name !== 'string') return null
    if (typeof item.supportsImages !== 'boolean') return null
    if (typeof item.contextWindow !== 'number' || !Number.isSafeInteger(item.contextWindow) || item.contextWindow <= 0) return null
    if (typeof item.maxOutputTokens !== 'number' || !Number.isSafeInteger(item.maxOutputTokens) || item.maxOutputTokens <= 0) return null
    models.push({ id: item.id, name: item.name, supportsImages: item.supportsImages, contextWindow: item.contextWindow, maxOutputTokens: item.maxOutputTokens })
  }
  const acknowledgedIds = record.acknowledgedIds.filter((id): id is string => typeof id === 'string')
  if (acknowledgedIds.length !== record.acknowledgedIds.length) return null
  return { version: ATP_CATALOG_SNAPSHOT_VERSION, capturedAt: record.capturedAt, acknowledgedIds, models }
}

/** A snapshot may describe a model the bundled table has since dropped; it never adds one. */
export function catalogFromSnapshot(snapshot: AtpCatalogSnapshot | null): AtpModelEntry[] | null {
  if (snapshot === null) return null
  const known = new Map(ATP_MODEL_CATALOG.map(item => [item.id, item]))
  const entries: AtpModelEntry[] = []
  for (const item of snapshot.models) {
    const entry = known.get(item.id)
    if (entry === undefined) continue
    entries.push({
      ...entry,
      supportsImages: item.supportsImages,
      defaultContextWindow: item.contextWindow,
      maxOutputTokens: item.maxOutputTokens,
      defaultMaxTokens: Math.min(entry.defaultMaxTokens, item.maxOutputTokens),
    })
  }
  return entries.length === 0 ? null : entries
}
