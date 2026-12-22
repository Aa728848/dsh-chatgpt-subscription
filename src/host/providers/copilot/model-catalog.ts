import { isRecord } from '../../common/json-utils.ts'
import { isCopilotReasoningEffort, type CopilotReasoningEffort } from '../../../shared/copilot-contracts.ts'

/** One model's capabilities, as the host resolved them for the picker and the adapter. */
export interface CopilotModelRecord {
  id: string
  name: string
  /** Tokens of context the model accepts. A real measured value, never a guess. */
  contextWindow: number
  maxOutputTokens: number
  supportsTools: boolean
  supportsImages: boolean
  reasoningEfforts: readonly CopilotReasoningEffort[]
  vendor: string | null
}

export type CopilotCatalogSource = 'live' | 'snapshot' | 'fallback'

const CONSERVATIVE_CONTEXT_WINDOW = 128_000
const CONSERVATIVE_MAX_OUTPUT = 16_384
const BASE_EFFORTS: readonly CopilotReasoningEffort[] = Object.freeze(['low', 'medium', 'high'])
const CLAUDE_56_EFFORTS: readonly CopilotReasoningEffort[] = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null
}

function vendorOf(id: string): string | null {
  if (/^claude-/i.test(id)) return 'anthropic'
  if (/^(gpt|o[0-9])/i.test(id)) return 'openai'
  if (/^gemini/i.test(id)) return 'google'
  if (/^grok/i.test(id)) return 'xai'
  return null
}

/** Whether a model id may take a `reasoning_effort`. The live listing states it per model
 * (`capabilities.supports.reasoning_effort` or a `reasoning` family); when it says nothing, only the
 * id families known to accept it are allowed, because sending the field to a model that rejects it
 * turns every request into a 400. */
function effortsOf(id: string, declared: unknown): readonly CopilotReasoningEffort[] {
  if (declared === false) return []
  // The live listing exposes only a boolean support flag. Claude 5.6 publishes five
  // effort levels; older GPT families stay on the three values the endpoint accepted before.
  if (/^claude-(?:opus|sonnet)-5-6$/i.test(id)) return CLAUDE_56_EFFORTS
  if (declared === true) return BASE_EFFORTS
  if (/^(gpt-5|gpt-6|o[0-9])/i.test(id) || /codex/i.test(id)) return BASE_EFFORTS
  return []
}

/** Read the live `/models` listing. Tolerates the shapes the endpoint has served: an array, `{ data:
 * [...] }`, or `{ models: [...] }`, with capabilities either nested under `capabilities` (VS Code's
 * `CAPI` shape) or flat. Every field is optional; an absent one falls back to a conservative constant
 * rather than a guess. */
export function parseCopilotModelsListing(value: unknown): CopilotModelRecord[] {
  const entries: unknown[] = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.data)
      ? value.data
      : isRecord(value) && Array.isArray(value.models)
        ? value.models
        : []
  const records: CopilotModelRecord[] = []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id === '') continue
    const capabilities = isRecord(entry.capabilities) ? entry.capabilities : {}
    const limits = isRecord(capabilities.limits) ? capabilities.limits : {}
    const supports = isRecord(capabilities.supports) ? capabilities.supports : {}
    const vision = isRecord(limits.vision) ? limits.vision : {}
    const contextWindow = positive(limits.max_context_window_tokens)
      ?? positive(limits.max_prompt_tokens)
      ?? positive(entry.max_context_window_tokens)
      ?? CONSERVATIVE_CONTEXT_WINDOW
    records.push({
      id,
      name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
      contextWindow,
      maxOutputTokens: positive(limits.max_output_tokens) ?? positive(entry.max_output_tokens) ?? CONSERVATIVE_MAX_OUTPUT,
      supportsTools: supports.tool_calls === true || capabilities.tool_calls === true || entry.tool_calls === true,
      supportsImages: vision.supported === true || capabilities.supports_vision === true || entry.supports_vision === true,
      reasoningEfforts: effortsOf(id, supports.reasoning_effort ?? capabilities.supports_reasoning_effort),
      vendor: vendorOf(id),
    })
  }
  return records
}

/** The record written to the on-disk catalog snapshot. The pair with {@link
 * parsePersistedCopilotModelEntries} IS the format: they are written together, parsed together, and
 * tested against each other with this very serializer (a hand-built fixture proves nothing about the
 * writer). */
export interface PersistedCopilotModelRecord {
  id: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  supportsTools: boolean
  supportsImages: boolean
  reasoningEfforts: string[]
  vendor: string | null
  savedAt: number
}

export function persistedCopilotModelRecord(record: CopilotModelRecord, savedAt: number): PersistedCopilotModelRecord {
  return {
    id: record.id,
    name: record.name,
    contextWindow: record.contextWindow,
    maxOutputTokens: record.maxOutputTokens,
    supportsTools: record.supportsTools,
    supportsImages: record.supportsImages,
    reasoningEfforts: [...record.reasoningEfforts],
    vendor: record.vendor,
    savedAt,
  }
}

/** Read the snapshot back. A row whose id or window is unusable is dropped rather than defaulted: a
 * snapshot exists to remember what was MEASURED, so a half-written row is worth less than the live
 * listing that will replace it. */
export function parsePersistedCopilotModelEntries(value: unknown): CopilotModelRecord[] {
  const rows: unknown[] = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.models)
      ? value.models
      : []
  const records: CopilotModelRecord[] = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    const contextWindow = positive(row.contextWindow)
    if (id === '' || contextWindow === null) continue
    const efforts = Array.isArray(row.reasoningEfforts)
      ? row.reasoningEfforts.filter(isCopilotReasoningEffort)
      : []
    records.push({
      id,
      name: typeof row.name === 'string' && row.name !== '' ? row.name : id,
      contextWindow,
      maxOutputTokens: positive(row.maxOutputTokens) ?? CONSERVATIVE_MAX_OUTPUT,
      supportsTools: row.supportsTools === true,
      supportsImages: row.supportsImages === true,
      reasoningEfforts: efforts,
      vendor: typeof row.vendor === 'string' ? row.vendor : vendorOf(id),
    })
  }
  return records
}

/** Which rows a user's checked list leaves enabled. The checked list is expressed in the LIVE catalog's
 * vocabulary, so it is applied only to a live listing. A snapshot or the bundled fallback is shown
 * unfiltered: intersecting a stale vocabulary with a fresh one is what makes a line disappear from the
 * model picker on a cold start. An explicit empty list still wins everywhere, because "everything off"
 * does not depend on ids. */
export function convergeCopilotSelection(
  models: readonly CopilotModelRecord[],
  enabledModelIds: readonly string[] | null,
  source: CopilotCatalogSource,
): CopilotModelRecord[] {
  if (enabledModelIds === null) return [...models]
  if (enabledModelIds.length === 0) return []
  if (source !== 'live') return [...models]
  const allowed = new Set(enabledModelIds)
  return models.filter(model => allowed.has(model.id))
}

/** Resolve one id to its capabilities; unknown ids get the conservative shape. */
export function resolveCopilotModel(id: string, catalog: readonly CopilotModelRecord[]): CopilotModelRecord {
  const found = catalog.find(entry => entry.id === id)
  if (found !== undefined) return found
  return {
    id,
    name: id,
    contextWindow: CONSERVATIVE_CONTEXT_WINDOW,
    maxOutputTokens: CONSERVATIVE_MAX_OUTPUT,
    supportsTools: true,
    supportsImages: false,
    reasoningEfforts: effortsOf(id, undefined),
    vendor: vendorOf(id),
  }
}
