import type { XiaomiMimoModelOption, XiaomiMimoReasoningEffort } from '../../../shared/xiaomi-mimo-contracts.ts'
import {
  formatCapacityLabel,
  resolvePlanModel,
  type CatalogOptionSettings,
  type PlanModelEntry,
  type PlanModelInput,
} from '../_openai-chat/catalog.ts'

/** Bundled cold-start placeholder for a live `/models` listing; never filters user selections. */
export interface XiaomiMimoModelEntry extends PlanModelEntry<XiaomiMimoReasoningEffort> {
  supportsVideo: boolean
  supportsVisualBudget: boolean
  supportsExplicitCache: boolean
  supportsCoTSummary: boolean
}

function model(input: PlanModelInput<XiaomiMimoModelEntry>): XiaomiMimoModelEntry {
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

/** Empty `reasoningEfforts` omits effort fields because no published effort ladder exists for MiMo V2.6. */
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

export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = XIAOMI_MIMO_MODEL_CATALOG.map((item) => item.id)

export function resolveXiaomiMimoModel(id: string): XiaomiMimoModelEntry {
  return resolvePlanModel(XIAOMI_MIMO_MODEL_CATALOG, id, (wanted) =>
    model({ id: wanted, name: wanted || '未声明模型', ...MIMO_V26 }))
}

export function describeXiaomiMimoModel(item: XiaomiMimoModelEntry): string {
  const reasoning = item.reasoningEfforts.length > 0 ? '可调思考档位' : '上游默认思考'
  const modality = item.supportsVideo ? '图文视频' : item.supportsImages ? '图像' : '文本'
  return [reasoning, modality, formatCapacityLabel(item.defaultContextWindow)].filter(Boolean).join('｜')
}

export function catalogModelOptions(settings: CatalogOptionSettings = {}): XiaomiMimoModelOption[] {
  const selected = settings.enabledModelIds ?? DEFAULT_VISIBLE_MODEL_IDS
  return XIAOMI_MIMO_MODEL_CATALOG.map(({ automaticRouting: _auto, supportsVisualBudget: _visual, ...item }) => ({
    ...item,
    hint: describeXiaomiMimoModel({ ...item, automaticRouting: _auto, supportsVisualBudget: _visual }),
    enabled: selected.includes(item.id),
    contextWindow: settings.contextWindowOverrides?.[item.id] ?? item.defaultContextWindow,
  }))
}
