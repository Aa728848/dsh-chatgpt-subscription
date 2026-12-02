import { catalogSnapshotName, catalogSnapshotPath, rehydrateCatalogCache, writeCatalogSnapshot } from '../../common/catalog-snapshot.ts'
import { LlmError } from '../../common/llm-compat.ts'
import {
  OPENCODE_ZEN_PROTOCOLS,
  OPENCODE_ZEN_REASONING_EFFORTS,
  type OpenCodeZenModelOption,
  type OpenCodeZenProtocol,
  type OpenCodeZenReasoningEffort,
} from '../../../shared/opencode-zen-contracts.ts'
import { fetchOpenCodeZenModels } from './client.ts'
import { OPENCODE_ZEN_MODELS_URL, type OpenCodeZenCredentials } from './types.ts'
import { OPENCODE_ZEN_PROVIDER_ID } from '../../../shared/opencode-zen-contracts.ts'
import type { OpenCodeZenSettings } from './token-store.ts'

export interface OpenCodeZenModelEntry {
  id: string
  name: string
  description: string | null
  canonicalId: string | null
  contextWindow: number
  maxOutputTokens: number
  reasoningEfforts: readonly OpenCodeZenReasoningEffort[]
  supportsTools: boolean
  supportsImages: boolean
  free: boolean
  protocol: OpenCodeZenProtocol
}

// All three shapes the listing can name are carried. The order is how a model that declares
// several is read, and chat is first so a dual-shape model keeps the cheapest route.
const SUPPORTED_PROTOCOLS: readonly OpenCodeZenProtocol[] = [...OPENCODE_ZEN_PROTOCOLS]

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function positiveInt(value: unknown, fallback: number): number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback }
function isFreePrice(value: unknown): boolean {
  if (value === 0 || value === '0') return true
  if (typeof value === 'string') return Number.parseFloat(value) === 0
  return false
}
/** Zen's listing names one protocol per model; a model whose only shape this line cannot carry is skipped. */
function protocolOf(raw: Record<string, unknown>): OpenCodeZenProtocol | null {
  const api = isRecord(raw.api) ? raw.api : {}
  for (const candidate of SUPPORTED_PROTOCOLS) if (isRecord(api[candidate])) return candidate
  return null
}
function effortsOf(raw: Record<string, unknown>): OpenCodeZenReasoningEffort[] {
  const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {}
  const reasoning = isRecord(capabilities.reasoning) ? capabilities.reasoning : {}
  const declared = Array.isArray(reasoning.effort) ? reasoning.effort : []
  const out = declared.filter((effort): effort is OpenCodeZenReasoningEffort =>
    (OPENCODE_ZEN_REASONING_EFFORTS as readonly string[]).includes(String(effort)))
  // A model that reasons but names no effort accepts none of them; sending one is a 400.
  return [...new Set(out)]
}

export function parseOpenCodeZenModelEntries(value: unknown): OpenCodeZenModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: OpenCodeZenModelEntry[] = []
  for (const raw of value) {
    if (!isRecord(raw) || raw.type !== 'chat' || typeof raw.id !== 'string' || raw.id === '') continue
    const protocol = protocolOf(raw)
    if (protocol === null) continue
    const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {}
    const limit = isRecord(raw.limit) ? raw.limit : {}
    const modalities = isRecord(raw.modalities) && Array.isArray(raw.modalities.input) ? raw.modalities.input : []
    const cost = isRecord(raw.cost) && isRecord(raw.cost.text) && isRecord(raw.cost.text.input) ? raw.cost.text.input : {}
    const contextWindow = positiveInt(limit.context, 128_000)
    entries.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : raw.id,
      description: typeof raw.description === 'string' && raw.description !== '' ? raw.description : null,
      canonicalId: typeof raw.canonical_id === 'string' ? raw.canonical_id : null,
      contextWindow,
      maxOutputTokens: positiveInt(limit.output, contextWindow),
      reasoningEfforts: effortsOf(raw),
      supportsTools: !isRecord(capabilities.tools) || capabilities.tools.supported !== false,
      supportsImages: modalities.some(item => typeof item === 'string' && item.startsWith('image/')),
      free: isFreePrice(cost.price),
      protocol,
    })
  }
  return entries
}

// Read on 2026-11-29 from the public listing (https://opencode.ai/zen/v1/models,
// 110 records). Only the shapes this line carries are kept; the free tier is what
// the line exists for, so it is first. A live listing replaces this wholesale.
export const OPENCODE_ZEN_MODEL_CATALOG: readonly OpenCodeZenModelEntry[] = [
  { id: 'big-pickle', name: 'Big Pickle', description: null, canonicalId: null, contextWindow: 200_000, maxOutputTokens: 32_000, reasoningEfforts: [], supportsTools: true, supportsImages: false, free: true, protocol: 'chat-completions' },
  { id: 'mimo-v2.6-flash-free', name: 'MiMo-V2.6-Flash Free', description: null, canonicalId: 'xiaomi/mimo-v2.6-flash', contextWindow: 200_000, maxOutputTokens: 32_000, reasoningEfforts: [], supportsTools: true, supportsImages: true, free: true, protocol: 'chat-completions' },
  { id: 'deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free', description: null, canonicalId: 'deepseek/deepseek-v4.1-flash-1017', contextWindow: 200_000, maxOutputTokens: 32_000, reasoningEfforts: ['low', 'high'], supportsTools: true, supportsImages: true, free: true, protocol: 'chat-completions' },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017', description: null, canonicalId: 'deepseek/deepseek-v4.1-flash-1017', contextWindow: 1_000_000, maxOutputTokens: 384_000, reasoningEfforts: ['low', 'high'], supportsTools: true, supportsImages: true, free: false, protocol: 'chat-completions' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', description: null, canonicalId: 'deepseek/deepseek-v4-pro', contextWindow: 1_000_000, maxOutputTokens: 384_000, reasoningEfforts: ['high'], supportsTools: true, supportsImages: false, free: false, protocol: 'chat-completions' },
  { id: 'glm-5.3', name: 'GLM-5.3', description: null, canonicalId: 'zhipuai/glm-5.3', contextWindow: 1_000_000, maxOutputTokens: 131_072, reasoningEfforts: ['low', 'high'], supportsTools: true, supportsImages: false, free: false, protocol: 'chat-completions' },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', description: null, canonicalId: 'zhipuai/glm-5.3-flash', contextWindow: 1_000_000, maxOutputTokens: 131_072, reasoningEfforts: ['low', 'high'], supportsTools: true, supportsImages: true, free: false, protocol: 'chat-completions' },
]

export function persistedOpenCodeZenModelEntries(entries: readonly OpenCodeZenModelEntry[]): OpenCodeZenModelEntry[] {
  return entries.map(entry => ({ ...entry, reasoningEfforts: [...entry.reasoningEfforts] }))
}

export function parsePersistedOpenCodeZenModelEntries(value: unknown): OpenCodeZenModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: OpenCodeZenModelEntry[] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') continue
    if (typeof raw.protocol !== 'string' || !(SUPPORTED_PROTOCOLS as readonly string[]).includes(raw.protocol)) continue
    const contextWindow = positiveInt(raw.contextWindow, 128_000)
    entries.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : raw.id,
      description: typeof raw.description === 'string' && raw.description !== '' ? raw.description : null,
      canonicalId: typeof raw.canonicalId === 'string' ? raw.canonicalId : null,
      contextWindow,
      maxOutputTokens: positiveInt(raw.maxOutputTokens, contextWindow),
      reasoningEfforts: Array.isArray(raw.reasoningEfforts)
        ? [...new Set(raw.reasoningEfforts.filter((effort): effort is OpenCodeZenReasoningEffort => (OPENCODE_ZEN_REASONING_EFFORTS as readonly string[]).includes(String(effort))))]
        : [],
      supportsTools: raw.supportsTools !== false,
      supportsImages: raw.supportsImages === true,
      free: raw.free === true,
      protocol: raw.protocol as OpenCodeZenProtocol,
    })
  }
  return entries
}

export function resolveOpenCodeZenModel(id: string, entries: readonly OpenCodeZenModelEntry[] = OPENCODE_ZEN_MODEL_CATALOG): OpenCodeZenModelEntry {
  const entry = entries.find(candidate => candidate.id === id)
  if (entry !== undefined) return entry
  const fallback = OPENCODE_ZEN_MODEL_CATALOG.find(candidate => candidate.id === id)
  if (fallback !== undefined) return fallback
  throw new LlmError('OpenCode Zen model "' + id + '" is not in the current catalog. Refresh the line settings.', 'NOT_FOUND')
}

/**
 * The whitelist is captured against the live listing; the bundling table above is a
 * cold-start placeholder with its own vocabulary. Filtering the placeholder through the
 * whitelist would empty the picker on every cold start (see the shared checklist rule).
 */
export function openCodeZenModelOptions(entries: readonly OpenCodeZenModelEntry[], settings: OpenCodeZenSettings): OpenCodeZenModelOption[] {
  return entries.map(entry => {
    const contextWindow = settings.contextWindowOverrides[entry.id] ?? entry.contextWindow
    const capabilities: string[] = []
    capabilities.push(contextWindow >= 1_000_000 ? '1M' : Math.round(contextWindow / 1000) + 'K')
    capabilities.push(entry.supportsImages ? 'text+image' : 'text')
    capabilities.push(entry.protocol)
    if (entry.free) capabilities.push('free')
    if (entry.reasoningEfforts.length > 0) capabilities.push('effort ' + entry.reasoningEfforts.join('/'))
    if (!entry.supportsTools) capabilities.push('no tools')
    return {
      id: entry.id,
      name: entry.name,
      hint: capabilities.join(' · '),
      enabled: settings.enabledModelIds === null || settings.enabledModelIds.includes(entry.id),
      defaultContextWindow: entry.contextWindow,
      contextWindow,
      defaultMaxTokens: entry.maxOutputTokens,
      reasoningEfforts: entry.reasoningEfforts,
      supportsTools: entry.supportsTools,
      supportsImages: entry.supportsImages,
      description: entry.description,
      canonicalId: entry.canonicalId,
      free: entry.free,
      protocol: entry.protocol,
    }
  })
}

export class OpenCodeZenCatalogManager {
  private scope = ''
  private entries: OpenCodeZenModelEntry[] = [...OPENCODE_ZEN_MODEL_CATALOG]
  private fetchedAt = 0
  private rehydrated = false
  private inFlight: Promise<OpenCodeZenModelEntry[]> | null = null
  private readonly ttlMs: number
  constructor(ttlMs = 60_000) { this.ttlMs = ttlMs }

  snapshot(): { entries: readonly OpenCodeZenModelEntry[]; fetchedAt: number; scope: string } {
    return { entries: this.entries, fetchedAt: this.fetchedAt, scope: this.scope }
  }
  entriesNow(): readonly OpenCodeZenModelEntry[] { return this.entries }
  async restore(scope: string): Promise<readonly OpenCodeZenModelEntry[]> { await this.rehydrate(scope); return this.entries }
  fingerprint(): string { return this.entries.map(entry => entry.id).join('\0') }

  /** The catalog is public, so its cache scope names the tier rather than the key. */
  private static scopeOf(credentials: OpenCodeZenCredentials | null): string {
    return credentials?.apiKey === null || credentials?.apiKey === undefined ? 'keyless' : 'keyed'
  }

  private async rehydrate(scope: string): Promise<void> {
    if (this.rehydrated && this.scope === scope) return
    this.scope = scope
    this.rehydrated = true
    this.entries = [...OPENCODE_ZEN_MODEL_CATALOG]
    this.fetchedAt = 0
    await rehydrateCatalogCache(catalogSnapshotName(OPENCODE_ZEN_PROVIDER_ID, scope), parsePersistedOpenCodeZenModelEntries, (fetchedAt, models) => {
      this.entries = models
      this.fetchedAt = fetchedAt
    }, this.fetchedAt)
  }

  async warm(credentials: OpenCodeZenCredentials | null, fetchFn: typeof fetch = fetch, force = false): Promise<readonly OpenCodeZenModelEntry[]> {
    await this.rehydrate(OpenCodeZenCatalogManager.scopeOf(credentials))
    if (!force && this.fetchedAt > 0 && Date.now() - this.fetchedAt < this.ttlMs) return this.entries
    return this.refresh(credentials, fetchFn)
  }

  async refresh(credentials: OpenCodeZenCredentials | null, fetchFn: typeof fetch = fetch): Promise<OpenCodeZenModelEntry[]> {
    const scope = OpenCodeZenCatalogManager.scopeOf(credentials)
    if (this.inFlight !== null && this.scope === scope) return this.inFlight
    if (this.inFlight !== null) await this.inFlight.catch(() => undefined)
    this.scope = scope
    this.rehydrated = true
    this.inFlight = (async () => {
      const raw = await fetchOpenCodeZenModels(credentials, fetchFn)
      const entries = parseOpenCodeZenModelEntries(raw) ?? []
      if (entries.length === 0) throw new Error('OpenCode Zen returned no usable chat models.')
      const fetchedAt = Date.now()
      void writeCatalogSnapshot(catalogSnapshotName(OPENCODE_ZEN_PROVIDER_ID, scope), persistedOpenCodeZenModelEntries(entries), fetchedAt)
      if (this.scope !== scope) return entries
      this.entries = entries
      this.fetchedAt = fetchedAt
      return entries
    })()
    return this.inFlight.finally(() => { this.inFlight = null })
  }
}

export { catalogSnapshotPath, OPENCODE_ZEN_MODELS_URL }
