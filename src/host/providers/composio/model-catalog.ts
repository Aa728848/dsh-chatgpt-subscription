/** Dashboard Arena model catalog, backed by Vercel AI Gateway public capability metadata (2026-12-21). DeepSeek V4 Pro is the only text-only entry; the other twelve declare image input. */
import {
  COMPOSIO_INPUT_ESTIMATE_MARGIN_TOKENS,
  COMPOSIO_MIN_CONTEXT_WINDOW,
  COMPOSIO_MIN_INPUT_ESTIMATE_TOKENS,
  type ComposioModelOption,
  type ComposioReasoningEffort,
} from '../../../shared/composio-contracts.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { buildCatalogModelOptions, resolvePlanModel, type CatalogOptionSettings, type PlanModelEntry } from '../_openai-chat/catalog.ts'

export interface ComposioModelEntry extends PlanModelEntry<ComposioReasoningEffort> {
  supportsTools: true
  experimental: true
  localBudgetOnly: false
  fixedWireModel: string
  localOutputReservationTokens: number
}
const B: readonly ComposioReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const E: readonly ComposioReasoningEffort[] = ['low', 'medium', 'high']
const C: readonly ComposioReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']
const KIMI: readonly ComposioReasoningEffort[] = ['low', 'high', 'max']
const DEEPSEEK: readonly ComposioReasoningEffort[] = ['none', 'low', 'high', 'max']
const META: readonly ComposioReasoningEffort[] = ['minimal', ...B]
const MODELS: ReadonlyArray<{ id: string; label: string; context: number; maxOutput: number; efforts: readonly ComposioReasoningEffort[] }> = [
  { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol', context: 1_050_000, maxOutput: 128_000, efforts: B },
  { id: 'openai/gpt-6.2-sol', label: 'GPT-6.2 Sol', context: 1_050_000, maxOutput: 128_000, efforts: B },
  { id: 'openai/gpt-6.2-astra', label: 'GPT-6.2 Astra', context: 1_050_000, maxOutput: 128_000, efforts: B },
  { id: 'openai/gpt-6.3-astra', label: 'GPT-6.3 Astra', context: 1_050_000, maxOutput: 128_000, efforts: B },
  { id: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5', context: 1_000_000, maxOutput: 128_000, efforts: B },
  { id: 'google/gemini-4-argon', label: 'Gemini 4 Argon', context: 1_000_000, maxOutput: 1_000_000, efforts: E },
  { id: 'google/gemini-4-carbon', label: 'Gemini 4 Carbon', context: 1_000_000, maxOutput: 1_000_000, efforts: E },
  { id: 'google/gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', context: 1_000_000, maxOutput: 1_000_000, efforts: C },
  { id: 'google/gemini-4-neon', label: 'Gemini 4 Neon', context: 1_000_000, maxOutput: 1_000_000, efforts: C },
  { id: 'meta/muse-wonder-1.0', label: 'Muse Wonder', context: 1_048_576, maxOutput: 1_048_576, efforts: META },
  { id: 'moonshotai/kimi-k3.1-pro', label: 'Kimi K3.1 Pro', context: 1_000_000, maxOutput: 262_144, efforts: KIMI },
  { id: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro', context: 1_048_600, maxOutput: 1_048_600, efforts: DEEPSEEK },
  { id: 'google/gemma-4-31b-it', label: 'Gemma 4 31B', context: 256_000, maxOutput: 131_072, efforts: [] },
]
const MAX_SANE_DEFAULT_OUTPUT = 131_072
const TEXT_ONLY_MODEL_IDS: ReadonlySet<string> = new Set(['deepseek/deepseek-v4-pro'])
/** Use the upstream max when it leaves safe input/compaction space; otherwise expose a conservative default. */
function defaultOutputBudget(contextWindow: number, maxOutputTokens: number): number {
  return outputReservation(contextWindow, maxOutputTokens).defaultMaxTokens ?? Math.min(maxOutputTokens, MAX_SANE_DEFAULT_OUTPUT)
}

export const COMPOSIO_MODEL_CATALOG: readonly ComposioModelEntry[] = Object.freeze(MODELS.map(model => {
  const defaultMaxTokens = defaultOutputBudget(model.context, model.maxOutput)
  const description = model.label + ' · ' + model.id + ' · ' + model.context.toLocaleString('en-US') + ' 上下文 / ' + model.maxOutput.toLocaleString('en-US') + ' 最大输出'
  return Object.freeze({
    id: model.id,
    name: model.label + '（' + model.id + '）',
    automaticRouting: false,
    defaultContextWindow: model.context,
    defaultMaxTokens,
    maxOutputTokens: model.maxOutput,
    localOutputReservationTokens: defaultMaxTokens,
    fixedWireModel: model.id,
    reasoningEfforts: Object.freeze([...model.efforts]) as readonly ComposioReasoningEffort[],
    thinkingDisableable: model.efforts.includes('none'),
    supportsImages: !TEXT_ONLY_MODEL_IDS.has(model.id),
    supportsTools: true as const,
    experimental: true as const,
    localBudgetOnly: false as const,
    description,
  })
}))

export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = COMPOSIO_MODEL_CATALOG.map(model => model.id)

export function resolveComposioModel(id: string): ComposioModelEntry {
  const wanted = id.trim()
  return resolvePlanModel(COMPOSIO_MODEL_CATALOG, wanted, fallback => ({
    ...COMPOSIO_MODEL_CATALOG[0]!,
    id: fallback || COMPOSIO_MODEL_CATALOG[0]!.id,
    name: '未识别模型，使用 ' + COMPOSIO_MODEL_CATALOG[0]!.name,
  }))
}

export function describeComposioModel(item: ComposioModelEntry): string {
  return item.description ?? item.name
}

export function catalogModelOptions(settings: CatalogOptionSettings = {}): ComposioModelOption[] {
  return buildCatalogModelOptions(COMPOSIO_MODEL_CATALOG, describeComposioModel, settings, DEFAULT_VISIBLE_MODEL_IDS).map(item => ({
    id: item.id,
    name: item.name,
    supportsImages: item.supportsImages,
    supportsTools: true,
    reasoningEfforts: item.reasoningEfforts,
    defaultContextWindow: item.defaultContextWindow,
    defaultMaxTokens: item.defaultMaxTokens,
    maxOutputTokens: item.maxOutputTokens,
    fixedWireModel: item.fixedWireModel,
    localOutputReservationTokens: item.localOutputReservationTokens,
    experimental: true,
    localBudgetOnly: false,
    description: item.description,
    hint: item.hint,
    enabled: item.enabled,
    contextWindow: item.contextWindow,
  }))
}

/** Keep configured context overrides usable, including legacy values from the former 32K default. */
export function effectiveContextWindow(entry: ComposioModelEntry, overrides: Readonly<Record<string, number>>): number {
  const candidate = overrides[entry.id] ?? entry.defaultContextWindow
  return Number.isSafeInteger(candidate) && candidate >= COMPOSIO_MIN_CONTEXT_WINDOW ? candidate : COMPOSIO_MIN_CONTEXT_WINDOW
}

/** Never materialize a default output budget that leaves no estimated input room under an override. */
export function resolvedDefaultMaxTokens(entry: ComposioModelEntry, contextWindow: number): number {
  const maxForInput = Math.max(1, contextWindow - COMPOSIO_INPUT_ESTIMATE_MARGIN_TOKENS - COMPOSIO_MIN_INPUT_ESTIMATE_TOKENS)
  return Math.min(entry.defaultMaxTokens, maxForInput)
}
