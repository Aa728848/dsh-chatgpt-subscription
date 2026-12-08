/**
 * The plans publish no usable listing (Coding's /models is Ark's general catalog and Agent's 404s),
 * so this table is the source of truth, never filtered. Windows and caps are conservative local
 * budgets, overridable per model.
 */
import type { ArkModelOption, ArkReasoningEffort } from '../../../shared/volcengine-ark-contracts.ts'
import { ARK_REASONING_EFFORTS } from '../../../shared/volcengine-ark-contracts.ts'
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

export interface ArkModelEntry extends PlanModelEntry<ArkReasoningEffort> {}

const model = createPlanModelFactory(ARK_REASONING_EFFORTS)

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
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = ARK_MODEL_CATALOG.map((item) => item.id)

export function resolveArkModel(id: string): ArkModelEntry {
  return resolvePlanModel(ARK_MODEL_CATALOG, id, (wanted) =>
    model({ id: wanted, name: wanted || '未声明模型', ...SEED_BUDGET, description: CONSERVATIVE_UNKNOWN_MODEL_NOTE }))
}

export function describeArkModel(item: ArkModelEntry): string {
  return describePlanModel(item)
}

export function catalogModelOptions(settings: CatalogOptionSettings = {}): ArkModelOption[] {
  return buildCatalogModelOptions(ARK_MODEL_CATALOG, describeArkModel, settings, DEFAULT_VISIBLE_MODEL_IDS)
}

export const ARK_CATALOG_SNAPSHOT_VERSION = 1

export interface ArkCatalogSnapshotModel extends PlanCatalogSnapshotModel {}

export interface ArkCatalogSnapshot extends AcknowledgedPlanCatalogSnapshot {}

export function snapshotFromCatalog(capturedAt: number, acknowledgedIds: readonly string[] = []): ArkCatalogSnapshot {
  return buildAcknowledgedSnapshot(ARK_MODEL_CATALOG, ARK_CATALOG_SNAPSHOT_VERSION, capturedAt, acknowledgedIds)
}

export function serializeArkCatalogSnapshot(snapshot: ArkCatalogSnapshot): string {
  return serializePlanCatalogSnapshot(snapshot, ARK_CATALOG_SNAPSHOT_VERSION, {
    acknowledgedIds: [...snapshot.acknowledgedIds],
  })
}

export function parseArkCatalogSnapshot(text: unknown): ArkCatalogSnapshot | null {
  return parseAcknowledgedSnapshot(text, ARK_CATALOG_SNAPSHOT_VERSION)
}

export function catalogFromSnapshot(snapshot: ArkCatalogSnapshot | null): ArkModelEntry[] | null {
  return mergeCatalogFromSnapshot(ARK_MODEL_CATALOG, snapshot)
}
