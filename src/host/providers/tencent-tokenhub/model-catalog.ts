/**
 * TokenHub 套餐的模型表。
 *
 * 套餐本身没有可用 listing：`/plan/v3/models` 未在上游文档中公布，故此处以腾讯
 * 文档 model 清单为准（magpie internal/provider/presets.go 的 `tencent-cloud` 预设转录：
 * 中国站 product/1823/130060、全球企业版 product/1823/130659）。目录不会被实时清单过滤。
 *
 * 上下文窗口与输出上限**不是**腾讯公布的数字，而是本机保守预算，且可在设置页按模型覆盖。
 * 图片输入能力同样未公布：上游没有声明哪个套餐模型接受图片，因此一律按纯文本处理，
 * 宁可在文档里标 unverified，也不猜一个能力出来。
 */
import type { TokenHubDeployment, TokenHubModelOption, TokenHubReasoningEffort } from '../../../shared/tencent-tokenhub-contracts.ts'
import { TOKENHUB_REASONING_EFFORTS } from '../../../shared/tencent-tokenhub-contracts.ts'

export interface TokenHubModelEntry {
  id: string
  name: string
  automaticRouting: boolean
  defaultContextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly TokenHubReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
  /** Which deployments' plan pages list this model. */
  deployments: readonly TokenHubDeployment[]
}

type Input = Pick<TokenHubModelEntry, 'id' | 'name' | 'defaultContextWindow' | 'defaultMaxTokens' | 'maxOutputTokens'> & Partial<TokenHubModelEntry>
const BOTH: readonly TokenHubDeployment[] = ['cn', 'intl']
const CN_ONLY: readonly TokenHubDeployment[] = ['cn']
function model(input: Input): TokenHubModelEntry {
  return {
    automaticRouting: false,
    reasoningEfforts: TOKENHUB_REASONING_EFFORTS,
    thinkingDisableable: true,
    supportsImages: false,
    description: null,
    deployments: BOTH,
    ...input,
  }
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
  return TOKENHUB_MODEL_CATALOG.filter(item => item.deployments.includes(deployment)).map(item => item.id)
}

export function resolveTokenHubModel(id: string): TokenHubModelEntry {
  const wanted = id.trim()
  return TOKENHUB_MODEL_CATALOG.find(item => item.id === wanted)
    ?? model({ id: wanted, name: wanted || '未声明模型', ...ROUTER, description: '不在随包套餐表中：能力按最保守的纯文本预算处理。' })
}

const capacity = (value: number): string => value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'
export function describeTokenHubModel(item: TokenHubModelEntry): string {
  const reasoning = item.automaticRouting ? '动态路由' : item.reasoningEfforts.length > 0 ? '思考开关' : '上游默认思考'
  const modality = item.supportsImages ? '图像' : '文本'
  return [reasoning, modality, capacity(item.defaultContextWindow)].filter(Boolean).join('｜')
}

export function catalogModelOptions(
  settings: { enabledModelIds?: readonly string[] | null; contextWindowOverrides?: Readonly<Record<string, number>>; deployment?: TokenHubDeployment } = {},
): TokenHubModelOption[] {
  const deployment = settings.deployment ?? 'cn'
  const selected = settings.enabledModelIds ?? defaultVisibleModelIds(deployment)
  return TOKENHUB_MODEL_CATALOG
    .filter(item => item.deployments.includes(deployment))
    .map(item => ({
      ...item,
      hint: describeTokenHubModel(item),
      enabled: selected.includes(item.id),
      contextWindow: settings.contextWindowOverrides?.[item.id] ?? item.defaultContextWindow,
    }))
}

/* ------------------------------------------------------------------ */
/* 目录快照：只由下面这一对函数写读，绝不手写。 */
/* ------------------------------------------------------------------ */

export const TOKENHUB_CATALOG_SNAPSHOT_VERSION = 1

export interface TokenHubCatalogSnapshotModel {
  id: string
  name: string
  supportsImages: boolean
  contextWindow: number
  maxOutputTokens: number
}
export interface TokenHubCatalogSnapshot {
  version: number
  capturedAt: number
  deployment: TokenHubDeployment
  models: TokenHubCatalogSnapshotModel[]
}

export function snapshotFromCatalog(capturedAt: number, deployment: TokenHubDeployment = 'cn'): TokenHubCatalogSnapshot {
  return {
    version: TOKENHUB_CATALOG_SNAPSHOT_VERSION,
    capturedAt,
    deployment,
    models: TOKENHUB_MODEL_CATALOG.filter(item => item.deployments.includes(deployment)).map(item => ({
      id: item.id,
      name: item.name,
      supportsImages: item.supportsImages,
      contextWindow: item.defaultContextWindow,
      maxOutputTokens: item.maxOutputTokens,
    })),
  }
}

/** 写入半边。 */
export function serializeTokenHubCatalogSnapshot(snapshot: TokenHubCatalogSnapshot): string {
  return JSON.stringify({
    version: TOKENHUB_CATALOG_SNAPSHOT_VERSION,
    capturedAt: snapshot.capturedAt,
    deployment: snapshot.deployment,
    models: snapshot.models.map(item => ({
      id: item.id,
      name: item.name,
      supportsImages: item.supportsImages,
      contextWindow: item.contextWindow,
      maxOutputTokens: item.maxOutputTokens,
    })),
  })
}

/** 读取半边：只接受 `serializeTokenHubCatalogSnapshot` 写出的形状。 */
export function parseTokenHubCatalogSnapshot(text: unknown): TokenHubCatalogSnapshot | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  let raw: unknown
  try { raw = JSON.parse(text) as unknown } catch { return null }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.version !== TOKENHUB_CATALOG_SNAPSHOT_VERSION) return null
  if (typeof record.capturedAt !== 'number' || !Number.isFinite(record.capturedAt)) return null
  if (record.deployment !== 'cn' && record.deployment !== 'intl') return null
  if (!Array.isArray(record.models)) return null
  const models: TokenHubCatalogSnapshotModel[] = []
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
  return { version: TOKENHUB_CATALOG_SNAPSHOT_VERSION, capturedAt: record.capturedAt, deployment: record.deployment, models }
}

/** 快照可以描述一个随包表已经删掉的模型，但永远不能凭空添加一个。 */
export function catalogFromSnapshot(snapshot: TokenHubCatalogSnapshot | null): TokenHubModelEntry[] | null {
  if (snapshot === null) return null
  const known = new Map(TOKENHUB_MODEL_CATALOG.map(item => [item.id, item]))
  const entries: TokenHubModelEntry[] = []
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
