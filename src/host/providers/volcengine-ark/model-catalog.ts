/**
 * The Ark plans' model table.
 *
 * The plans publish no usable listing: Coding's /models answers Ark's general
 * catalog (not the plan's models) and Agent's answers 404 (magpie
 * internal/provider/presets.go, `volcengine` preset). So the table below is the
 * source of truth and it is never filtered against a live listing.
 *
 * Model ids and image support: volcengine docs/82379/1925114 (Coding Plan) and
 * /2366394 (Agent Plan), transcribed from magpie's arkPlanModels / arkPlanImages.
 * Context windows and output caps are NOT published by the plans; the values are
 * conservative local budgets (and overridable per model in the settings card).
 */
import type { ArkModelOption, ArkReasoningEffort } from '../../../shared/volcengine-ark-contracts.ts'
import { ARK_REASONING_EFFORTS } from '../../../shared/volcengine-ark-contracts.ts'

export interface ArkModelEntry {
  id: string
  name: string
  automaticRouting: boolean
  defaultContextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly ArkReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
}

type Input = Pick<ArkModelEntry, 'id' | 'name' | 'defaultContextWindow' | 'defaultMaxTokens' | 'maxOutputTokens'> & Partial<ArkModelEntry>
function model(input: Input): ArkModelEntry {
  return {
    automaticRouting: false,
    reasoningEfforts: ARK_REASONING_EFFORTS,
    thinkingDisableable: true,
    supportsImages: false,
    description: null,
    ...input,
  }
}

const SEED_BUDGET = { defaultContextWindow: 256_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const M1_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 393_216, maxOutputTokens: 393_216 } as const
const GLM_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const

export const ARK_MODEL_CATALOG: readonly ArkModelEntry[] = [
  model({ id: 'ark-code-latest', name: 'Ark Code Latest（套餐动态路由）', automaticRouting: true, ...SEED_BUDGET, description: '由方舟在本套餐内挑选编码模型；窗口与输出是本机保守预算，不是固定上游能力。' }),
  model({ id: 'doubao-seed-evolving', name: 'Doubao Seed Evolving', ...SEED_BUDGET, supportsImages: true }),
  model({ id: 'doubao-seed-2.1-pro', name: 'Doubao Seed 2.1 Pro', ...SEED_BUDGET, supportsImages: true }),
  model({ id: 'doubao-seed-2.1-lite', name: 'Doubao Seed 2.1 Lite', ...SEED_BUDGET, supportsImages: true }),
  model({ id: 'doubao-seed-2.0-mini', name: 'Doubao Seed 2.0 Mini', ...SEED_BUDGET, supportsImages: true }),
  model({ id: 'minimax-m3', name: 'MiniMax M3', defaultContextWindow: 200_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768, supportsImages: true, description: '上游标注即将下线，仍在服务的账号可继续使用。' }),
  model({ id: 'glm-5.3', name: 'GLM 5.3', ...GLM_BUDGET, description: '套餐文档未说明是否支持图片输入，按纯文本处理。' }),
  model({ id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', defaultContextWindow: 198_000, defaultMaxTokens: 131_072, maxOutputTokens: 131_072, supportsImages: true }),
  model({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', ...M1_BUDGET, supportsImages: true }),
  model({ id: 'deepseek-v4.1-flash-economy', name: 'DeepSeek V4.1 Flash Economy', ...M1_BUDGET, supportsImages: true }),
  model({ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', ...M1_BUDGET }),
  model({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', ...M1_BUDGET }),
  model({ id: 'kimi-k2.8-preview', name: 'Kimi K2.8 Preview', ...SEED_BUDGET, supportsImages: true }),
  model({ id: 'kimi-k3', name: 'Kimi K3', ...SEED_BUDGET, supportsImages: true }),
  model({ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', ...SEED_BUDGET, supportsImages: true }),
]

/** The first-run selection: every plan model. Explicitly [] still means all off. */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = ARK_MODEL_CATALOG.map(item => item.id)

export function resolveArkModel(id: string): ArkModelEntry {
  const wanted = id.trim()
  return ARK_MODEL_CATALOG.find(item => item.id === wanted)
    ?? model({ id: wanted, name: wanted || '未声明模型', ...SEED_BUDGET, description: '不在随包套餐表中：能力按最保守的纯文本预算处理。' })
}

const capacity = (value: number): string => value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'
export function describeArkModel(item: ArkModelEntry): string {
  const reasoning = item.automaticRouting ? '动态路由' : item.reasoningEfforts.length > 0 ? '思考开关' : '上游默认思考'
  const modality = item.supportsImages ? '图像' : '文本'
  return [reasoning, modality, capacity(item.defaultContextWindow)].filter(Boolean).join('｜')
}

export function catalogModelOptions(settings: { enabledModelIds?: readonly string[] | null; contextWindowOverrides?: Readonly<Record<string, number>> } = {}): ArkModelOption[] {
  const selected = settings.enabledModelIds ?? DEFAULT_VISIBLE_MODEL_IDS
  return ARK_MODEL_CATALOG.map(item => ({
    ...item,
    hint: describeArkModel(item),
    enabled: selected.includes(item.id),
    contextWindow: settings.contextWindowOverrides?.[item.id] ?? item.defaultContextWindow,
  }))
}

/* ------------------------------------------------------------------ */
/* Catalog snapshot: written and read by the pair below, never by hand. */
/* ------------------------------------------------------------------ */

export const ARK_CATALOG_SNAPSHOT_VERSION = 1

export interface ArkCatalogSnapshotModel {
  id: string
  name: string
  supportsImages: boolean
  contextWindow: number
  maxOutputTokens: number
}
export interface ArkCatalogSnapshot {
  version: number
  capturedAt: number
  /** Plan models the upstream /models acknowledged in this capture (Coding only). */
  acknowledgedIds: string[]
  models: ArkCatalogSnapshotModel[]
}

export function snapshotFromCatalog(capturedAt: number, acknowledgedIds: readonly string[] = []): ArkCatalogSnapshot {
  return {
    version: ARK_CATALOG_SNAPSHOT_VERSION,
    capturedAt,
    acknowledgedIds: acknowledgedIds.filter(id => ARK_MODEL_CATALOG.some(item => item.id === id)),
    models: ARK_MODEL_CATALOG.map(item => ({
      id: item.id,
      name: item.name,
      supportsImages: item.supportsImages,
      contextWindow: item.defaultContextWindow,
      maxOutputTokens: item.maxOutputTokens,
    })),
  }
}

/** The writer half of the codec. */
export function serializeArkCatalogSnapshot(snapshot: ArkCatalogSnapshot): string {
  return JSON.stringify({
    version: ARK_CATALOG_SNAPSHOT_VERSION,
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

/** The reader half: it accepts exactly what `serializeArkCatalogSnapshot` emits. */
export function parseArkCatalogSnapshot(text: unknown): ArkCatalogSnapshot | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  let raw: unknown
  try { raw = JSON.parse(text) as unknown } catch { return null }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.version !== ARK_CATALOG_SNAPSHOT_VERSION) return null
  if (typeof record.capturedAt !== 'number' || !Number.isFinite(record.capturedAt)) return null
  if (!Array.isArray(record.models) || !Array.isArray(record.acknowledgedIds)) return null
  const models: ArkCatalogSnapshotModel[] = []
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
  return { version: ARK_CATALOG_SNAPSHOT_VERSION, capturedAt: record.capturedAt, acknowledgedIds, models }
}

/** A snapshot may describe a model the bundled table has since dropped; it never adds one. */
export function catalogFromSnapshot(snapshot: ArkCatalogSnapshot | null): ArkModelEntry[] | null {
  if (snapshot === null) return null
  const known = new Map(ARK_MODEL_CATALOG.map(item => [item.id, item]))
  const entries: ArkModelEntry[] = []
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
