import type { XiaomiMimoModelOption, XiaomiMimoReasoningEffort } from '../../../shared/xiaomi-mimo-contracts.ts'

/**
 * What one MiMo model can do. The bundled table below is a placeholder for a
 * live `/models` listing, never a filter over it (see the plan document):
 * a model a user ticked against the live catalog must survive a cold start.
 */
export interface XiaomiMimoModelEntry {
  id: string
  name: string
  automaticRouting: boolean
  defaultContextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly XiaomiMimoReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  supportsVideo: boolean
  supportsVisualBudget: boolean
  supportsExplicitCache: boolean
  supportsCoTSummary: boolean
  description: string | null
}

type Input = Pick<XiaomiMimoModelEntry, 'id' | 'name' | 'defaultContextWindow' | 'defaultMaxTokens' | 'maxOutputTokens'> & Partial<XiaomiMimoModelEntry>

function model(input: Input): XiaomiMimoModelEntry {
  return {
    automaticRouting: false,
    reasoningEfforts: [],
    thinkingDisableable: false,
    supportsImages: false,
    supportsVideo: false,
    supportsVisualBudget: false,
    supportsExplicitCache: false,
    supportsCoTSummary: false,
    description: null,
    ...input,
  }
}

/**
 * Source: models.dev's provider entries `xiaomi-token-plan-cn`, `-sgp` and
 * `-ams` (read 2026-11-29), which list the same two models for every region.
 * Both declare a 1,048,576-token window, a 131,072-token output ceiling,
 * reasoning and image input. No published effort ladder exists for them, so
 * none is declared here: an empty list means "do not send an effort field"
 * rather than "guess at one".
 */
const MIMO_V26 = {
  defaultContextWindow: 1_048_576,
  defaultMaxTokens: 131_072,
  maxOutputTokens: 131_072,
  supportsImages: true,
} as const

export const XIAOMI_MIMO_MODEL_CATALOG: readonly XiaomiMimoModelEntry[] = [
  model({ id: 'mimo-v2.6-pro', name: 'MiMo-V2.6-Pro', ...MIMO_V26, description: '旗舰推理模型，图片输入。' }),
  model({ id: 'mimo-v2.6-flash', name: 'MiMo-V2.6-Flash', ...MIMO_V26, description: '快速档，图片输入。' }),
]

export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = XIAOMI_MIMO_MODEL_CATALOG.map(item => item.id)

export function resolveXiaomiMimoModel(id: string): XiaomiMimoModelEntry {
  const wanted = id.trim()
  return XIAOMI_MIMO_MODEL_CATALOG.find(item => item.id === wanted)
    ?? model({ id: wanted, name: wanted || '未声明模型', defaultContextWindow: 1_048_576, defaultMaxTokens: 131_072, maxOutputTokens: 131_072, supportsImages: true })
}

const capacity = (value: number): string => value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'

export function describeXiaomiMimoModel(item: XiaomiMimoModelEntry): string {
  const reasoning = item.reasoningEfforts.length > 0 ? '可调思考档位' : '上游默认思考'
  const modality = item.supportsVideo ? '图文视频' : item.supportsImages ? '图像' : '文本'
  return [reasoning, modality, capacity(item.defaultContextWindow)].filter(Boolean).join('｜')
}

export function catalogModelOptions(
  settings: { enabledModelIds?: readonly string[] | null; contextWindowOverrides?: Readonly<Record<string, number>> } = {},
): XiaomiMimoModelOption[] {
  const selected = settings.enabledModelIds ?? DEFAULT_VISIBLE_MODEL_IDS
  return XIAOMI_MIMO_MODEL_CATALOG.map(item => ({
    id: item.id,
    name: item.name,
    hint: describeXiaomiMimoModel(item),
    enabled: selected.includes(item.id),
    defaultContextWindow: item.defaultContextWindow,
    contextWindow: settings.contextWindowOverrides?.[item.id] ?? item.defaultContextWindow,
    defaultMaxTokens: item.defaultMaxTokens,
    maxOutputTokens: item.maxOutputTokens,
    reasoningEfforts: item.reasoningEfforts,
    thinkingDisableable: item.thinkingDisableable,
    supportsImages: item.supportsImages,
    supportsVideo: item.supportsVideo,
    supportsExplicitCache: item.supportsExplicitCache,
    supportsCoTSummary: item.supportsCoTSummary,
    description: item.description,
  }))
}
