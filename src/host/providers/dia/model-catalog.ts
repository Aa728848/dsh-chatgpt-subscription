import { DIA_MODELS, type DiaModelId, type DiaModelOption } from '../../../shared/dia-contracts.ts'

export type DiaModelEntry = (typeof DIA_MODELS)[number]

export function resolveDiaModel(model: string): DiaModelEntry | undefined {
  return DIA_MODELS.find(entry => entry.id === model)
}

export function diaModelOptions(settings: { enabledModelIds: string[] | null }): DiaModelOption[] {
  const allowed = settings.enabledModelIds === null ? null : new Set(settings.enabledModelIds)
  return DIA_MODELS.map(entry => ({
    id: entry.id as DiaModelId,
    name: entry.name,
    enabled: allowed === null || allowed.has(entry.id),
    contextWindow: entry.context,
    maxOutputTokens: entry.output,
  }))
}
