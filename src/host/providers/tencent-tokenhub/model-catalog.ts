/**
 * 套餐没有可用 listing，以腾讯文档 model 清单为准且不被实时清单过滤；
 * 未公布项按保守本地预算处理，可在设置页按模型覆盖。
 */
import type { TokenHubDeployment, TokenHubModelOption, TokenHubReasoningEffort } from '../../../shared/tencent-tokenhub-contracts.ts'
import { TOKENHUB_REASONING_EFFORTS } from '../../../shared/tencent-tokenhub-contracts.ts'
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
  type PlanModelInput,
} from '../_openai-chat/catalog.ts'

export interface TokenHubModelEntry extends PlanModelEntry<TokenHubReasoningEffort> {
  /** Which deployments' plan pages list this model. */
  deployments: readonly TokenHubDeployment[]
}

const BOTH: readonly TokenHubDeployment[] = ['cn', 'intl']
const CN_ONLY: readonly TokenHubDeployment[] = ['cn']
const baseModel = createPlanModelFactory(TOKENHUB_REASONING_EFFORTS)

function model(input: PlanModelInput<TokenHubModelEntry>): TokenHubModelEntry {
  return { ...baseModel(input), deployments: input.deployments ?? BOTH }
}

const ROUTER = { defaultContextWindow: 256_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const HY = { defaultContextWindow: 256_000, defaultMaxTokens: 16_384, maxOutputTokens: 16_384 } as const
const GLM = { defaultContextWindow: 1_000_000, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const
const KIMI = { defaultContextWindow: 256_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const DEEPSEEK = { defaultContextWindow: 1_000_000, defaultMaxTokens: 131_072, maxOutputTokens: 131_072 } as const
const MINIMAX = { defaultContextWindow: 200_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const
const MINIMAX_M4 = { defaultContextWindow: 1_000_000, defaultMaxTokens: 131_072, maxOutputTokens: 524_288 } as const
const MIMO = { defaultContextWindow: 256_000, defaultMaxTokens: 32_768, maxOutputTokens: 32_768 } as const

export const TOKENHUB_MODEL_CATALOG: readonly TokenHubModelEntry[] = [
  model({ id: 'tc-code-latest', name: 'TC Code Latest（套餐动态路由）', automaticRouting: true, ...ROUTER, deployments: CN_ONLY, description: '由中国站套餐挑选编码模型；窗口与输出是本机保守预算。' }),
  model({ id: 'auto', name: 'Auto（自动路由）', automaticRouting: true, ...ROUTER, description: '由 TokenHub 按请求挑选模型；能力按最保守预算处理。' }),
  model({ id: 'hy4', name: '混元 4', ...HY }),
  model({ id: 'hy4-flash', name: '混元 4 Flash', ...HY }),
  model({ id: 'hy3', name: '混元 3', ...HY, deployments: CN_ONLY, description: '仅中国站套餐列出。' }),
  model({ id: 'glm-5.4', name: 'GLM 5.4', ...GLM, deployments: CN_ONLY, description: '仅中国站套餐列出。' }),
  model({ id: 'glm-5.3', name: 'GLM 5.3', ...GLM }),
  model({ id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', ...GLM }),
  model({ id: 'glm-5.3-flashx', name: 'GLM 5.3 FlashX', ...GLM }),
  model({ id: 'glm-5.2', name: 'GLM 5.2', ...GLM }),
  model({ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', ...KIMI }),
  model({ id: 'kimi-k3.1-pro-highspeed', name: 'Kimi K3.1 Pro 高速版', ...KIMI }),
  model({ id: 'kimi-k3', name: 'Kimi K3', ...KIMI }),
  model({ id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code', ...KIMI }),
  model({ id: 'kimi-k2.7-code-highspeed', name: 'Kimi K2.7 Code 高速版', ...KIMI }),
  model({ id: 'kimi-k2.6', name: 'Kimi K2.6', ...KIMI, deployments: CN_ONLY, description: '仅中国站套餐列出。' }),
  model({ id: 'deepseek/deepseek-flash', name: 'DeepSeek V4.1 Flash（原厂直供）', ...DEEPSEEK, description: '原厂直供滚动版本；官方主目录已标记为 1214，使用套餐时仍按纯文本预算处理。' }),
  model({ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash (1017)', ...DEEPSEEK, description: '带日期快照，与不带日期的 id 是同一模型的两代版本。' }),
  model({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', ...DEEPSEEK }),
  model({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', ...DEEPSEEK }),
  model({ id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro (0813)', ...DEEPSEEK }),
  model({ id: 'deepseek-v4-pro-202606', name: 'DeepSeek V4 Pro (202606)', ...DEEPSEEK }),
  model({ id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash', ...MINIMAX }),
  model({ id: 'minimax-m3', name: 'MiniMax M3', ...MINIMAX }),
  model({ id: 'minimax-m4', name: 'MiniMax M4', ...MINIMAX_M4, supportsImages: true, description: '官方文档：1M 上下文、最大 512K 输出，支持文本、图片和视频输入。' }),
  model({ id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro', ...MIMO }),
  model({ id: 'mimo-v2.6-flash', name: 'MiMo V2.6 Flash', ...MIMO }),
]

/** 首发默认：所选部署上列出的全部模型。显式 [] 仍然表示全部关闭。 */
export function defaultVisibleModelIds(deployment: TokenHubDeployment): string[] {
  return TOKENHUB_MODEL_CATALOG.filter((item) => item.deployments.includes(deployment)).map((item) => item.id)
}

export function resolveTokenHubModel(id: string): TokenHubModelEntry {
  return resolvePlanModel(TOKENHUB_MODEL_CATALOG, id, (wanted) =>
    model({ id: wanted, name: wanted || '未声明模型', ...ROUTER, description: CONSERVATIVE_UNKNOWN_MODEL_NOTE }))
}

export function describeTokenHubModel(item: TokenHubModelEntry): string {
  return describePlanModel(item)
}

export function catalogModelOptions(
  settings: CatalogOptionSettings & { deployment?: TokenHubDeployment } = {},
): TokenHubModelOption[] {
  const deployment = settings.deployment ?? 'cn'
  const visible = TOKENHUB_MODEL_CATALOG.filter((item) => item.deployments.includes(deployment))
  return buildCatalogModelOptions(visible, describeTokenHubModel, settings)
}

export const TOKENHUB_CATALOG_SNAPSHOT_VERSION = 1

export interface TokenHubCatalogSnapshotModel extends PlanCatalogSnapshotModel {}

export interface TokenHubCatalogSnapshot extends PlanCatalogSnapshot {
  deployment: TokenHubDeployment
}

export function snapshotFromCatalog(capturedAt: number, deployment: TokenHubDeployment = 'cn'): TokenHubCatalogSnapshot {
  return {
    version: TOKENHUB_CATALOG_SNAPSHOT_VERSION,
    capturedAt,
    deployment,
    models: toSnapshotModels(TOKENHUB_MODEL_CATALOG.filter((item) => item.deployments.includes(deployment))),
  }
}

export function serializeTokenHubCatalogSnapshot(snapshot: TokenHubCatalogSnapshot): string {
  return serializePlanCatalogSnapshot(snapshot, TOKENHUB_CATALOG_SNAPSHOT_VERSION, {
    deployment: snapshot.deployment,
  })
}

export function parseTokenHubCatalogSnapshot(text: unknown): TokenHubCatalogSnapshot | null {
  const parsed = parsePlanCatalogSnapshotBase(text, TOKENHUB_CATALOG_SNAPSHOT_VERSION)
  if (parsed === null) return null
  const deployment = parsed.record.deployment
  if (deployment !== 'cn' && deployment !== 'intl') return null
  return {
    version: TOKENHUB_CATALOG_SNAPSHOT_VERSION,
    capturedAt: parsed.snapshot.capturedAt,
    deployment,
    models: parsed.snapshot.models,
  }
}

export function catalogFromSnapshot(snapshot: TokenHubCatalogSnapshot | null): TokenHubModelEntry[] | null {
  return mergeCatalogFromSnapshot(TOKENHUB_MODEL_CATALOG, snapshot)
}
