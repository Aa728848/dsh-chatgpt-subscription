/**
 * The plans publish no usable listing: this table is the source of truth, never filtered
 * by a live listing. Windows, output caps and image support are conservative local budgets,
 * overridable per model.
 */
import type { AtpModelOption, AtpReasoningEffort } from '../../../shared/alibaba-token-plan-contracts.ts'
import { ATP_REASONING_EFFORTS } from '../../../shared/alibaba-token-plan-contracts.ts'
import {
  CONSERVATIVE_UNKNOWN_MODEL_NOTE,
  buildAcknowledgedSnapshot,
  buildCatalogModelOptions,
  createPlanModelFactory,
  describePlanModel,
  mergeCatalogFromSnapshot,
  parseAcknowledgedSnapshot,
  resolvePlanModel,
  serializePlanCatalogSnapshot,
  type AcknowledgedPlanCatalogSnapshot,
  type CatalogOptionSettings,
  type PlanCatalogSnapshotModel,
  type PlanModelEntry,
} from '../_openai-chat/catalog.ts'

export interface AtpModelEntry extends PlanModelEntry<AtpReasoningEffort> {}

const model = createPlanModelFactory(ATP_REASONING_EFFORTS)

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
  model({ id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash（1214）', ...DEEPSEEK_BUDGET, supportsImages: true, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash（1017）', ...DEEPSEEK_BUDGET, supportsImages: true, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', ...DEEPSEEK_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro（0813）', ...DEEPSEEK_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash（0731）', ...DEEPSEEK_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'glm-5.3', name: 'GLM 5.3', ...GLM_BUDGET, description: LOCAL_BUDGET_NOTE }),
  model({ id: 'glm-5.2', name: 'GLM 5.2', ...GLM_BUDGET, description: LOCAL_BUDGET_NOTE }),
]

/** The first-run selection: every plan model. Explicitly [] still means all off. */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = ATP_MODEL_CATALOG.map((item) => item.id)

export function resolveAtpModel(id: string): AtpModelEntry {
  return resolvePlanModel(ATP_MODEL_CATALOG, id, (wanted) =>
    model({ id: wanted, name: wanted || '未声明模型', ...AUTO_BUDGET, description: CONSERVATIVE_UNKNOWN_MODEL_NOTE }))
}

export function describeAtpModel(item: AtpModelEntry): string {
  return describePlanModel(item)
}

export function catalogModelOptions(settings: CatalogOptionSettings = {}): AtpModelOption[] {
  return buildCatalogModelOptions(ATP_MODEL_CATALOG, describeAtpModel, settings, DEFAULT_VISIBLE_MODEL_IDS)
}

export const ATP_CATALOG_SNAPSHOT_VERSION = 1

export interface AtpCatalogSnapshotModel extends PlanCatalogSnapshotModel {}

export interface AtpCatalogSnapshot extends AcknowledgedPlanCatalogSnapshot {}

export function snapshotFromCatalog(capturedAt: number, acknowledgedIds: readonly string[] = []): AtpCatalogSnapshot {
  return buildAcknowledgedSnapshot(ATP_MODEL_CATALOG, ATP_CATALOG_SNAPSHOT_VERSION, capturedAt, acknowledgedIds)
}

export function serializeAtpCatalogSnapshot(snapshot: AtpCatalogSnapshot): string {
  return serializePlanCatalogSnapshot(snapshot, ATP_CATALOG_SNAPSHOT_VERSION, {
    acknowledgedIds: [...snapshot.acknowledgedIds],
  })
}

export function parseAtpCatalogSnapshot(text: unknown): AtpCatalogSnapshot | null {
  return parseAcknowledgedSnapshot(text, ATP_CATALOG_SNAPSHOT_VERSION)
}

export function catalogFromSnapshot(snapshot: AtpCatalogSnapshot | null): AtpModelEntry[] | null {
  return mergeCatalogFromSnapshot(ATP_MODEL_CATALOG, snapshot)
}
