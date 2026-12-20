import type { LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { AwsQuickEffort, AwsQuickMode, AwsQuickModelDto } from '../../../shared/aws-quick-contracts.ts'

export const PROVIDER_ID = 'aws-quick'
export const PROVIDER_NAME = 'AWS Quick'
/** Fallback until Quick reports that mode through turn_usage; this is a DSH budget, not an upstream guarantee. */
export const QUICK_CONTEXT_WINDOW = 131_072
export const QUICK_MODELS: AwsQuickModelDto[] = [
  { id: 'quick-fast', name: 'Quick Fast', mode: 'fast', efforts: ['off'], contextWindow: QUICK_CONTEXT_WINDOW },
  { id: 'quick-balanced', name: 'Quick Balanced', mode: 'balanced', efforts: ['off', 'low', 'medium', 'high'], contextWindow: QUICK_CONTEXT_WINDOW },
  { id: 'quick-smart', name: 'Quick Smart', mode: 'smart', efforts: ['off', 'low', 'medium', 'high'], contextWindow: QUICK_CONTEXT_WINDOW },
]

export interface QuickObservedContextWindow {
  contextWindow: number
  resolvedModelId?: string
  observedAt: number
}
/** Upstream-reported capacity per logical mode. Modes can route to different models, so never share an observation. */
export type QuickObservedContextWindows = Partial<Record<AwsQuickMode, QuickObservedContextWindow>>

export function isQuickContextWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function quickModelsWithContext(observed: QuickObservedContextWindows = {}): AwsQuickModelDto[] {
  return QUICK_MODELS.map((model) => {
    const contextWindow = observed[model.mode]?.contextWindow
    return isQuickContextWindow(contextWindow) ? { ...model, contextWindow } : { ...model }
  })
}

export function findQuickModel(id: string, observed: QuickObservedContextWindows = {}): AwsQuickModelDto {
  const known = QUICK_MODELS.find((model) => model.id === id)
  if (known === undefined) {
    return { id, name: id, mode: 'balanced', efforts: ['off', 'low', 'medium', 'high'], contextWindow: QUICK_CONTEXT_WINDOW }
  }
  const contextWindow = observed[known.mode]?.contextWindow
  return { ...known, contextWindow: isQuickContextWindow(contextWindow) ? contextWindow : known.contextWindow }
}

export function toQuickModelInfo(provider: string, model: AwsQuickModelDto): LlmModelInfo {
  return { provider, id: model.id, name: model.name, inputModalities: ['text', 'image'] }
}

export function toQuickResolvedModel(provider: string, model: AwsQuickModelDto): LlmResolvedModelInfo {
  return {
    ...toQuickModelInfo(provider, model),
    context: { contextWindow: model.contextWindow },
    reasoning: {
      efforts: model.efforts.map((id) => ({ id: id as never, name: id })),
      defaultEffort: (model.efforts.includes('medium') ? 'medium' : model.efforts[0]) as never,
    },
  }
}

export function normalizeQuickEffort(value: unknown): AwsQuickEffort | undefined {
  return value === 'off' || value === 'low' || value === 'medium' || value === 'high' ? value : undefined
}
