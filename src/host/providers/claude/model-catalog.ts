/**
 * Per-model capabilities for the Claude subscription line.
 */

export interface ClaudeModelEntry {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  supportsImage: boolean
  supportsTemperature: boolean
  /**
   * `mid-convo` always sends adaptive + block_binding + output_config; `adaptive`
   * omits the forced effort; `budget` is legacy; `none` omits thinking.
   */
  thinkingMode: 'mid-convo' | 'adaptive' | 'budget' | 'none'
  /** Wire effort levels, lowest first; empty means the model exposes none. */
  reasoningEfforts: readonly string[]
  /** False when the model cannot accept `{ type: 'disabled' }`. */
  canDisableThinking: boolean
  /**
   * Observed minimum client version, if any. Absence means no known floor, not all
   * versions: a guessed floor either fails late or wrongly refuses a usable model.
   */
  minCliVersion?: string
  /**
   * Documented prefix-check model: replayed thinking after a prefix edit is a 400
   * unless the request sends block_binding drop_block. DSH edits prefixes during
   * normal use, so adaptive rows must bind; `mid-convo` always does.
   */
  bindsThinkingToPrefix?: boolean
  fastMode?: 'ga' | 'beta' | null
  contextEditing?: boolean
  midConversationSystem?: boolean
}

/**
 * Snapshot rows plus curated aliases. Snapshot ids must stay a subsequence, so append
 * curated rows. The dated 4.5 aliases are intentional; quote `name` exactly to keep
 * the fidelity lock. Fable 5's server-side fallback list is out of scope.
 */
export const CLAUDE_MODELS: readonly ClaudeModelEntry[] = Object.freeze([
  {
    id: 'claude-fable-5',
    name: 'Claude Fable 5',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    canDisableThinking: false,
  },
  {
    id: 'claude-fable-5-1',
    name: 'Claude Fable 5.1',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'mid-convo',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    canDisableThinking: false,
  },
  /** Default effort is medium, so adaptive keeps the server default; prefix binding still applies. */
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: false,
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    canDisableThinking: false,
    bindsThinkingToPrefix: true,
  },
  {
    id: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5 (latest)',
    contextWindow: 200000,
    maxTokens: 64000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'budget',
    reasoningEfforts: ['low', 'medium', 'high'],
    canDisableThinking: true,
  },
  {
    id: 'claude-haiku-4-5-20251001',
    name: 'Claude Haiku 4.5',
    contextWindow: 200000,
    maxTokens: 64000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'budget',
    reasoningEfforts: ['low', 'medium', 'high'],
    canDisableThinking: true,
  },
  /**
   * Snapshot row with curated thinkingMode and canDisableThinking, recorded as a
   * declared divergence in the fidelity test.
   */
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    /** Temperature, top_p and top_k must be omitted; any non-default value is a 400. */
    supportsTemperature: false,
    /**
     * Adaptive, not budget (budget is a 400) and not mid-convo (which would force
     * high and override this model's documented medium default).
     */
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    /**
     * Disable works at low/medium/high and is a 400 at xhigh/max. Safe as a plain
     * true because a disable request names no effort and therefore runs at medium.
     */
    canDisableThinking: true,
    /** No floor observed for this row. */
    /** Documented prefix-check model; adaptive sends block_binding without forcing an effort. */
    bindsThinkingToPrefix: true,
  },
  {
    id: 'claude-opus-4-5',
    name: 'Claude Opus 4.5 (latest)',
    contextWindow: 200000,
    maxTokens: 64000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'budget',
    reasoningEfforts: ['low', 'medium', 'high'],
    canDisableThinking: true,
  },
  {
    id: 'claude-opus-4-5-20251101',
    name: 'Claude Opus 4.5',
    contextWindow: 200000,
    maxTokens: 64000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'budget',
    reasoningEfforts: ['low', 'medium', 'high'],
    canDisableThinking: true,
  },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'max'],
    canDisableThinking: true,
  },
  {
    id: 'claude-opus-4-7',
    name: 'Claude Opus 4.7',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: false,
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    canDisableThinking: true,
  },
  {
    id: 'claude-opus-4-8',
    name: 'Claude Opus 4.8',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: false,
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    canDisableThinking: true,
  },
  {
    id: 'claude-opus-5',
    name: 'Claude Opus 5',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: false,
    thinkingMode: 'mid-convo',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    /** Accepted at high or below; the disabled path leaves effort unset. */
    canDisableThinking: true,
  },
  /**
   * Snapshot row with one curated field, thinkingMode; the fidelity test records
   * that divergence. Transcribing it would force high over the documented medium default.
   */
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    /** Temperature is incompatible with this model's always-on extended thinking. */
    supportsTemperature: false,
    /**
     * Adaptive, not mid-convo: mid-convo forces high when no effort is named, while
     * this model's documented default is medium. Adaptive matches omitting the field.
     */
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    /**
     * Thinking is always on: both disabled and manual budget forms are 400s, leaving
     * only adaptive or an omitted thinking field.
     */
    canDisableThinking: false,
    /**
     * Observed floor: upstream refused this model with "version 2.1.280 or newer".
     * This is the only row with a floor; a local pre-flight refusal is clearer than
     * an opaque upstream 400. Do not copy the value to neighbours.
     */
    minCliVersion: '2.1.280',
    /** Documented prefix-check model; mid-convo already sends the binding. */
    bindsThinkingToPrefix: true,
  },
  {
    id: 'claude-opus-5-6',
    name: 'Claude Opus 5.6',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    /** Non-default sampling parameters are a 400; omit them. */
    supportsTemperature: false,
    /** Snapshot flags supportsMidConvoEffort: mid-convo sends block_binding and effort high when none is named. */
    thinkingMode: 'mid-convo',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    /** disabled, manual budget and between_tools are all rejected. */
    canDisableThinking: false,
    /** Strict prefix check is on by default; no version floor observed. First-party fast mode is not offered. */
    bindsThinkingToPrefix: true,
  },
  /** Standard 200K window; this adapter does not request the 1M beta here. */
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5 (latest)',
    contextWindow: 200000,
    maxTokens: 64000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'budget',
    reasoningEfforts: ['low', 'medium', 'high'],
    canDisableThinking: true,
  },
  {
    id: 'claude-sonnet-4-5-20250929',
    name: 'Claude Sonnet 4.5',
    contextWindow: 200000,
    maxTokens: 64000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'budget',
    reasoningEfforts: ['low', 'medium', 'high'],
    canDisableThinking: true,
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: true,
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'max'],
    canDisableThinking: true,
  },
  {
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    /** The reference snapshot refuses a non-default temperature on this row. */
    supportsTemperature: false,
    thinkingMode: 'adaptive',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    canDisableThinking: true,
  },
  /** Snapshot row whose transcribed fields agree with the vendor documentation. */
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    /** A non-default temperature, top_p or top_k is a 400. */
    supportsTemperature: false,
    /**
     * Mid-convo is correct here: it matches the documented high default and sends the
     * prefix binding these thinking blocks require.
     */
    thinkingMode: 'mid-convo',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    /**
     * Disabled and manual budget forms are 400s; `between_tools` is not a form this
     * line sends, so thinking cannot be turned off.
     */
    canDisableThinking: false,
    /** No floor observed for this row. */
    /** Documented prefix-check model; mid-convo already sends the binding. */
    bindsThinkingToPrefix: true,
  },
  {
    id: 'claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    contextWindow: 1000000,
    maxTokens: 128000,
    supportsImage: true,
    supportsTemperature: false,
    /** Snapshot flags supportsMidConvoEffort: mid-convo sends block_binding and effort high when none is named. */
    thinkingMode: 'mid-convo',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    /** Always-on adaptive thinking: disabled, budget and between_tools are 400s. */
    canDisableThinking: false,
    bindsThinkingToPrefix: true,
  },
] as const) as readonly ClaudeModelEntry[]

/** Every id the fallback table knows, in declaration order. */
export const CLAUDE_MODEL_IDS: readonly string[] = CLAUDE_MODELS.map((model) => model.id)

/**
 * Shipped fallback is the full table. The live listing narrows it; hiding rows
 * here would make entitled models unreachable before the first listing.
 */
export const FALLBACK_MODELS: readonly ClaudeModelEntry[] = CLAUDE_MODELS

/**
 * Fresh-install picker defaults: one current model per family, flagship first.
 * A stored list equal to this default is treated as never edited, so changing it
 * also changes onboarding for existing installs still on the default.
 */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = [
  'claude-opus-5-6',
  'claude-opus-4-6',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
  'claude-opus-4-5',
]

const BY_ID = new Map(CLAUDE_MODELS.map((model) => [model.id, model]))

export const CLAUDE_CURRENT_MODEL_CAPABILITIES: Omit<ClaudeModelEntry, 'id' | 'name'> = {
  contextWindow: 1_000_000,
  maxTokens: 128_000,
  supportsImage: true,
  supportsTemperature: false,
  thinkingMode: 'adaptive',
  reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  canDisableThinking: false,
  bindsThinkingToPrefix: true,
  fastMode: null,
  contextEditing: true,
  midConversationSystem: true,
}

/** Captured fast-mode capabilities; GA vs beta is an upstream entitlement distinction. */
const CLAUDE_FAST_MODE_CAPABILITIES: Readonly<Record<string, 'ga' | 'beta'>> = Object.freeze({
  'claude-fable-5-2': 'ga',
  'claude-mythos-5-2': 'ga',
  'claude-opus-5-5': 'ga',
  'claude-opus-5': 'beta',
  'claude-opus-4-8': 'beta',
})

/** Resolve a known row, or the current-generation template for an unknown id. */
export function resolveClaudeModel(modelId: string, catalog: readonly ClaudeModelEntry[] = CLAUDE_MODELS): ClaudeModelEntry {
  const known = catalog.find((model) => model.id === modelId)
  const resolved: ClaudeModelEntry = known ?? {
    id: modelId,
    name: modelId,
    ...CLAUDE_CURRENT_MODEL_CAPABILITIES,
    /** Copy the ladder so caller mutations cannot reach the frozen template. */
    reasoningEfforts: [...CLAUDE_CURRENT_MODEL_CAPABILITIES.reasoningEfforts],
  }
  if (modelId === 'claude-mythos-5') {
    /** Binary 2.1.330 has none of the newer capabilities; live availability is unverified. */
    return {
      ...resolved,
      thinkingMode: 'budget',
      reasoningEfforts: [],
      canDisableThinking: true,
      bindsThinkingToPrefix: false,
      fastMode: null,
      contextEditing: false,
      midConversationSystem: false,
    }
  }
  return resolved
}

/**
 * Vendor-documented models that keep a mid-conversation `role: "system"` message
 * in place. Sonnet 5, the 4.x rows and Haiku 4.5 are deliberately absent, so
 * keep this an explicit list rather than a family rule.
 */
export const CLAUDE_MID_CONVERSATION_SYSTEM_MESSAGE_MODEL_IDS: readonly string[] = Object.freeze([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-mythos-5-1',
  'claude-fable-5',
  'claude-mythos-preview',
  'claude-opus-5-5',
  'claude-opus-5-6',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-sonnet-5-5',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
])

/**
 * Keep historical system messages in place only for documented models and unknown
 * ids (which inherit the current template). Folding moves the instruction to the
 * head, changes the cached prefix and invalidates the cache this feature avoids.
 */
export function claudeSupportsMidConversationSystemMessages(modelId: string, catalog?: readonly ClaudeModelEntry[]): boolean {
  const entry = resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS)
  if (entry.midConversationSystem !== undefined) return entry.midConversationSystem
  return CLAUDE_MID_CONVERSATION_SYSTEM_MESSAGE_MODEL_IDS.includes(modelId)
}

/** Context window this route assumes for one model, before any override. */
export function defaultContextWindowFor(modelId: string, catalog?: readonly ClaudeModelEntry[]): number {
  return resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS).contextWindow
}

/** Output cap one request asks for when the caller omits one. */
export function maxOutputTokensFor(modelId: string, catalog?: readonly ClaudeModelEntry[]): number {
  return resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS).maxTokens
}

/** Effort levels as a copy; callers may sort or mutate the ladder. */
export function claudeReasoningEfforts(modelId: string, catalog?: readonly ClaudeModelEntry[]): string[] {
  return [...resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS).reasoningEfforts]
}

/** Whether one model accepts image input. */
export function claudeModelSupportsImage(modelId: string, catalog?: readonly ClaudeModelEntry[]): boolean {
  return resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS).supportsImage
}

/** Which thinking form one model needs. */
export function claudeThinkingMode(modelId: string, catalog?: readonly ClaudeModelEntry[]): ClaudeModelEntry['thinkingMode'] {
  return resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS).thinkingMode
}

export function claudeFastModeFor(modelId: string, catalog?: readonly ClaudeModelEntry[]): 'ga' | 'beta' | null {
  const entry = resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS)
  return entry.fastMode ?? CLAUDE_FAST_MODE_CAPABILITIES[modelId] ?? null
}

export function claudeSupportsContextEditing(modelId: string, catalog?: readonly ClaudeModelEntry[]): boolean {
  const entry = resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS)
  return entry.contextEditing ?? (entry.thinkingMode === 'adaptive' || entry.thinkingMode === 'mid-convo')
}

/** Whether one model accepts a temperature. */
export function claudeModelSupportsTemperature(modelId: string, catalog?: readonly ClaudeModelEntry[]): boolean {
  return resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS).supportsTemperature
}

/** Whether one model runs the documented preserved-thinking prefix check. */
export function claudeModelBindsThinkingToPrefix(modelId: string, catalog?: readonly ClaudeModelEntry[]): boolean {
  return resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS).bindsThinkingToPrefix === true
}

/** Whether thinking can be turned off for one model. */
export function claudeModelCanDisableThinking(modelId: string, catalog?: readonly ClaudeModelEntry[]): boolean {
  return resolveClaudeModel(modelId, catalog ?? CLAUDE_MODELS).canDisableThinking
}

/**
 * Observed floor, or undefined when none is known. Unlike capability lookups this
 * does not use the unknown-id template: manufacturing a floor would refuse a model
 * with no evidence against it.
 */
export function claudeMinCliVersionFor(modelId: string, catalog?: readonly ClaudeModelEntry[]): string | undefined {
  const rows = catalog ?? CLAUDE_MODELS
  return rows.find((model) => model.id === modelId)?.minCliVersion
}
