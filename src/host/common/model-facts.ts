import { MODEL_FACT_RECORDS } from './model-facts-data.ts'

export type ModelFactStatus = 'confirmed' | 'conflicting' | 'not-disclosed' | 'not-applicable'
export type ModelIdentityKind = 'exact' | 'provider-alias' | 'dynamic-route' | 'stealth' | 'unknown'
export type ModelInputModality = 'text' | 'image' | 'video' | 'audio' | 'pdf'

export interface ModelFact<T> {
  readonly status: ModelFactStatus
  readonly value: T | null
  readonly source: string
  readonly notes?: string
}

export interface ModelFactsFields {
  readonly architecture?: ModelFact<string>
  readonly contextWindowTokens?: ModelFact<number>
  readonly maxOutputTokens?: ModelFact<number>
  readonly defaultMaxOutputTokens?: ModelFact<number>
  readonly reasoningEfforts?: ModelFact<readonly string[]>
  readonly defaultReasoningEffort?: ModelFact<string>
  readonly inputModalities?: ModelFact<readonly ModelInputModality[]>
  readonly openWeights?: ModelFact<boolean>
  readonly structuredOutput?: ModelFact<boolean>
  readonly automaticPromptCaching?: ModelFact<boolean>
  readonly explicitCacheControl?: ModelFact<boolean>
}

export interface ModelFactsRecord {
  readonly id: string
  readonly provider: string
  readonly wireId: string
  readonly identity: ModelIdentityKind
  readonly canonicalId: string | null
  readonly resolvedVersion: string | null
  readonly asOf: string
  readonly fields: ModelFactsFields
}

export function defineModelFact<T>(fact: ModelFact<T>): ModelFact<T> {
  return Object.freeze({ ...fact })
}

export function defineModelFactsRecord(record: ModelFactsRecord): ModelFactsRecord {
  return Object.freeze({ ...record, fields: Object.freeze({ ...record.fields }) })
}

export function confirmedFact<T>(value: T, source: string, notes?: string): ModelFact<T> {
  return defineModelFact({ status: 'confirmed', value, source, ...(notes === undefined ? {} : { notes }) })
}

export function conflictingFact<T>(source: string, notes: string, value: T | null = null): ModelFact<T> {
  return defineModelFact({ status: 'conflicting', value, source, notes })
}

export function notDisclosedFact<T>(source: string, notes?: string): ModelFact<T> {
  return defineModelFact<T>({ status: 'not-disclosed', value: null, source, ...(notes === undefined ? {} : { notes }) })
}

export function notApplicableFact<T>(source: string, notes?: string): ModelFact<T> {
  return defineModelFact<T>({ status: 'not-applicable', value: null, source, ...(notes === undefined ? {} : { notes }) })
}

let cachedFactIndex: Map<string, ModelFactsRecord> | undefined

// Built lazily so importing `model-facts-data.ts` before `model-facts.ts` cannot hit an ESM cycle TDZ.
function factIndex(): Map<string, ModelFactsRecord> {
  if (cachedFactIndex !== undefined) return cachedFactIndex
  const index = new Map<string, ModelFactsRecord>()
  for (const record of MODEL_FACT_RECORDS) {
    const provider = record.provider.trim().toLowerCase()
    const key = `${provider}\0${record.wireId}`
    if (provider.length === 0 || record.wireId.length === 0 || index.has(key)) {
      throw new Error(`Invalid or duplicate model fact record: ${record.id}`)
    }
    index.set(key, record)
  }
  cachedFactIndex = index
  return index
}

export function resolveModelFacts(provider: unknown, wireId: unknown): ModelFactsRecord | undefined {
  if (typeof provider !== 'string' || typeof wireId !== 'string') return undefined
  return factIndex().get(`${provider.trim().toLowerCase()}\0${wireId}`)
}
