/**
 * The Qianfan Token Plan model table.
 *
 * Neither plan publishes a usable listing (magpie's `baidu-qianfan` preset sets
 * NoList), so the table below is the source of truth and it is never filtered
 * against a live listing.
 *
 * Model ids: transcribed from magpie internal/provider/presets.go, `baidu-qianfan`
 * (`Models:`). Context windows and output caps are NOT published by the plans; the
 * values are conservative local budgets, overridable per model in the settings card.
 */
import type { QianfanModelOption, QianfanReasoningEffort } from '../../../shared/qianfan-token-plan-contracts.ts'
import { QIANFAN_REASONING_EFFORTS } from '../../../shared/qianfan-token-plan-contracts.ts'

export interface QianfanModelEntry {
  id: string
  name: string
  automaticRouting: boolean
  defaultContextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly QianfanReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
}

type Input = Pick<QianfanModelEntry, 'id' | 'name' | 'defaultContextWindow' | 'defaultMaxTokens' | 'maxOutputTokens'> & Partial<QianfanModelEntry>
function model(input: Input): QianfanModelEntry {
  return {
    automaticRouting: false,
    reasoningEfforts: QIANFAN_REASONING_EFFORTS,
    thinkingDisableable: true,
    supportsImages: false,
    description: null,
    ...input,
  }
}

const CODE_BUDGET = { defaultContextWindow: 256_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const DEEPSEEK_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 65_536, maxOutputTokens: 65_536 } as const
const GLM_BUDGET = { defaultContextWindow: 200_000, defaultMaxTokens: 65_536, maxOutputTokens: 65_536 } as const

export const QIANFAN_MODEL_CATALOG: readonly QianfanModelEntry[] = [
  model({ id: 'qianfan-code-latest', name: 'Qianfan Code Latest（套餐动态路由）', automaticRouting: true, ...CODE_BUDGET, description: '由千帆在本套餐内挑选编码模型；窗口与输出是本机保守预算，不是固定上游能力。' }),
  // The plan lists the 1017 snapshot beside the undated id, and both accept images;
  // the older V4 (pro / flash) entries upstream are text-only.
  model({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', ...DEEPSEEK_BUDGET, supportsImages: true }),
  model({ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', ...DEEPSEEK_BUDGET, supportsImages: true }),
  model({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', ...DEEPSEEK_BUDGET }),
  model({ id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro 0813', ...DEEPSEEK_BUDGET }),
  model({ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', ...DEEPSEEK_BUDGET }),
  model({ id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash 0731', ...DEEPSEEK_BUDGET }),
  model({ id: 'deepseek-v3.2', name: 'DeepSeek V3.2', defaultContextWindow: 128_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 }),
  model({ id: 'glm-5.3', name: 'GLM 5.3', ...GLM_BUDGET }),
  model({ id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', ...GLM_BUDGET }),
  model({ id: 'glm-5.2', name: 'GLM 5.2', ...GLM_BUDGET }),
  model({ id: 'glm-5.1', name: 'GLM 5.1', ...GLM_BUDGET }),
  model({ id: 'glm-5', name: 'GLM 5', ...GLM_BUDGET }),
]

/** The first-run selection: every plan model. Explicitly [] still means all off. */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = QIANFAN_MODEL_CATALOG.map(item => item.id)

export function resolveQianfanModel(id: string): QianfanModelEntry {
  const wanted = id.trim()
  return QIANFAN_MODEL_CATALOG.find(item => item.id === wanted)
    ?? model({ id: wanted, name: wanted || '未声明模型', ...CODE_BUDGET, description: '不在随包套餐表中：能力按最保守的纯文本预算处理。' })
}

const capacity = (value: number): string => value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'
export function describeQianfanModel(item: QianfanModelEntry): string {
  const reasoning = item.automaticRouting ? '动态路由' : item.reasoningEfforts.length > 0 ? '思考开关' : '上游默认思考'
  const modality = item.supportsImages ? '图像' : '文本'
  return [reasoning, modality, capacity(item.defaultContextWindow)].filter(Boolean).join('｜')
}

export function catalogModelOptions(settings: { enabledModelIds?: readonly string[] | null; contextWindowOverrides?: Readonly<Record<string, number>> } = {}): QianfanModelOption[] {
  const selected = settings.enabledModelIds ?? DEFAULT_VISIBLE_MODEL_IDS
  return QIANFAN_MODEL_CATALOG.map(item => ({
    ...item,
    hint: describeQianfanModel(item),
    enabled: selected.includes(item.id),
    contextWindow: settings.contextWindowOverrides?.[item.id] ?? item.defaultContextWindow,
  }))
}

/* ------------------------------------------------------------------ */
/* Catalog snapshot: written and read by the pair below, never by hand. */
/* ------------------------------------------------------------------ */

export const QIANFAN_CATALOG_SNAPSHOT_VERSION = 1

export interface QianfanCatalogSnapshotModel {
  id: string
  name: string
  supportsImages: boolean
  contextWindow: number
  maxOutputTokens: number
}
export interface QianfanCatalogSnapshot {
  version: number
  capturedAt: number
  models: QianfanCatalogSnapshotModel[]
}

export function snapshotFromCatalog(capturedAt: number): QianfanCatalogSnapshot {
  return {
    version: QIANFAN_CATALOG_SNAPSHOT_VERSION,
    capturedAt,
    models: QIANFAN_MODEL_CATALOG.map(item => ({
      id: item.id,
      name: item.name,
      supportsImages: item.supportsImages,
      contextWindow: item.defaultContextWindow,
      maxOutputTokens: item.maxOutputTokens,
    })),
  }
}

/** The writer half of the codec. */
export function serializeQianfanCatalogSnapshot(snapshot: QianfanCatalogSnapshot): string {
  return JSON.stringify({
    version: QIANFAN_CATALOG_SNAPSHOT_VERSION,
    capturedAt: snapshot.capturedAt,
    models: snapshot.models.map(item => ({
      id: item.id,
      name: item.name,
      supportsImages: item.supportsImages,
      contextWindow: item.contextWindow,
      maxOutputTokens: item.maxOutputTokens,
    })),
  })
}

/** The reader half: it accepts exactly what `serializeQianfanCatalogSnapshot` emits. */
export function parseQianfanCatalogSnapshot(text: unknown): QianfanCatalogSnapshot | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  let raw: unknown
  try { raw = JSON.parse(text) as unknown } catch { return null }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.version !== QIANFAN_CATALOG_SNAPSHOT_VERSION) return null
  if (typeof record.capturedAt !== 'number' || !Number.isFinite(record.capturedAt)) return null
  if (!Array.isArray(record.models)) return null
  const models: QianfanCatalogSnapshotModel[] = []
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
  return { version: QIANFAN_CATALOG_SNAPSHOT_VERSION, capturedAt: record.capturedAt, models }
}

/** A snapshot may describe a model the bundled table has since dropped; it never adds one. */
export function catalogFromSnapshot(snapshot: QianfanCatalogSnapshot | null): QianfanModelEntry[] | null {
  if (snapshot === null) return null
  const known = new Map(QIANFAN_MODEL_CATALOG.map(item => [item.id, item]))
  const entries: QianfanModelEntry[] = []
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
