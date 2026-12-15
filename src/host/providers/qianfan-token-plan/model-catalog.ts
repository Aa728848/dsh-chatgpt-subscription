/**
 * Neither plan publishes a usable listing, so this table is the source of truth and is
 * never filtered. Windows and output caps are conservative local budgets, overridable per model.
 */
import type { QianfanModelOption, QianfanReasoningEffort } from '../../../shared/qianfan-token-plan-contracts.ts'
import { QIANFAN_REASONING_EFFORTS } from '../../../shared/qianfan-token-plan-contracts.ts'
import {
  CONSERVATIVE_UNKNOWN_MODEL_NOTE,
  buildCatalogModelOptions,
  createPlanModelFactory,
  describePlanModel,
  mergeCatalogFromSnapshot,
  parsePlanCatalogSnapshotBase,
  resolvePlanModel,
  serializePlanCatalogSnapshot,
  toSnapshotModels,
  type CatalogOptionSettings,
  type PlanCatalogSnapshot,
  type PlanCatalogSnapshotModel,
  type PlanModelEntry,
} from '../_openai-chat/catalog.ts'

export interface QianfanModelEntry extends PlanModelEntry<QianfanReasoningEffort> {}

const model = createPlanModelFactory(QIANFAN_REASONING_EFFORTS)

const CODE_BUDGET = { defaultContextWindow: 256_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const DEEPSEEK_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 65_536, maxOutputTokens: 65_536 } as const
const GLM_BUDGET = { defaultContextWindow: 200_000, defaultMaxTokens: 65_536, maxOutputTokens: 65_536 } as const

export const QIANFAN_MODEL_CATALOG: readonly QianfanModelEntry[] = [
  model({ id: 'qianfan-code-latest', name: 'Qianfan Code Latest（套餐动态路由）', automaticRouting: true, ...CODE_BUDGET, description: '由千帆在本套餐内挑选编码模型；窗口与输出是本机保守预算，不是固定上游能力。' }),
  // The undated id and dated V4.1 Flash snapshots accept images; older V4 pro/flash are text-only.
  model({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', ...DEEPSEEK_BUDGET, supportsImages: true }),
  model({ id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', ...DEEPSEEK_BUDGET, supportsImages: true }),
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
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = QIANFAN_MODEL_CATALOG.map((item) => item.id)

export function resolveQianfanModel(id: string): QianfanModelEntry {
  return resolvePlanModel(QIANFAN_MODEL_CATALOG, id, (wanted) =>
    model({ id: wanted, name: wanted || '未声明模型', ...CODE_BUDGET, description: CONSERVATIVE_UNKNOWN_MODEL_NOTE }))
}

export function describeQianfanModel(item: QianfanModelEntry): string {
  return describePlanModel(item)
}

export function catalogModelOptions(settings: CatalogOptionSettings = {}): QianfanModelOption[] {
  return buildCatalogModelOptions(QIANFAN_MODEL_CATALOG, describeQianfanModel, settings, DEFAULT_VISIBLE_MODEL_IDS)
}

export const QIANFAN_CATALOG_SNAPSHOT_VERSION = 1

export interface QianfanCatalogSnapshotModel extends PlanCatalogSnapshotModel {}

export interface QianfanCatalogSnapshot extends PlanCatalogSnapshot {}

export function snapshotFromCatalog(capturedAt: number): QianfanCatalogSnapshot {
  return {
    version: QIANFAN_CATALOG_SNAPSHOT_VERSION,
    capturedAt,
    models: toSnapshotModels(QIANFAN_MODEL_CATALOG),
  }
}

export function serializeQianfanCatalogSnapshot(snapshot: QianfanCatalogSnapshot): string {
  return serializePlanCatalogSnapshot(snapshot, QIANFAN_CATALOG_SNAPSHOT_VERSION)
}

export function parseQianfanCatalogSnapshot(text: unknown): QianfanCatalogSnapshot | null {
  return parsePlanCatalogSnapshotBase(text, QIANFAN_CATALOG_SNAPSHOT_VERSION)?.snapshot ?? null
}

export function catalogFromSnapshot(snapshot: QianfanCatalogSnapshot | null): QianfanModelEntry[] | null {
  return mergeCatalogFromSnapshot(QIANFAN_MODEL_CATALOG, snapshot)
}
