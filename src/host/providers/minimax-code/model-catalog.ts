
import type {
  MinimaxCodeModelOption,
  MinimaxCodeReasoningEffort,
  MinimaxCodeThinkingModeDto,
} from '../../../shared/minimax-code-contracts.ts'
import { DEFAULT_CONTEXT_WINDOW } from './types.ts'
import { maxOutputTokensFor } from './mapper.ts'

/**
 * Thinking behavior: always on without levels, toggleable, or forced on with selectable effort.
 */
export type MinimaxCodeThinkingMode = 'always-on' | 'toggle' | 'forced-effort'

/** One model the MiniMax Code subscription serves. */
export interface MinimaxCodeCatalogModel {
  /** Exact model id to put on the wire. */
  id: string
  /** Display name shown in the picker. */
  name: string
  /** Context window the account is entitled to by default. */
  contextWindow: number
  /** Larger window the model can reach, when one is offered as an option. */
  optionalContextWindow: number | null
  /** Output cap the model accepts. */
  maxTokens: number
  /** Recommended request default when the caller states none; defaults to maxTokens. */
  defaultMaxTokens?: number
  /**
   * Input modalities this route can actually encode; capabilities here drive prompt admission and picker behavior.
   * Video is accepted inline under the body budget or uploaded and referenced via the Files API.
   */
  inputModalities: readonly ('text' | 'image' | 'video')[]
  /** How thinking behaves on this model. */
  thinking: MinimaxCodeThinkingMode
  /**
   * Whether explicit `cache_control` breakpoints are documented for this model.
   * False means the service caches automatically and the mapper must not mark.
   */
  supportsExplicitCache?: boolean
  /**
   * Levels the model accepts, escalating; a single `default` means no selectable level.
   */
  reasoningEfforts: readonly MinimaxCodeReasoningEffort[]
  /**
   * Level used when the conversation picks none; null when the model has no selectable level.
   */
  defaultReasoningEffort: MinimaxCodeReasoningEffort | null
  /**
   * Upload-path attachment ceiling from the Files API capability block, not an inline-image limit.
   * Inline images are bounded by request size; a live probe accepted 48 on M3. The M3 value 9 still needs an upload probe.
   */
  maxAttachments: number | null
  /** Largest single image the model accepts, in bytes. */
  maxImageBytes: number | null
  /** Largest single video the model accepts, in bytes. */
  maxVideoBytes: number | null
  /**
   * Whether this route implements the Files API: upload, 12-hour id TTL and per-account isolation, but no deletion route.
   */
  filesApiDocumented: boolean
  /** One-line description, from the model table. */
  description: string
}

/**
 * The six shipped model ids; M3 is the measured baseline, M4 the current flagship,
 * and DeepSeek-Flash is MiniMax's self-hosted DeepSeek V4.1 Flash offering on M Plan.
 */
export const MINIMAX_CODE_MODELS: readonly MinimaxCodeCatalogModel[] = [
  {
    id: 'MiniMax-M2.7',
    name: 'MiniMax M2.7',
    contextWindow: 200_000,
    optionalContextWindow: null,
    maxTokens: 128_000,
    inputModalities: ['text'],
    thinking: 'always-on',
    // No level at all: the upstream catalog lists `reasoning_options: []` for the
    // M2.7 family, and the endpoint has no field to set. An always-on model
    // publishes no levels rather than a fake one.
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    maxAttachments: null,
    maxImageBytes: null,
    maxVideoBytes: null,
    filesApiDocumented: false,
    description: 'Thinking is always on and has no selectable level. Text input only.',
  },
  {
    id: 'MiniMax-M2.7-highspeed',
    name: 'MiniMax M2.7 HighSpeed',
    contextWindow: 200_000,
    optionalContextWindow: null,
    maxTokens: 128_000,
    inputModalities: ['text'],
    thinking: 'always-on',
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    maxAttachments: null,
    maxImageBytes: null,
    maxVideoBytes: null,
    filesApiDocumented: false,
    description: 'The high-speed M2.7. Thinking is always on with no selectable level. Text input only.',
  },
  {
    id: 'MiniMax-M3',
    name: 'MiniMax M3',
    contextWindow: 512_000,
    optionalContextWindow: 1_000_000,
    // Measured output ceiling 524288; 128000 is the conservative request default, not a service limit.
    maxTokens: 128_000,
    inputModalities: ['text', 'image', 'video'],
    thinking: 'toggle',
    // M3 measured to honor effort (about 3x thinking and 4x latency from low to max); no default is sent when none is chosen.
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: null,
    supportsExplicitCache: false,
    // Upload attachment count inherited as 9; current docs say 4, but only an upload probe can settle it. Do not "fix" from docs.
    // An unroutable id is silently replaced by M3, so the stream model header is the only delisting signal.
    maxAttachments: 9,
    maxImageBytes: 10 * 1024 * 1024,
    maxVideoBytes: 50 * 1024 * 1024,
    filesApiDocumented: true,
    description: 'Flagship subscription model. Thinking is on by default and can be disabled. Accepts text, image and video; up to 9 attachments, 10MB per image and 50MB per video.',
  },
  {
    id: 'MiniMax-M3.1-Flash',
    name: 'MiniMax M3.1 Flash',
    contextWindow: 512_000,
    optionalContextWindow: 1_000_000,
    maxTokens: 128_000,
    inputModalities: ['text', 'image', 'video'],
    thinking: 'forced-effort',
    // No `default` effort: it was never a wire value or a level; omitted means the server default, so no output_config is sent.
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: null,
    supportsExplicitCache: false,
    maxAttachments: 4,
    maxImageBytes: 10 * 1024 * 1024,
    maxVideoBytes: 50 * 1024 * 1024,
    filesApiDocumented: true,
    // Measured on the GA id: forced thinking, effort changes thinking tokens, inline image accepted. Output and attachment caps are inherited.
    description: 'Flash model with a 1M context window. Thinking is forced on with a selectable effort level. Accepts up to 4 attachments.',
  },
  {
    id: 'MiniMax-M4',
    name: 'MiniMax M4',
    // M4: 1M context, 262144 output ceiling, 131072 recommended request default.
    contextWindow: 512_000,
    optionalContextWindow: 1_000_000,
    maxTokens: 262_144,
    defaultMaxTokens: 131_072,
    // Official M4 coding-tool configs declare text, image and video input.
    inputModalities: ['text', 'image', 'video'],
    thinking: 'forced-effort',
    // MiniMax publishes these five levels. Omitting output_config.effort means
    // max server-side, so the null default keeps an untouched turn field-free
    // while the service still applies its documented max default.
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: null,
    // M4 uses automatic prompt caching. No cache_control breakpoint is
    // documented for this model, so the mapper leaves them off.
    supportsExplicitCache: false,
    // M4's current docs state neither a per-model attachment count nor a Files
    // API bound. Leave the fields unknown rather than inherit M3.1's numbers.
    maxAttachments: null,
    maxImageBytes: null,
    maxVideoBytes: null,
    filesApiDocumented: false,
    description: '2.74T-parameter MoE flagship with 66B active parameters, MSA2 and a 1M-token context window. Thinking is always on with a selectable effort level. Accepts text, image and video input.',
  },
  {
    id: 'DeepSeek-Flash',
    name: 'DeepSeek V4.1 Flash',
    // MiniMax M Plan lists the self-hosted DeepSeek V4.1 Flash 1214 with a 1M-token window.
    contextWindow: 1_000_000,
    optionalContextWindow: null,
    maxTokens: 393_216,
    // The M Plan catalog declares text and image input, not video.
    inputModalities: ['text', 'image'],
    thinking: 'toggle',
    // DeepSeek exposes an off switch plus low, high and max effort; an omitted level stays field-free.
    reasoningEfforts: ['low', 'high', 'max'],
    defaultReasoningEffort: null,
    // DeepSeek uses automatic prompt caching; no explicit cache_control contract is documented on this route.
    supportsExplicitCache: false,
    // No per-model attachment count or Files API contract is published for this offering; do not inherit MiniMax quotas.
    maxAttachments: null,
    maxImageBytes: null,
    maxVideoBytes: null,
    filesApiDocumented: false,
    description: 'DeepSeek V4.1 Flash served through MiniMax M Plan with a 1M-token context window. Thinking can be disabled and supports low, high or max effort. Accepts text and image input.',
  },
]

const BY_ID = new Map(MINIMAX_CODE_MODELS.map((model) => [model.id, model]))

/**
 * Retired ids mapped one-way to their replacement so saved selections still resolve to the same model.
 */
const RENAMED_MODEL_IDS: Readonly<Record<string, string>> = {
  'MiniMax-M3.1-Flash-Preview': 'MiniMax-M3.1-Flash',
}

/**
 * Resolve the catalog entry for a retired id while leaving the wire id unchanged, preserving replay signatures.
 */
export function resolveMinimaxCodeModelId(modelId: string): string {
  const trimmed = modelId.trim()
  return RENAMED_MODEL_IDS[trimmed] ?? trimmed
}

/** The retired ids that now name one model. */
function retiredIdsFor(modelId: string): string[] {
  return Object.keys(RENAMED_MODEL_IDS).filter((retired) => RENAMED_MODEL_IDS[retired] === modelId)
}

/** Registry entry for one model id, or undefined when the id is unknown. */
export function minimaxCodeModelDef(modelId: string): MinimaxCodeCatalogModel | undefined {
  return BY_ID.get(resolveMinimaxCodeModelId(modelId))
}

/**
 * Membership includes retired ids because they still name a served model.
 */
export function isMinimaxCodeModelId(value: unknown): boolean {
  return typeof value === 'string' && BY_ID.has(resolveMinimaxCodeModelId(value))
}

/** Display name for one model id, falling back to the raw id so nothing is hidden. */
export function minimaxCodeModelName(modelId: string): string {
  return BY_ID.get(resolveMinimaxCodeModelId(modelId))?.name ?? modelId
}

/** Every model id the picker offers, in catalog order. */
export function minimaxCodeModelIds(): string[] {
  return MINIMAX_CODE_MODELS.map((model) => model.id)
}

/**
 * Recognize the legacy "none-thinking" spelling as thinking off.
 */
export function isThinkingDisabledEffort(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized === 'none' || normalized === 'off' || normalized === 'disabled' || normalized === 'no-thinking'
}

/**
 * Resolve the wire effort; null means no `output_config.effort`. Unlisted values fall back to the model default.
 */
export function effortForModel(
  modelId: string,
  requested: string | undefined | null,
): MinimaxCodeReasoningEffort | null {
  const model = minimaxCodeModelDef(modelId)
  if (model === undefined) return null
  // A model with no selectable level has nothing to put on the wire; saying
  // otherwise would send a level the model does not accept.
  if (model.reasoningEfforts.length === 0) return null
  // Thinking turned off is not a level: the off state is the `thinking`
  // object's job, and a level next to it would contradict it.
  if (isThinkingDisabledEffort(requested)) return null
  // Nothing picked is nothing sent. An empty string is nothing picked too.
  if (requested === undefined || requested === null || requested.trim() === '') {
    return model.defaultReasoningEffort
  }
  const normalized = requested.trim().toLowerCase()
  const match = model.reasoningEfforts.find((effort) => effort === normalized)
  return match ?? model.defaultReasoningEffort
}


/**
 * Minimum context-window override, shared with the settings route so saved values are not silently ignored.
 */
export const MIN_CONTEXT_WINDOW = 1_000

/**
 * Effective context window for both the card and request sizing; invalid overrides are treated as absent, not clamped.
 */
export function contextWindowForModel(
  modelId: string,
  contextWindowOverrides: Record<string, number> | undefined,
): number {
  const trimmed = modelId.trim()
  const resolved = resolveMinimaxCodeModelId(trimmed)
  const fallback = BY_ID.get(resolved)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  // Look up the override under the current, resolved and retired ids so a rename does not reset it.
  for (const candidate of [trimmed, resolved, ...retiredIdsFor(resolved)]) {
    const override = contextWindowOverrides?.[candidate]
    if (typeof override === 'number' && Number.isFinite(override) && override >= MIN_CONTEXT_WINDOW) {
      return Math.floor(override)
    }
  }
  return fallback
}

/**
 * Shipped all-model selections from earlier catalogs, recognized as untouched defaults.
 */
const PREVIOUS_DEFAULT_MODEL_IDS: readonly (readonly string[])[] = [
  ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M3'],
  ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M3', 'MiniMax-M3.1-Flash'],
  ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M4'],
]

/**
 * Resolve a stored selection: untouched defaults follow the live catalog; explicit edits are honored, unknown ids dropped.
 */
export function resolveMinimaxCodeEnabledModelIds(
  stored: readonly string[],
  enabled = true,
): string[] {
  if (!enabled) return []
  const catalogIds = minimaxCodeModelIds()
  const shipped = new Set(catalogIds)
  // A stored id that has been renamed resolves to its successor FIRST, so a
  // selection made before the rename keeps the model it named instead of being
  // filtered away - which would leave the picker showing nothing at all.
  const resolved = stored.map((id) => resolveMinimaxCodeModelId(id))
  // An older all-model default was never edited; recognize it so newly added models stay visible.
  const isPreviousDefault = PREVIOUS_DEFAULT_MODEL_IDS.some((previous) =>
    previous.length === resolved.length && previous.every((id) => resolved.includes(id)),
  )
  const isUntouchedDefault =
    isPreviousDefault ||
    (resolved.length === shipped.size && resolved.every((id) => shipped.has(id)))
  if (isUntouchedDefault) return catalogIds
  // De-duplicated: a stored list naming both the old and the new spelling of
  // one model resolves to one entry, and the picker must not list it twice.
  return [...new Set(resolved)].filter((id) => shipped.has(id))
}

/**
 * Card rows for every shipped model, including disabled ones, with effective and default context windows.
 */
export function buildMinimaxCodeModelOptions(
  storedEnabledModelIds: readonly string[],
  contextWindowOverrides: Record<string, number>,
  enabled = true,
): MinimaxCodeModelOption[] {
  const enabledIds = new Set(resolveMinimaxCodeEnabledModelIds(storedEnabledModelIds, enabled))
  return MINIMAX_CODE_MODELS.map((model) => {
    const contextWindow = contextWindowForModel(model.id, contextWindowOverrides)
    return {
      id: model.id,
      name: model.name,
      enabled: enabledIds.has(model.id),
      defaultContextWindow: model.contextWindow,
      contextWindow,
      // Sized against the effective window, not the catalog's: an override that
      // shrank the window has to shrink the cap with it, or the request asks for
      // more output than the window it was measured against can hold.
      defaultMaxTokens: maxOutputTokensFor(model.id, contextWindow),
      reasoningEfforts: [...model.reasoningEfforts],
      // A model with no level publishes no level: the field is absent rather
      // than null, because the client renders it as "this model has no ladder".
      defaultReasoningEffort: model.defaultReasoningEffort ?? undefined,
      thinking: model.thinking as MinimaxCodeThinkingModeDto,
      description: model.description,
    }
  })
}
