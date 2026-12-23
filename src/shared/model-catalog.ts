import type { CodexOutputVerbosity } from './contracts.ts'
import { PERSISTENT_REASONING_EFFORT, withPersistentReasoningEffort } from './persistent-mode.ts'

export type CodexModelModality = 'text' | 'image' | 'audio'

export const GPT_56_MAX_CONTEXT_WINDOW = 1_000_000
// Codex subscription limits from the model catalog; the public API advertises 1.05M for these families.
export const GPT_6_MAX_CONTEXT_WINDOW = 872_000
/** Default context for GPT-6 models other than the 500K GPT-6.1 Terra entry. */
export const GPT_6_DEFAULT_CONTEXT_WINDOW = 272_000
/** GPT-6 family output cap declared by the vendor as 128K. */
export const GPT_6_MAX_TOKENS = 128_000
/** Output cap for models predating GPT-6. */
export const CODEX_DEFAULT_MAX_TOKENS = 32_768

/**
 * Wire protocol fact, separate from account entitlement: the request builder
 * needs it per attempt, not per picker row.
 */
export interface CodexWireCapabilities {
  useResponsesLite: boolean
  contextWindow?: number | null
  autoCompactTokenLimit?: number | null
  /** Opaque compatibility key for native checkpoints. */
  compHash?: string | null
}

export interface CodexModelCatalogEntry {
  id: string
  name: string
  contextWindow: number
  inputModalities: readonly CodexModelModality[]
  defaultReasoningEffort: string
  reasoningProfile: 'standard' | 'gpt-5.6' | 'gpt-6'
  supportsReasoningSummary: boolean
  /**
   * Official Codex gates verbosity on catalog `support_verbosity`; absent means
   * not established, so this line never invents the field.
   */
  supportsOutputVerbosity?: boolean
  /**
   * Official client sends `low` when the user chooses none; omitting the field
   * would get the server's medium fallback.
   */
  defaultOutputVerbosity?: CodexOutputVerbosity
  maxTokens?: number
  fallbackModelId?: string
  /**
   * Lite is a different request shape (tools inside `input`, Lite header, full
   * conversation context), not another endpoint. Absent means not established:
   * sending the Lite body to a non-Lite model fails.
   */
  useResponsesLite?: boolean
  /**
   * The official catalog lists the Codex `ultra` level for this model: maximum
   * reasoning with proactive delegation to sub-agents. Absent means not listed.
   */
  supportsUltra?: boolean
  /** The level `ultra` sends on the wire; absent falls back to `max`. */
  multiAgentReasoningEffort?: 'xhigh' | 'max'
  /** OpenAI documents video understanding (`video_read`) for this model. */
  supportsVideoRead?: boolean
}

export const CODEX_MODEL_CATALOG = [
  {
    id: 'gpt-6.3-astra',
    name: '6.3 Astra',
    contextWindow: 500_000,
    // The official client's bundled catalog lists audio for this model only.
    inputModalities: ['text', 'image', 'audio'],
    defaultReasoningEffort: 'low',
    reasoningProfile: 'gpt-6',
    supportsReasoningSummary: true,
    maxTokens: GPT_6_MAX_TOKENS,
    fallbackModelId: 'gpt-6.2-astra',
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
    multiAgentReasoningEffort: 'xhigh',
    supportsVideoRead: true,
  },
  {
    id: 'gpt-5.6-sol',
    name: '5.6 Sol',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'low',
    reasoningProfile: 'gpt-5.6',
    supportsReasoningSummary: true,
    fallbackModelId: 'gpt-5.6-terra',
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
  },
  {
    id: 'gpt-6-astra',
    name: '6 Astra',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'low',
    reasoningProfile: 'gpt-6',
    supportsReasoningSummary: true,
    maxTokens: GPT_6_MAX_TOKENS,
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
    multiAgentReasoningEffort: 'xhigh',
  },
  {
    id: 'gpt-6.1-sol',
    name: '6.1 Sol',
    contextWindow: 500_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'low',
    reasoningProfile: 'gpt-6',
    supportsReasoningSummary: true,
    maxTokens: GPT_6_MAX_TOKENS,
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
    multiAgentReasoningEffort: 'xhigh',
  },
  {
    id: 'gpt-6.1-terra',
    name: '6.1 Terra',
    contextWindow: 500_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'low',
    reasoningProfile: 'gpt-6',
    supportsReasoningSummary: true,
    maxTokens: GPT_6_MAX_TOKENS,
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
    multiAgentReasoningEffort: 'xhigh',
  },
  {
    id: 'gpt-6-sol',
    name: '6 Sol',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'medium',
    reasoningProfile: 'gpt-6',
    supportsReasoningSummary: true,
    maxTokens: GPT_6_MAX_TOKENS,
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
  },
  {
    id: 'gpt-6-luna',
    name: '6 Luna',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'medium',
    reasoningProfile: 'gpt-6',
    supportsReasoningSummary: true,
    maxTokens: GPT_6_MAX_TOKENS,
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
  },
  {
    id: 'gpt-5.6-terra',
    name: '5.6 Terra',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'medium',
    reasoningProfile: 'gpt-5.6',
    supportsReasoningSummary: true,
    fallbackModelId: 'gpt-5.5',
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
  },
  {
    id: 'gpt-5.6-luna',
    name: '5.6 Luna',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'medium',
    reasoningProfile: 'gpt-5.6',
    supportsReasoningSummary: true,
    fallbackModelId: 'gpt-5.5',
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
  },
  {
    id: 'gpt-5.5',
    name: '5.5',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'medium',
    reasoningProfile: 'standard',
    supportsReasoningSummary: true,
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
  },
  {
    id: 'gpt-5.4',
    name: '5.4',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'none',
    reasoningProfile: 'standard',
    supportsReasoningSummary: true,
    fallbackModelId: 'gpt-5.4-mini',
  },
  {
    id: 'gpt-5.4-mini',
    name: '5.4 Mini',
    contextWindow: 272_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'none',
    reasoningProfile: 'standard',
    supportsReasoningSummary: true,
  },
  {
    id: 'gpt-5.3-codex-spark',
    name: '5.3 Codex Spark',
    contextWindow: 258_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'high',
    reasoningProfile: 'standard',
    supportsReasoningSummary: false,
  },
  // Source: official Codex catalog (asOf 2026-11-18): Astra 272K / Sol 500K
  // default context (872K max), low reasoning, Responses Lite, verbosity, text+image.
  // The catalog's `ultra` orchestration tier is not exposed here.
  {
    id: 'gpt-6.2-astra',
    name: '6.2 Astra',
    contextWindow: 500_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'low',
    reasoningProfile: 'gpt-6',
    supportsReasoningSummary: true,
    maxTokens: GPT_6_MAX_TOKENS,
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
    multiAgentReasoningEffort: 'xhigh',
  },
  {
    id: 'gpt-6.2-sol',
    name: '6.2 Sol',
    contextWindow: 500_000,
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'low',
    reasoningProfile: 'gpt-6',
    supportsReasoningSummary: true,
    maxTokens: GPT_6_MAX_TOKENS,
    supportsOutputVerbosity: true,
    defaultOutputVerbosity: 'low',
    useResponsesLite: true,
    supportsUltra: true,
    multiAgentReasoningEffort: 'xhigh',
  },
] as const satisfies readonly CodexModelCatalogEntry[]

export type CodexModelId = typeof CODEX_MODEL_CATALOG[number]['id']

export const DEFAULT_VISIBLE_CODEX_MODEL_IDS = [
  'gpt-6.3-astra',
  'gpt-6-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
] as const satisfies readonly CodexModelId[]

export const DEFAULT_CODEX_MODEL = CODEX_MODEL_CATALOG[0]

export const STANDARD_REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh'] as const
export const GPT_56_REASONING_EFFORTS = [...STANDARD_REASONING_EFFORTS, 'max'] as const
export const GPT_6_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
/** Codex's Ultra level: a mode the official client resolves to a real effort plus a delegation hint. */
export const ULTRA_REASONING_EFFORT = 'ultra' as const
export type CodexReasoningEffort =
  | typeof GPT_56_REASONING_EFFORTS[number]
  | typeof PERSISTENT_REASONING_EFFORT
  | typeof ULTRA_REASONING_EFFORT

export function reasoningEffortsForModel(model: string): readonly CodexReasoningEffort[] {
  const profile = resolveCodexCatalogEntry(model).reasoningProfile
  const efforts = profile === 'gpt-6'
    ? GPT_6_REASONING_EFFORTS
    : profile === 'gpt-5.6'
      ? GPT_56_REASONING_EFFORTS
      : STANDARD_REASONING_EFFORTS
  return withPersistentReasoningEffort(model, efforts) as readonly CodexReasoningEffort[]
}

export function isCodexReasoningEffort(value: unknown): value is CodexReasoningEffort {
  return value === PERSISTENT_REASONING_EFFORT
    || value === ULTRA_REASONING_EFFORT
    || (typeof value === 'string' && GPT_56_REASONING_EFFORTS.some((effort) => effort === value))
}

/** Whether the shipped table lists Ultra for this exact id; an unknown id never inherits it. */
export function codexModelSupportsUltra(model: string): boolean {
  const entry: CodexModelCatalogEntry | undefined = CODEX_MODEL_CATALOG.find((candidate) => candidate.id === model)
  return entry?.supportsUltra === true
}

/**
 * The effort Ultra sends, as the official client resolves it: the model's
 * multi-agent level when it is an ordinary level the model accepts, otherwise
 * `max` when accepted, otherwise the strongest other level.
 */
export function codexUltraWireEffort(model: string, levels: readonly string[], stated?: string | null): string {
  const ordinary = levels.filter((level) => level !== ULTRA_REASONING_EFFORT && level !== PERSISTENT_REASONING_EFFORT)
  const preferred = stated ?? (CODEX_MODEL_CATALOG.find((candidate) => candidate.id === model) as CodexModelCatalogEntry | undefined)?.multiAgentReasoningEffort
  if (preferred !== undefined && preferred !== null && ordinary.includes(preferred)) return preferred
  if (ordinary.includes('max')) return 'max'
  return ordinary.at(-1) ?? 'medium'
}

/** Ultra sits after the ordinary ladder and before Persistent, as in the official picker. */
export function withUltraReasoningEffort(efforts: readonly string[]): readonly string[] {
  if (efforts.includes(ULTRA_REASONING_EFFORT)) return efforts
  const at = efforts.indexOf(PERSISTENT_REASONING_EFFORT)
  return at < 0 ? [...efforts, ULTRA_REASONING_EFFORT] : [...efforts.slice(0, at), ULTRA_REASONING_EFFORT, ...efforts.slice(at)]
}

export function modelSupportsReasoningEffort(model: string, effort: unknown): effort is CodexReasoningEffort {
  return isCodexReasoningEffort(effort) && reasoningEffortsForModel(model).some((candidate) => candidate === effort)
}

export function isCodexModelId(model: unknown): model is CodexModelId {
  return typeof model === 'string' && CODEX_MODEL_CATALOG.some((entry) => entry.id === model)
}

/**
 * Codex caps GPT-6 at 872K and older models at 1M; a catalog default is a
 * starting point, not a ceiling.
 */
export function contextWindowLimitForModel(model: CodexModelId): number {
  return resolveCodexCatalogEntry(model).reasoningProfile === 'gpt-6'
    ? GPT_6_MAX_CONTEXT_WINDOW
    : GPT_56_MAX_CONTEXT_WINDOW
}

export function resolveCodexCatalogEntry(model: string): CodexModelCatalogEntry {
  return CODEX_MODEL_CATALOG.find((entry) => entry.id === model) ?? DEFAULT_CODEX_MODEL
}

/** Every Codex model, including live or unknown ids, advertises image input; upstream owns acceptance. */
export function codexModelSupportsImageInput(_model: string): boolean {
  return true
}

/**
 * What the shipped table states for this id. An id it never heard of keeps the
 * default entry's text and image answer, but never inherits audio: audio is
 * stated per model, and guessing it would send recordings to a model that
 * cannot hear them.
 */
export function codexShippedInputModalities(model: string): readonly CodexModelModality[] {
  const entry: CodexModelCatalogEntry | undefined = CODEX_MODEL_CATALOG.find((candidate) => candidate.id === model)
  if (entry !== undefined) return entry.inputModalities
  return (DEFAULT_CODEX_MODEL as CodexModelCatalogEntry).inputModalities.filter((modality) => modality !== 'audio')
}

export function codexModelSupportsAudioInput(model: string): boolean {
  return codexShippedInputModalities(model).includes('audio')
}

/** Video understanding is documented per model; an unknown id never inherits it. */
export function codexModelSupportsVideoRead(model: string): boolean {
  const normalized = model.trim().toLowerCase()
  const slash = normalized.lastIndexOf('/')
  const id = slash >= 0 ? normalized.slice(slash + 1) : normalized
  const entry: CodexModelCatalogEntry | undefined = CODEX_MODEL_CATALOG.find((candidate) => candidate.id === id)
  return entry?.supportsVideoRead === true
}

export function codexModelSupportsReasoningSummary(model: string): boolean {
  return resolveCodexCatalogEntry(model).supportsReasoningSummary
}

/** An id this table never heard of is not Lite; silence is not evidence. */
export function codexModelUsesResponsesLite(model: string): boolean {
  return codexCatalogEntryById(model)?.useResponsesLite === true
}

/**
 * Unknown ids stay unknown here, unlike `resolveCodexCatalogEntry`'s default:
 * a wire field must not be invented from silence.
 */
function codexCatalogEntryById(model: string): CodexModelCatalogEntry | undefined {
  return CODEX_MODEL_CATALOG.find((entry) => entry.id === model)
}

/** "Follow the provider" means the catalog's declared `low`, not the server's medium fallback. */
export function codexDefaultOutputVerbosity(model: string): CodexOutputVerbosity | undefined {
  const entry = codexCatalogEntryById(model)
  if (entry?.supportsOutputVerbosity !== true) return undefined
  return entry.defaultOutputVerbosity ?? 'low'
}

/**
 * Not a request field: the subscription endpoint rejects `max_output_tokens`.
 * The value only seeds DSH's local completion reservation for compaction.
 */
export function codexModelMaxTokens(model: string): number {
  return resolveCodexCatalogEntry(model).maxTokens ?? CODEX_DEFAULT_MAX_TOKENS
}

/**
 * GPT-6 dropped `none`/`minimal`; older sessions still sending one are mapped
 * to `low` instead of rejected.
 */
export function codexWireReasoningEffort(model: string, effort: string): string {
  if (resolveCodexCatalogEntry(model).reasoningProfile !== 'gpt-6') return effort
  return effort === 'none' || effort === 'minimal' ? 'low' : effort
}

export function resolveCodexFallbackModel(model: string): CodexModelCatalogEntry | undefined {
  const entry = resolveCodexCatalogEntry(model)
  if (!entry.fallbackModelId) return undefined
  return CODEX_MODEL_CATALOG.find((cand) => cand.id === entry.fallbackModelId)
}
