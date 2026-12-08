/**
 * Shared route-scoped static plan catalog types, exact-ID lookup, option builders,
 * and versioned catalog snapshot codecs for OpenAI-chat token-plan lines.
 * Lookups match exact trimmed wire IDs only and never strip suffixes or add models from snapshots.
 */
import { isRecord } from '../../common/json-utils.ts'

export interface PlanModelEntry<TEffort extends string = string> {
  id: string
  name: string
  automaticRouting: boolean
  defaultContextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly TEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
}

export type PlanModelInput<TEntry extends PlanModelEntry<any>> =
  Pick<TEntry, 'id' | 'name' | 'defaultContextWindow' | 'defaultMaxTokens' | 'maxOutputTokens'> & Partial<TEntry>

export interface PlanCatalogSnapshotModel {
  id: string
  name: string
  supportsImages: boolean
  contextWindow: number
  maxOutputTokens: number
}

export interface PlanCatalogSnapshot {
  version: number
  capturedAt: number
  models: PlanCatalogSnapshotModel[]
}

export interface AcknowledgedPlanCatalogSnapshot extends PlanCatalogSnapshot {
  acknowledgedIds: string[]
}

export interface CatalogOptionSettings {
  readonly enabledModelIds?: readonly string[] | null
  readonly contextWindowOverrides?: Readonly<Record<string, number>>
}

export const CONSERVATIVE_UNKNOWN_MODEL_NOTE = '不在随包套餐表中：能力按最保守的纯文本预算处理。'

/** Create a per-line entry builder applying that route's own default reasoning ladder and flags. */
export function createPlanModelFactory<TEffort extends string>(
  defaultEfforts: readonly TEffort[],
): (input: PlanModelInput<PlanModelEntry<TEffort>>) => PlanModelEntry<TEffort> {
  return (input) => ({
    automaticRouting: false,
    reasoningEfforts: defaultEfforts,
    thinkingDisableable: true,
    supportsImages: false,
    description: null,
    ...input,
  })
}

/** Exact trimmed-ID lookup; falls back to an explicit conservative entry without prefix/suffix inference. */
export function resolvePlanModel<TEntry extends { id: string }>(
  catalog: readonly TEntry[],
  id: string,
  fallback: (wanted: string) => TEntry,
): TEntry {
  const wanted = id.trim()
  return catalog.find((item) => item.id === wanted) ?? fallback(wanted)
}

export function formatCapacityLabel(value: number): string {
  return value >= 1_000_000 ? (value / 1_000_000) + 'M' : Math.round(value / 1000) + 'K'
}

export function describePlanModel(item: Pick<PlanModelEntry, 'automaticRouting' | 'reasoningEfforts' | 'supportsImages' | 'defaultContextWindow'>): string {
  const reasoning = item.automaticRouting ? '动态路由' : item.reasoningEfforts.length > 0 ? '思考开关' : '上游默认思考'
  const modality = item.supportsImages ? '图像' : '文本'
  return [reasoning, modality, formatCapacityLabel(item.defaultContextWindow)].filter(Boolean).join('｜')
}

export function buildCatalogModelOptions<TEntry extends { id: string; defaultContextWindow: number }>(
  catalog: readonly TEntry[],
  describe: (item: TEntry) => string,
  settings: CatalogOptionSettings = {},
  defaultSelectedIds?: readonly string[],
): Array<TEntry & { hint: string; enabled: boolean; contextWindow: number }> {
  const selected = settings.enabledModelIds ?? defaultSelectedIds ?? catalog.map((item) => item.id)
  return catalog.map((item) => ({
    ...item,
    hint: describe(item),
    enabled: selected.includes(item.id),
    contextWindow: settings.contextWindowOverrides?.[item.id] ?? item.defaultContextWindow,
  }))
}

function mapSnapshotModel(
  item: { id: string; name: string; supportsImages: boolean; maxOutputTokens: number },
  contextWindow: number,
): PlanCatalogSnapshotModel {
  return {
    id: item.id,
    name: item.name,
    supportsImages: item.supportsImages,
    contextWindow,
    maxOutputTokens: item.maxOutputTokens,
  }
}

export function toSnapshotModels(
  entries: readonly Pick<PlanModelEntry, 'id' | 'name' | 'supportsImages' | 'defaultContextWindow' | 'maxOutputTokens'>[],
): PlanCatalogSnapshotModel[] {
  return entries.map((item) => mapSnapshotModel(item, item.defaultContextWindow))
}

export function buildAcknowledgedSnapshot(
  catalog: readonly PlanModelEntry<any>[],
  version: number,
  capturedAt: number,
  acknowledgedIds: readonly string[] = [],
): AcknowledgedPlanCatalogSnapshot {
  return {
    version,
    capturedAt,
    acknowledgedIds: acknowledgedIds.filter((id) => catalog.some((item) => item.id === id)),
    models: toSnapshotModels(catalog),
  }
}

export function serializePlanCatalogSnapshot(
  snapshot: PlanCatalogSnapshot,
  version: number,
  extra?: Record<string, unknown>,
): string {
  return JSON.stringify({
    version,
    capturedAt: snapshot.capturedAt,
    ...extra,
    models: snapshot.models.map((item) => mapSnapshotModel(item, item.contextWindow)),
  })
}

/** Validate the exact shape emitted by `serializePlanCatalogSnapshot`; returns null on any mismatch. */
export function parsePlanCatalogSnapshotBase(
  text: unknown,
  version: number,
): { record: Record<string, unknown>; snapshot: PlanCatalogSnapshot } | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return null
  }
  if (!isRecord(raw) || raw.version !== version) return null
  if (typeof raw.capturedAt !== 'number' || !Number.isFinite(raw.capturedAt)) return null
  if (!Array.isArray(raw.models)) return null
  const models: PlanCatalogSnapshotModel[] = []
  for (const entry of raw.models) {
    if (!isRecord(entry)) return null
    if (typeof entry.id !== 'string' || entry.id.trim() === '') return null
    if (typeof entry.name !== 'string' || typeof entry.supportsImages !== 'boolean') return null
    if (typeof entry.contextWindow !== 'number' || !Number.isSafeInteger(entry.contextWindow) || entry.contextWindow <= 0) return null
    if (typeof entry.maxOutputTokens !== 'number' || !Number.isSafeInteger(entry.maxOutputTokens) || entry.maxOutputTokens <= 0) return null
    models.push(mapSnapshotModel(
      { id: entry.id, name: entry.name, supportsImages: entry.supportsImages, maxOutputTokens: entry.maxOutputTokens },
      entry.contextWindow,
    ))
  }
  return { record: raw, snapshot: { version, capturedAt: raw.capturedAt, models } }
}

export function parseAcknowledgedSnapshot(
  text: unknown,
  version: number,
): AcknowledgedPlanCatalogSnapshot | null {
  const parsed = parsePlanCatalogSnapshotBase(text, version)
  if (parsed === null || !Array.isArray(parsed.record.acknowledgedIds)) return null
  const acknowledgedIds = parsed.record.acknowledgedIds.filter((id): id is string => typeof id === 'string')
  if (acknowledgedIds.length !== parsed.record.acknowledgedIds.length) return null
  return {
    version,
    capturedAt: parsed.snapshot.capturedAt,
    acknowledgedIds,
    models: parsed.snapshot.models,
  }
}

/** Merge persisted budgets onto known bundled entries only; snapshots never introduce new IDs. */
export function mergeCatalogFromSnapshot<TEntry extends PlanModelEntry<any>>(
  catalog: readonly TEntry[],
  snapshot: PlanCatalogSnapshot | null,
): TEntry[] | null {
  if (snapshot === null) return null
  const known = new Map(catalog.map((item) => [item.id, item]))
  const entries: TEntry[] = []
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
