import { isRecord } from '../../common/json-utils.ts'
import { openAiGptContextWindow } from '../../common/openai-gpt-defaults.ts'
import { catalogSnapshotName, catalogSnapshotPath, rehydrateCatalogCache, writeCatalogSnapshot } from '../../common/catalog-snapshot.ts'
import type { Sub2ApiCatalogDto, Sub2ApiModelDto, Sub2ApiResolvedProtocol } from '../../../shared/sub2api-contracts.ts'
import type { Sub2ApiSettings } from './token-store.ts'
import { fetchSub2ApiModels } from './client.ts'

export interface Sub2ApiModelEntry {
  id: string
  name: string
  vendor: string | null
  /** Wire protocol selected for this row when the account uses auto routing. */
  protocol: Sub2ApiResolvedProtocol
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
  /** Native audio input; settled per model and protocol, not inferred from a name. */
  supportsAudio?: boolean
  /** Reasoning ladder the serving model accepts; empty when the route exposes none. */
  reasoningEfforts: string[]
  /** Level selected when the caller names none; null when the route has no default. */
  defaultReasoningEffort: string | null
}

/** The user's default wins only when the selected model actually offers it. */
export function sub2ApiEffectiveReasoningEffort(
  entry: Pick<Sub2ApiModelEntry, 'reasoningEfforts' | 'defaultReasoningEffort'>,
  settings: Pick<Sub2ApiSettings, 'defaultReasoningEffort'>,
): string | null {
  const configured = settings.defaultReasoningEffort
  return configured !== null && entry.reasoningEfforts.includes(configured) ? configured : entry.defaultReasoningEffort
}

const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192

const OPENAI_GPT6_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const OPENAI_GPT5_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

interface Sub2ApiKnownModelFacts {
  name: string
  vendor: string
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
  supportsAudio?: boolean
  reasoningEfforts: readonly string[]
  defaultReasoningEffort: string | null
}

/**
 * Metadata relay listings commonly omit. These are model facts, not availability
 * grants: a listed id still has to come from the deployment before it appears.
 */
const KNOWN_MODEL_FACTS: Readonly<Record<string, Sub2ApiKnownModelFacts>> = {
  'gpt-6.3-astra': { name: 'GPT-6.3 Astra', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, supportsAudio: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-6.2-astra': { name: 'GPT-6.2 Astra', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-6.2-sol': { name: 'GPT-6.2 Sol', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-6.1-sol': { name: 'GPT-6.1 Sol', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-6.1-terra': { name: 'GPT-6.1 Terra', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-6-astra': { name: 'GPT-6 Astra', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-6-sol': { name: 'GPT-6 Sol', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-6-luna': { name: 'GPT-6 Luna', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.6-sol': { name: 'GPT-5.6 Sol', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.6-terra': { name: 'GPT-5.6 Terra', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.6-luna': { name: 'GPT-5.6 Luna', vendor: 'openai', contextWindow: 1_050_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT6_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.5': { name: 'GPT-5.5', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT5_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.4': { name: 'GPT-5.4', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT5_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.4-mini': { name: 'GPT-5.4 Mini', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
  'gpt-5.3-codex': { name: 'GPT-5.3 Codex', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT5_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.3-codex-spark': { name: 'GPT-5.3 Codex Spark', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['high'], defaultReasoningEffort: 'high' },
  'gpt-5.2': { name: 'GPT-5.2', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT5_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.2-2025-12-11': { name: 'GPT-5.2 (2025-12-11)', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: OPENAI_GPT5_EFFORTS, defaultReasoningEffort: 'medium' },
  'gpt-5.2-chat-latest': { name: 'GPT-5.2 Chat Latest', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'gpt-5.2-pro': { name: 'GPT-5.2 Pro', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['high', 'xhigh'], defaultReasoningEffort: 'high' },
  'gpt-5.2-pro-2025-12-11': { name: 'GPT-5.2 Pro (2025-12-11)', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['high', 'xhigh'], defaultReasoningEffort: 'high' },
  'gpt-4o-audio-preview': { name: 'GPT-4o Audio Preview', vendor: 'openai', contextWindow: 128_000, maxOutputTokens: 16_384, supportsImages: false, reasoningEfforts: [], defaultReasoningEffort: null },
  'gpt-4o-realtime-preview': { name: 'GPT-4o Realtime Preview', vendor: 'openai', contextWindow: 128_000, maxOutputTokens: 16_384, supportsImages: false, reasoningEfforts: [], defaultReasoningEffort: null },
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash', vendor: 'deepseek', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high' },
  'deepseek-v4.1-flash-1214': { name: 'DeepSeek V4.1 Flash 1214', vendor: 'deepseek', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high' },
  'deepseek-v4-pro': { name: 'DeepSeek V4 Pro', vendor: 'deepseek', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: false, reasoningEfforts: ['high', 'max'], defaultReasoningEffort: 'high' },
  'claude-opus-5': { name: 'Claude Opus 5', vendor: 'anthropic', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'claude-sonnet-5': { name: 'Claude Sonnet 5', vendor: 'anthropic', contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'gemini-helium': { name: 'Gemini Helium', vendor: 'google', contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high' },
  'gemini-4-argon': { name: 'Gemini 4 Argon', vendor: 'google', contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'gemini-4-carbon': { name: 'Gemini 4 Carbon', vendor: 'google', contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'gemini-4-neon': { name: 'Gemini 4 Neon', vendor: 'google', contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'gemini-3.8-flash': { name: 'Gemini 3.8 Flash', vendor: 'google', contextWindow: 1_000_000, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'kimi-k3': { name: 'Kimi K3', vendor: 'moonshot', contextWindow: 1_000_000, maxOutputTokens: 131_072, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'kimi-k3.1-pro': { name: 'Kimi K3.1 Pro', vendor: 'moonshot', contextWindow: 1_000_000, maxOutputTokens: 131_072, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'glm-5.4': { name: 'GLM-5.4', vendor: 'zai', contextWindow: 1_000_000, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'glm-5.3': { name: 'GLM-5.3', vendor: 'zai', contextWindow: 1_000_000, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'qwen4-max': { name: 'Qwen4 Max', vendor: 'qwen', contextWindow: 1_000_000, maxOutputTokens: 262_144, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'grok-4.7': { name: 'Grok 4.7', vendor: 'xai', contextWindow: 500_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'minimax-m4': { name: 'MiniMax M4', vendor: 'minimax', contextWindow: 1_000_000, maxOutputTokens: 262_144, supportsImages: false, reasoningEfforts: [], defaultReasoningEffort: null },
  'mimo-v2.6-pro': { name: 'MiMo V2.6 Pro', vendor: 'xiaomi', contextWindow: 1_048_576, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
  'mimo-v2.6-flash': { name: 'MiMo V2.6 Flash', vendor: 'xiaomi', contextWindow: 1_048_576, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null },
}

const REASONING_EFFORT_IDS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function bareModelId(id: string): string {
  const slash = id.lastIndexOf('/')
  return (slash >= 0 ? id.slice(slash + 1) : id).trim().toLowerCase()
}

/** Only OpenAI-family models are known to accept a prompt cache key through Sub2API. */
export function isSub2ApiPromptCacheKeyModel(id: string): boolean {
  return /^(?:gpt(?:-|\d)|o[1-9](?:-|$)|codex|chatgpt)/i.test(bareModelId(id))
}

function knownModelFacts(id: string): Sub2ApiKnownModelFacts | undefined {
  return KNOWN_MODEL_FACTS[bareModelId(id)]
}

/** Route by the model the catalog actually serves, not by one account-wide listing shape. */
export function selectSub2ApiModelProtocol(id: string, vendor: string | null): Sub2ApiResolvedProtocol {
  const model = bareModelId(id)
  // A known model fact or a concrete non-OpenAI family is stronger evidence than
  // a gateway's vendor label, which some deployments copy from the group or default to openai.
  const knownVendor = knownModelFacts(id)?.vendor
  const normalizedVendor = (knownVendor ?? vendor)?.trim().toLowerCase() ?? ''
  if (/^claude(?:[-_.]|$)/.test(model)) return 'messages'
  if (/^(?:gpt(?:-|\d)|o[1-9](?:-|$)|codex|chatgpt)/.test(model)) return 'responses'
  if (/^deepseek(?:[-_.]|$)/.test(model)) return 'chat'
  if (normalizedVendor === 'anthropic') return 'messages'
  if (normalizedVendor === 'openai') return 'responses'
  return 'chat'
}

export function sub2ApiProtocolLabel(protocol: Sub2ApiResolvedProtocol): string {
  return protocol === 'responses' ? 'Responses'
    : protocol === 'messages' ? 'Claude Messages'
      : protocol === 'gemini' ? 'Gemini' : 'Chat Completions'
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}
function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}
function audioFlag(raw: Record<string, unknown>): boolean | null {
  if (raw.supports_audio === true || raw.supportsAudio === true) return true
  if (raw.supports_audio === false || raw.supportsAudio === false) return false
  const caps = isRecord(raw.capabilities) ? raw.capabilities : undefined
  if (caps?.audio_input === true || caps?.audioInput === true) return true
  if (caps?.audio_input === false || caps?.audioInput === false) return false
  const architecture = isRecord(raw.architecture) ? raw.architecture : undefined
  const inputs = Array.isArray(architecture?.input_modalities) ? architecture.input_modalities
    : Array.isArray(raw.input_modalities) ? raw.input_modalities
      : isRecord(raw.modalities) && Array.isArray(raw.modalities.input) ? raw.modalities.input : []
  if (inputs.length === 0) return null
  return inputs.some(item => typeof item === 'string' && (item === 'audio' || item.startsWith('audio/')))
}

function imageFlag(raw: Record<string, unknown>): boolean | null {
  if (raw.supports_images === true || raw.supportsImages === true) return true
  if (raw.supports_images === false || raw.supportsImages === false) return false
  const caps = isRecord(raw.capabilities) ? raw.capabilities : undefined
  if (caps?.vision === true || caps?.image_input === true || caps?.supports_vision === true) return true
  if (caps?.vision === false || caps?.image_input === false || caps?.supports_vision === false) return false
  const architecture = isRecord(raw.architecture) ? raw.architecture : undefined
  const inputs = Array.isArray(architecture?.input_modalities) ? architecture.input_modalities
    : Array.isArray(raw.input_modalities) ? raw.input_modalities
      : isRecord(raw.modalities) && Array.isArray(raw.modalities.input) ? raw.modalities.input : []
  if (inputs.length === 0) return null
  return inputs.some(item => typeof item === 'string' && (item === 'image' || item.startsWith('image/')))
}

function declaredReasoningEfforts(raw: Record<string, unknown>): string[] | null {
  for (const key of ['reasoning_efforts', 'reasoningEfforts', 'supported_reasoning_efforts', 'supportedReasoningEfforts']) {
    const value = raw[key]
    if (!Array.isArray(value)) continue
    return [...new Set(value.filter((item): item is string => typeof item === 'string' && REASONING_EFFORT_IDS.has(item.trim())).map(item => item.trim()))]
  }
  return null
}

function reasoningFor(
  raw: Record<string, unknown>,
  known: Sub2ApiKnownModelFacts | undefined,
): { reasoningEfforts: string[]; defaultReasoningEffort: string | null } {
  const declared = declaredReasoningEfforts(raw)
  const reasoningEfforts = declared ?? (known === undefined ? [] : [...known.reasoningEfforts])
  const requestedDefault = text(raw.default_reasoning_effort) ?? text(raw.defaultReasoningEffort)
  const fallbackDefault = known?.defaultReasoningEffort ?? null
  const defaultReasoningEffort = requestedDefault !== null && reasoningEfforts.includes(requestedDefault)
    ? requestedDefault
    : fallbackDefault !== null && reasoningEfforts.includes(fallbackDefault) ? fallbackDefault : null
  return { reasoningEfforts, defaultReasoningEffort }
}

/** Parse every listing shape Sub2API deployments use for `/v1/models`: OpenAI (`data[].id`), Anthropic
 * (`data[].id` + `display_name`) and Gemini (`models[].name = "models/..."`). Listing metadata wins;
 * exact known ids may fill fields the relay omitted, while unknown ids stay conservative. */
export function parseSub2ApiModelListing(payload: unknown): Sub2ApiModelEntry[] {
  if (!isRecord(payload)) return []
  const rawEntries = Array.isArray(payload.data) ? payload.data
    : Array.isArray(payload.models) ? payload.models : []
  const entries: Sub2ApiModelEntry[] = []
  const seen = new Set<string>()
  for (const raw of rawEntries) {
    if (!isRecord(raw)) continue
    const rawId = text(raw.id) ?? text(raw.model) ?? text(raw.name)
    if (rawId === null) continue
    const id = rawId.startsWith('models/') ? rawId.slice('models/'.length) : rawId
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const display = text(raw.display_name) ?? text(raw.displayName)
    const known = knownModelFacts(id)
    const owned = text(raw.owned_by) ?? text(raw.ownedBy) ?? text(raw.vendor)
    const slash = id.indexOf('/')
    const vendor = owned ?? (slash > 0 ? id.slice(0, slash) : null) ?? known?.vendor ?? null
    // GPT routes expose the Codex-scale window rather than the relay's advertised total;
    // a stored setting override still wins later in the settings layer.
    const contextWindow = openAiGptContextWindow(id) ?? positiveInt(raw.context_window) ?? positiveInt(raw.context_length)
      ?? positiveInt(raw.max_context_window) ?? positiveInt(raw.inputTokenLimit) ?? known?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
    const maxOutputTokens = positiveInt(raw.max_output_tokens) ?? positiveInt(raw.max_tokens)
      ?? positiveInt(raw.outputTokenLimit) ?? known?.maxOutputTokens ?? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, contextWindow)
    const image = imageFlag(raw)
    const audio = audioFlag(raw)
    entries.push({
      id,
      name: display !== null && display !== id ? display : known?.name ?? id,
      vendor,
      protocol: selectSub2ApiModelProtocol(id, vendor),
      contextWindow,
      maxOutputTokens,
      supportsImages: image ?? known?.supportsImages ?? false,
      ...(audio === true || (audio === null && known?.supportsAudio === true) ? { supportsAudio: true } : {}),
      ...reasoningFor(raw, known),
    })
  }
  return entries
}

export function persistedSub2ApiModelEntries(entries: readonly Sub2ApiModelEntry[]): Sub2ApiModelEntry[] {
  return entries.map(entry => ({ ...entry, reasoningEfforts: [...entry.reasoningEfforts] }))
}

export function parsePersistedSub2ApiModelEntries(value: unknown): Sub2ApiModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: Sub2ApiModelEntry[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const id = text(raw.id)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    const known = knownModelFacts(id)
    const contextWindow = openAiGptContextWindow(id) ?? positiveInt(raw.contextWindow) ?? known?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
    const declaredEfforts = declaredReasoningEfforts(raw)
    const reasoningEfforts = declaredEfforts ?? (known === undefined ? [] : [...known.reasoningEfforts])
    const requestedDefault = text(raw.defaultReasoningEffort) ?? text(raw.default_reasoning_effort)
    const defaultReasoningEffort = requestedDefault !== null && reasoningEfforts.includes(requestedDefault)
      ? requestedDefault
      : known?.defaultReasoningEffort !== undefined && known.defaultReasoningEffort !== null && reasoningEfforts.includes(known.defaultReasoningEffort)
        ? known.defaultReasoningEffort : null
    entries.push({
      id,
      name: text(raw.name) ?? known?.name ?? id,
      vendor: text(raw.vendor) ?? known?.vendor ?? null,
      // Recompute local routing on upgrade instead of freezing a stale listing shape.
      protocol: selectSub2ApiModelProtocol(id, text(raw.vendor) ?? known?.vendor ?? null),
      contextWindow,
      maxOutputTokens: positiveInt(raw.maxOutputTokens) ?? known?.maxOutputTokens ?? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, contextWindow),
      supportsImages: typeof raw.supportsImages === 'boolean' ? raw.supportsImages : known?.supportsImages ?? false,
      ...(raw.supportsAudio === true || (raw.supportsAudio === undefined && known?.supportsAudio === true) ? { supportsAudio: true } : {}),
      reasoningEfforts,
      defaultReasoningEffort,
    })
  }
  return entries
}

export function resolveSub2ApiModel(entries: readonly Sub2ApiModelEntry[], id: string): Sub2ApiModelEntry | undefined {
  return entries.find(candidate => candidate.id === id)
}

function capacityLabel(tokens: number): string {
  return tokens >= 1_000_000 ? Math.round(tokens / 100_000) / 10 + 'M' : Math.round(tokens / 1000) + 'K'
}

export function sub2ApiModelOptions(entries: readonly Sub2ApiModelEntry[], settings: Sub2ApiSettings): Sub2ApiModelDto[] {
  return entries.map(entry => {
    const contextWindow = settings.contextWindowOverrides[entry.id] ?? entry.contextWindow
    // The catalog describes each model's native route; line/account pins are shown
    // separately and must not masquerade as the model's own protocol here.
    const protocol = entry.protocol
    // The checklist already groups by vendor; repeating it in every row is the
    // duplicate fact the UI discipline forbids.
    const modalities = ['text', ...(entry.supportsImages ? ['image'] : []), ...(entry.supportsAudio && protocol === 'responses' ? ['audio'] : [])].join('+')
    const hint = [capacityLabel(contextWindow), modalities, entry.reasoningEfforts.length > 0 ? 'reasoning' : '', sub2ApiProtocolLabel(protocol)].filter(Boolean).join(' · ')
    return {
      id: entry.id,
      name: entry.name,
      protocol,
      hint,
      enabled: settings.enabledModelIds === null || settings.enabledModelIds.includes(entry.id),
      contextWindow,
      defaultContextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      supportsImages: entry.supportsImages,
      reasoningEfforts: [...entry.reasoningEfforts],
      defaultReasoningEffort: entry.defaultReasoningEffort,
      vendor: entry.vendor,
    }
  })
}

export class Sub2ApiCatalogManager {
  private scope = ''
  private entries: Sub2ApiModelEntry[] = []
  private fetchedAt = 0
  private rehydrated = false
  private state: Sub2ApiCatalogDto['state'] = 'idle'
  private error: string | null = null
  private inFlight: Promise<Sub2ApiModelEntry[]> | null = null
  private readonly ttlMs: number

  constructor(ttlMs = 5 * 60_000) { this.ttlMs = ttlMs }

  snapshot(): { entries: readonly Sub2ApiModelEntry[]; fetchedAt: number; scope: string } {
    return { entries: this.entries, fetchedAt: this.fetchedAt, scope: this.scope }
  }

  dto(): Sub2ApiCatalogDto {
    return { state: this.state, fetchedAt: this.fetchedAt > 0 ? this.fetchedAt : null, error: this.error, count: this.entries.length }
  }

  fingerprint(): string {
    return this.entries.map(entry => entry.id).join('\0')
  }

  reset(): void {
    this.entries = []
    this.fetchedAt = 0
    this.rehydrated = false
    this.scope = ''
    this.state = 'idle'
    this.error = null
  }

  async restore(scope: string): Promise<readonly Sub2ApiModelEntry[]> {
    await this.rehydrate(scope)
    return this.entries
  }

  private async rehydrate(scope: string): Promise<void> {
    if (this.rehydrated && this.scope === scope) return
    this.scope = scope
    this.rehydrated = true
    this.entries = []
    this.fetchedAt = 0
    this.state = 'idle'
    this.error = null
    await rehydrateCatalogCache(catalogSnapshotName('sub2api', scope), parsePersistedSub2ApiModelEntries, (fetchedAt, models) => {
      this.entries = models
      this.fetchedAt = fetchedAt
      this.state = 'stale'
    }, this.fetchedAt)
  }

  async warm(target: { accountId: string; baseUrl: string; apiKey: string }, fetchFn: typeof fetch = fetch): Promise<readonly Sub2ApiModelEntry[]> {
    await this.rehydrate(target.accountId)
    if (this.entries.length > 0) {
      if (Date.now() - this.fetchedAt < this.ttlMs) return this.entries
      this.startRefresh(target, fetchFn)
      return this.entries
    }
    return this.refresh(target, fetchFn)
  }

  startRefresh(target: { accountId: string; baseUrl: string; apiKey: string }, fetchFn: typeof fetch = fetch): void {
    void this.refresh(target, fetchFn).catch(() => undefined)
  }

  /** Refresh behind a status answer only when the cached listing is missing or stale. */
  startWarm(target: { accountId: string; baseUrl: string; apiKey: string }, fetchFn: typeof fetch = fetch): void {
    if (this.scope !== target.accountId) { void this.warm(target, fetchFn).catch(() => undefined); return }
    if (this.entries.length > 0 && Date.now() - this.fetchedAt < this.ttlMs) return
    this.startRefresh(target, fetchFn)
  }

  async refresh(target: { accountId: string; baseUrl: string; apiKey: string }, fetchFn: typeof fetch = fetch): Promise<Sub2ApiModelEntry[]> {
    if (this.inFlight !== null && this.scope === target.accountId) return this.inFlight
    if (this.inFlight !== null) await this.inFlight.catch(() => undefined)
    const scope = target.accountId
    this.scope = scope
    this.rehydrated = true
    this.inFlight = (async () => {
      try {
        const payload = await fetchSub2ApiModels(target.baseUrl, target.apiKey, fetchFn)
        const entries = parseSub2ApiModelListing(payload)
        if (entries.length === 0) throw new Error('Sub2API returned no usable models for this key')
        const fetchedAt = Date.now()
        void writeCatalogSnapshot(catalogSnapshotName('sub2api', scope), persistedSub2ApiModelEntries(entries), fetchedAt)
        if (this.scope !== scope) return entries
        this.entries = entries
        this.fetchedAt = fetchedAt
        this.state = 'ready'
        this.error = null
        return entries
      } catch (error) {
        if (this.scope === scope) {
          this.state = this.entries.length > 0 ? 'stale' : 'error'
          this.error = error instanceof Error ? error.message : String(error)
        }
        throw error
      }
    })()
    return this.inFlight.finally(() => { this.inFlight = null })
  }
}

export { catalogSnapshotPath }
