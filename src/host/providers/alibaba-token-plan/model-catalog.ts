/**
 * Plan endpoints expose no usable live listing, so this bundled table is the catalog.
 * Availability, image support and graded ladders follow the official Token Plan personal/team
 * model lists and Codex catalog; output caps stay conservative local budgets where the plan
 * does not publish one per model and remain overridable per model.
 */
import type { AtpModelOption, AtpPlanAvailability, AtpReasoningEffort } from '../../../shared/alibaba-token-plan-contracts.ts'
import {
  CONSERVATIVE_UNKNOWN_MODEL_NOTE,
  buildAcknowledgedSnapshot,
  buildCatalogModelOptions,
  formatCapacityLabel,
  mergeCatalogFromSnapshot,
  parseAcknowledgedSnapshot,
  resolvePlanModel,
  serializePlanCatalogSnapshot,
  type AcknowledgedPlanCatalogSnapshot,
  type CatalogOptionSettings,
  type PlanCatalogSnapshotModel,
  type PlanModelEntry,
} from '../_openai-chat/catalog.ts'

export interface AtpModelEntry extends PlanModelEntry<AtpReasoningEffort> {
  availability: AtpPlanAvailability
  /** Retired preview ID: still resolves upstream, but is not selected for a fresh install. */
  deprecated: boolean
}

// Canonical distinct values accepted by Token Plan Chat Completions. Alias values that map to
// the same upstream depth are omitted from the picker; `none` is sent as enable_thinking=false.
const AUTO_EFFORTS: readonly AtpReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']
const QWEN4_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'low', 'high', 'xhigh']
const QWEN38_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'low', 'medium', 'xhigh']
const QWEN37_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh']
const QWEN36_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh']
const DEEPSEEK_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'low', 'high', 'max']
const DEEPSEEK_SNAPSHOT_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'high', 'max']
const GLM54_EFFORTS: readonly AtpReasoningEffort[] = ['low', 'high', 'max']
const GLM53_EFFORTS: readonly AtpReasoningEffort[] = ['low', 'high', 'max']
const GLM_HYBRID_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh']
const KIMI31_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'low', 'medium', 'high', 'max']
const KIMI_CODE_EFFORTS: readonly AtpReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']
const KIMI_HYBRID_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh']
const MINIMAX_EFFORTS: readonly AtpReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']

const AUTO_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const QWEN4_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 262_144, maxOutputTokens: 262_144 } as const
const QWEN38_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const
const QWEN36_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 65_536, maxOutputTokens: 65_536 } as const
const DEEPSEEK_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 393_216, maxOutputTokens: 393_216 } as const
const GLM54_BUDGET = { defaultContextWindow: 1_048_576, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const
const GLM_1M_BUDGET = { defaultContextWindow: 1_000_000, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const
const GLM_LEGACY_BUDGET = { defaultContextWindow: 202_752, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const
const KIMI_262K_BUDGET = { defaultContextWindow: 262_144, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const KIMI_PRO_BUDGET = { defaultContextWindow: 1_048_576, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const
const MINIMAX_BUDGET = { defaultContextWindow: 204_800, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const

type Input = Pick<AtpModelEntry, 'id' | 'name' | 'defaultContextWindow' | 'defaultMaxTokens' | 'maxOutputTokens'>
  & Partial<AtpModelEntry>
function model(input: Input): AtpModelEntry {
  const reasoningEfforts = input.reasoningEfforts ?? []
  return {
    availability: 'personal-and-team', automaticRouting: false, reasoningEfforts,
    thinkingDisableable: reasoningEfforts.includes('none'), supportsImages: false,
    description: null, deprecated: false, ...input,
  }
}

export const ATP_MODEL_CATALOG: readonly AtpModelEntry[] = [
  model({ id: 'auto', name: 'Auto（套餐动态路由）', automaticRouting: true, reasoningEfforts: AUTO_EFFORTS, ...AUTO_BUDGET, description: '由套餐在可用模型里挑选；可指定思考档位，不支持思考预算参数。' }),
  model({ id: 'qwen4-max', name: 'Qwen4 Max', reasoningEfforts: QWEN4_EFFORTS, ...QWEN4_BUDGET, supportsImages: true }),
  model({ id: 'qwen4-max-preview', name: 'Qwen4 Max Preview（旧 ID）', reasoningEfforts: QWEN4_EFFORTS, ...QWEN4_BUDGET, supportsImages: true, deprecated: true, description: '预览已下线；旧 ID 请求由上游转至 qwen4-max，并按 qwen4-max 计费。' }),
  model({ id: 'qwen3.8-max', name: 'Qwen3.8 Max', reasoningEfforts: QWEN38_EFFORTS, ...QWEN38_BUDGET, supportsImages: true }),
  model({ id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', reasoningEfforts: QWEN38_EFFORTS, ...QWEN38_BUDGET, supportsImages: true }),
  model({ id: 'qwen3.7-max', name: 'Qwen3.7 Max', reasoningEfforts: QWEN37_EFFORTS, ...QWEN36_BUDGET, supportsImages: false }),
  model({ id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', reasoningEfforts: QWEN37_EFFORTS, ...QWEN36_BUDGET, supportsImages: true }),
  model({ id: 'qwen3.6-flash', name: 'Qwen3.6 Flash', reasoningEfforts: QWEN36_EFFORTS, ...QWEN36_BUDGET, supportsImages: true }),
  model({ id: 'glm-5.4', name: 'GLM 5.4', reasoningEfforts: GLM54_EFFORTS, ...GLM54_BUDGET, supportsImages: true }),
  model({ id: 'glm-5.3', name: 'GLM 5.3', reasoningEfforts: GLM53_EFFORTS, ...GLM_1M_BUDGET }),
  model({ id: 'glm-5.2', name: 'GLM 5.2', reasoningEfforts: GLM_HYBRID_EFFORTS, ...GLM_1M_BUDGET }),
  model({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', reasoningEfforts: DEEPSEEK_EFFORTS, ...DEEPSEEK_BUDGET, supportsImages: true }),
  model({ id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash（1214）', reasoningEfforts: DEEPSEEK_SNAPSHOT_EFFORTS, ...DEEPSEEK_BUDGET, supportsImages: true }),
  model({ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash（1017）', reasoningEfforts: DEEPSEEK_SNAPSHOT_EFFORTS, ...DEEPSEEK_BUDGET, supportsImages: true }),
  model({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', reasoningEfforts: DEEPSEEK_SNAPSHOT_EFFORTS, ...DEEPSEEK_BUDGET }),
  model({ id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro（0813）', reasoningEfforts: DEEPSEEK_EFFORTS, ...DEEPSEEK_BUDGET }),
  model({ id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash（0731）', reasoningEfforts: DEEPSEEK_EFFORTS, ...DEEPSEEK_BUDGET }),
  model({ id: 'qwen3.6-plus', name: 'Qwen3.6 Plus', availability: 'team-only', reasoningEfforts: QWEN36_EFFORTS, ...QWEN36_BUDGET, supportsImages: true }),
  model({ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', availability: 'team-only', reasoningEfforts: KIMI31_EFFORTS, ...KIMI_PRO_BUDGET, supportsImages: true }),
  model({ id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code', availability: 'team-only', reasoningEfforts: KIMI_CODE_EFFORTS, ...KIMI_262K_BUDGET, supportsImages: true }),
  model({ id: 'kimi-k2.6', name: 'Kimi K2.6', availability: 'team-only', reasoningEfforts: KIMI_HYBRID_EFFORTS, ...KIMI_262K_BUDGET, supportsImages: true }),
  model({ id: 'kimi-k2.5', name: 'Kimi K2.5', availability: 'team-only', reasoningEfforts: KIMI_HYBRID_EFFORTS, ...KIMI_262K_BUDGET, supportsImages: true }),
  model({ id: 'glm-5.1', name: 'GLM 5.1', availability: 'team-only', reasoningEfforts: GLM_HYBRID_EFFORTS, ...GLM_LEGACY_BUDGET }),
  model({ id: 'glm-5', name: 'GLM 5', availability: 'team-only', reasoningEfforts: GLM_HYBRID_EFFORTS, ...GLM_LEGACY_BUDGET }),
  model({ id: 'MiniMax-M2.5', name: 'MiniMax M2.5', availability: 'team-only', reasoningEfforts: MINIMAX_EFFORTS, ...MINIMAX_BUDGET }),
]

/** Every current plan model; the retired preview remains selectable only when already saved. */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = ATP_MODEL_CATALOG.filter((item) => !item.deprecated).map((item) => item.id)

export function resolveAtpModel(id: string): AtpModelEntry {
  return resolvePlanModel(ATP_MODEL_CATALOG, id, (wanted) =>
    model({ id: wanted, name: wanted || '未声明模型', ...AUTO_BUDGET, description: CONSERVATIVE_UNKNOWN_MODEL_NOTE }))
}

export function describeAtpModel(item: AtpModelEntry): string {
  const levels = item.reasoningEfforts.filter((effort) => effort !== 'none')
  const reasoning = item.automaticRouting
    ? levels.length === 0 ? '动态路由' : '动态路由｜思考 ' + levels.join('/')
    : levels.length === 0 ? '上游默认思考'
      : levels.join('/') + (item.thinkingDisableable ? '（可关闭）' : '（思考常开）')
  const plan = item.availability === 'team-only' ? '团队版' : '个人版+团队版'
  const modality = item.supportsImages ? '文本+图像' : '文本'
  return [plan, reasoning, modality, formatCapacityLabel(item.defaultContextWindow), item.deprecated ? '旧 ID' : '']
    .filter(Boolean).join('｜')
}

export function catalogModelOptions(settings: CatalogOptionSettings = {}): AtpModelOption[] {
  return buildCatalogModelOptions(ATP_MODEL_CATALOG, describeAtpModel, settings, DEFAULT_VISIBLE_MODEL_IDS)
}

export const ATP_CATALOG_SNAPSHOT_VERSION = 2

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
