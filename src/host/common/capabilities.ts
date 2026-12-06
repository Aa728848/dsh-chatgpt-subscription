/**
 * Evidence registry and capability gate: only verified offline-contract or
 * live-validated evidence passes. Missing fields or no matching evidence fail
 * closed, so production must call the gate rather than infer from names.
 */

/** Whether a documented provider feature is known to work on this route. */
export type CapabilityState = 'supported' | 'unsupported' | 'unknown'

/** Validation tiers: live telemetry, offline contract, then speculative (fail closed). */
export type EvidenceLevel =
  | 'live-validated'
  | 'offline-contract'
  | 'unverified'

export type Capability =
  | 'prompt-cache-read'
  | 'prompt-cache-write'
  | 'thinking-replay'
  | 'thinking-control'
  | 'server-side-compaction'
  | 'tool-search'
  | 'append-only-tools'
  | 'native-image'
  | 'native-video'
  | 'multi-agent-server'
  | 'websocket-transport'
  | 'zdr'

export interface CapabilityEvidenceRecord {
  readonly id: string
  readonly provider: string
  readonly wire: string | readonly string[]
  readonly modelSelector: string | readonly string[] | ((modelId: string) => boolean)
  readonly authMode: string | readonly string[]
  readonly capability: Capability
  readonly status: CapabilityState
  readonly evidenceLevel: EvidenceLevel
  readonly implemented: boolean
  readonly date: string
  readonly link?: string
  readonly testPath?: string
  readonly versionTag?: string
  readonly notes?: string
}

export interface CapabilityQuery {
  readonly provider: string
  readonly wire: string
  readonly model: string
  readonly authMode: string
  readonly capability: Capability
}

export interface CapabilityEvaluation {
  readonly allowed: boolean
  readonly state: CapabilityState
  readonly implemented: boolean
  readonly evidenceLevel?: EvidenceLevel
  readonly evidence?: CapabilityEvidenceRecord
  readonly reason?: string
}

export class CapabilityError extends Error {
  readonly query: CapabilityQuery
  readonly evaluation: CapabilityEvaluation

  constructor(message: string, query: CapabilityQuery, evaluation: CapabilityEvaluation) {
    super(message)
    this.name = 'CapabilityError'
    this.query = query
    this.evaluation = evaluation
  }
}

// Ollama model lists live here only to avoid a cyclic import; they are not capability inference.

export const KNOWN_OLLAMA_VISION_PREFIXES = [
  'llava',
  'bakllava',
  'llama3.2-vision',
  'moondream',
  'minicpm-v',
  'qwen2.5-vl',
  'qwen2-vl',
] as const

/** Match the exact base name before ':' or '/', so `llava-evil` cannot hijack. */
export function isKnownOllamaVisionModel(modelId: string): boolean {
  const trimmed = modelId.toLowerCase().trim()
  const base = trimmed.split(':')[0]?.trim() ?? ''
  return (KNOWN_OLLAMA_VISION_PREFIXES as readonly string[]).includes(base)
}

export const KNOWN_OLLAMA_THINKING_LEVELS_PREFIXES = ['gpt-oss'] as const

export const KNOWN_OLLAMA_THINKING_BOOLEAN_PREFIXES = ['deepseek-r1', 'qwq', 'qwen3'] as const

export function isKnownOllamaThinkingModel(modelId: string): boolean {
  const trimmed = modelId.toLowerCase().trim()
  const base = trimmed.split(':')[0]?.trim() ?? ''
  return (
    (KNOWN_OLLAMA_THINKING_LEVELS_PREFIXES as readonly string[]).includes(base) ||
    (KNOWN_OLLAMA_THINKING_BOOLEAN_PREFIXES as readonly string[]).includes(base)
  )
}


const VERIFIED_RECORDS: readonly CapabilityEvidenceRecord[] = [
  {
    id: 'ollama-native-image',
    provider: 'ollama',
    wire: ['openai', 'native'],
    modelSelector: isKnownOllamaVisionModel,
    authMode: 'api-key',
    capability: 'native-image',
    status: 'supported',
    evidenceLevel: 'offline-contract',
    implemented: true,
    date: '2026-10-03',
    testPath: 'test/ollama-projection.test.ts',
    versionTag: '0.2.0-rc.2',
    notes: 'Supported strictly for verified vision model prefixes (llava, bakllava, llama3.2-vision, moondream, minicpm-v, qwen2.5-vl, qwen2-vl). Exact boundary prevents llava-evil.',
  },
  {
    id: 'ollama-thinking-control',
    provider: 'ollama',
    wire: ['openai', 'native'],
    modelSelector: isKnownOllamaThinkingModel,
    authMode: 'api-key',
    capability: 'thinking-control',
    status: 'supported',
    evidenceLevel: 'offline-contract',
    implemented: true,
    date: '2026-10-03',
    testPath: 'test/ollama-projection.test.ts',
    link: 'https://github.com/ollama/ollama/blob/main/docs/capabilities/thinking.mdx',
    versionTag: '0.2.0-rc.2',
    notes: 'Model-level think control for gpt-oss (levels) and deepseek-r1/qwq/qwen3 (boolean). Replay across turns remains unsupported.',
  },
  {
    id: 'command-code-zdr',
    provider: 'command-code',
    wire: ['responses', 'anthropic', 'openai', 'chat-completions', 'messages'],
    modelSelector: '*',
    authMode: ['api-key', 'token', 'oauth'],
    capability: 'zdr',
    status: 'supported',
    evidenceLevel: 'offline-contract',
    implemented: true,
    date: '2026-10-03',
    testPath: 'test/command-code-adapter.test.ts',
    link: 'https://github.com/CommandCodeAI/pi-commandcode-provider/blob/main/index.ts',
    versionTag: '0.2.0-rc.2',
    notes: 'Official contract: x-cmd-zdr: 1 header active across provider wires. 422 cmd_zdr_no_providers cannot silently degrade.',
  },
  {
    id: 'codex-remote-compaction-v2',
    provider: 'codex-chatgpt',
    wire: 'responses',
    modelSelector: '*',
    authMode: 'oauth',
    capability: 'server-side-compaction',
    status: 'supported',
    evidenceLevel: 'offline-contract',
    implemented: true,
    date: '2026-11-21',
    testPath: 'test/codex-remote-compaction.test.ts',
    link: 'https://developers.openai.com/codex/config-reference',
    versionTag: '0.2.2-rc.3',
    notes: 'Codex remote compaction v2 uses Responses compaction_trigger items, persists opaque checkpoints in replayState, and falls back to the full transcript after a definite refusal.',
  },
  {
    id: 'workbuddy-chat-prompt-cache-read',
    provider: 'workbuddy-subscription',
    wire: 'chat-completions',
    modelSelector: '*',
    authMode: 'oauth',
    capability: 'prompt-cache-read',
    status: 'supported',
    evidenceLevel: 'offline-contract',
    implemented: true,
    date: '2026-10-29',
    testPath: 'test/workbuddy-messages.test.ts',
    link: 'https://github.com/magpie-community/plugins/blob/1e7122e1/packages/workbuddy/index.mjs',
    notes: 'Chat requests carry cache_retention=long; cache usage is reported separately from uncached input tokens.',
  },
  {
    id: 'workbuddy-messages-thinking-replay',
    provider: 'workbuddy-subscription',
    wire: 'anthropic-messages',
    modelSelector: (modelId: string) => /^claude-/i.test(modelId),
    authMode: 'oauth',
    capability: 'thinking-replay',
    status: 'supported',
    evidenceLevel: 'offline-contract',
    implemented: true,
    date: '2026-10-29',
    testPath: 'test/workbuddy-messages.test.ts',
    link: 'https://github.com/magpie-community/plugins/blob/1e7122e1/packages/workbuddy/index.mjs',
    notes: 'China Claude Messages replays signed thinking blocks with their signatures; unsigned blocks are dropped to avoid 11159.',
  },
]

export const CAPABILITY_EVIDENCE_REGISTRY: readonly CapabilityEvidenceRecord[] = Object.freeze(
  VERIFIED_RECORDS.map(r => Object.freeze({
    ...r,
    wire: Array.isArray(r.wire) ? Object.freeze([...r.wire]) : r.wire,
    authMode: Array.isArray(r.authMode) ? Object.freeze([...r.authMode]) : r.authMode,
    modelSelector: Array.isArray(r.modelSelector) ? Object.freeze([...r.modelSelector]) : r.modelSelector,
  })),
)


function matchesWire(expected: string | readonly string[], actual: string): boolean {
  const normActual = actual.toLowerCase().trim()
  if (typeof expected === 'string') {
    if (expected === '*') return true
    return expected.toLowerCase().trim() === normActual
  }
  return expected.some(w => w.toLowerCase().trim() === normActual)
}

function matchesAuth(expected: string | readonly string[], actual: string): boolean {
  const normActual = actual.toLowerCase().trim()
  if (typeof expected === 'string') {
    if (expected === '*') return true
    return expected.toLowerCase().trim() === normActual
  }
  return expected.some(a => a.toLowerCase().trim() === normActual)
}

function matchesModel(
  selector: string | readonly string[] | ((modelId: string) => boolean),
  model: string,
): boolean {
  const normModel = model.toLowerCase().trim()
  if (typeof selector === 'function') {
    return selector(model)
  }
  if (typeof selector === 'string') {
    if (selector === '*') return true
    const normSelector = selector.toLowerCase().trim()
    return (
      normModel === normSelector ||
      normModel.startsWith(normSelector + ':') ||
      normModel.startsWith(normSelector + '/')
    )
  }
  return selector.some(s => {
    const normS = s.toLowerCase().trim()
    return normModel === normS || normModel.startsWith(normS + ':') || normModel.startsWith(normS + '/')
  })
}

export function queryCapabilityEvidence(
  query: Partial<CapabilityQuery>,
  registry: readonly CapabilityEvidenceRecord[] = CAPABILITY_EVIDENCE_REGISTRY,
): readonly CapabilityEvidenceRecord[] {
  return registry.filter(rec => {
    if (query.provider && rec.provider.toLowerCase() !== query.provider.toLowerCase().trim()) return false
    if (query.capability && rec.capability !== query.capability) return false
    if (query.wire && !matchesWire(rec.wire, query.wire)) return false
    if (query.authMode && !matchesAuth(rec.authMode, query.authMode)) return false
    if (query.model && !matchesModel(rec.modelSelector, query.model)) return false
    return true
  })
}


/** Fail closed when required fields are missing or no verified evidence matches. */
export function evaluateCapability(
  query: CapabilityQuery,
  registry: readonly CapabilityEvidenceRecord[] = CAPABILITY_EVIDENCE_REGISTRY,
): CapabilityEvaluation {
  if (
    !query ||
    typeof query.provider !== 'string' || !query.provider.trim() ||
    typeof query.wire !== 'string' || !query.wire.trim() ||
    typeof query.model !== 'string' || !query.model.trim() ||
    typeof query.authMode !== 'string' || !query.authMode.trim() ||
    typeof query.capability !== 'string' || !query.capability.trim()
  ) {
    return {
      allowed: false,
      state: 'unknown',
      implemented: false,
      reason: 'Capability query requires non-empty provider, wire, model, authMode, and capability',
    }
  }

  const matching = queryCapabilityEvidence(query, registry)
  if (matching.length === 0) {
    return {
      allowed: false,
      state: 'unknown',
      implemented: false,
      reason: `No matching verified evidence for ${query.provider}/${query.wire}/${query.model} (auth: ${query.authMode}, capability: ${query.capability}).`,
    }
  }

  const record = matching[0]
  const isSupportedLevel = record.evidenceLevel === 'live-validated' || record.evidenceLevel === 'offline-contract'
  const isAllowed = record.implemented && record.status === 'supported' && isSupportedLevel

  return {
    allowed: isAllowed,
    state: record.status,
    implemented: record.implemented,
    evidenceLevel: record.evidenceLevel,
    evidence: record,
    reason: isAllowed ? undefined : (record.notes ?? `Capability '${query.capability}' is not permitted.`),
  }
}

/** Throw CapabilityError unless the capability is supported and allowed. */
export function requireCapability(
  query: CapabilityQuery,
  registry: readonly CapabilityEvidenceRecord[] = CAPABILITY_EVIDENCE_REGISTRY,
): CapabilityEvaluation {
  const result = evaluateCapability(query, registry)
  if (!result.allowed) {
    throw new CapabilityError(
      `Capability requirement rejected: '${query.capability}' on ${query.provider} (${query.wire}/${query.model}, auth: ${query.authMode}): ${result.reason ?? 'not permitted'}`,
      query,
      result,
    )
  }
  return result
}


export function supportsZdr(
  provider: string,
  wire: string,
  model = '*',
  authMode: string = provider === 'command-code' ? 'api-key' : 'oauth',
): boolean {
  return evaluateCapability({ provider, wire, model, authMode, capability: 'zdr' }).allowed
}

export function supportsOllamaImage(model: string, wire = 'openai', authMode = 'api-key'): boolean {
  return evaluateCapability({ provider: 'ollama', wire, model, authMode, capability: 'native-image' }).allowed
}

export function supportsOllamaThinkingControl(model: string, wire = 'openai', authMode = 'api-key'): boolean {
  return evaluateCapability({ provider: 'ollama', wire, model, authMode, capability: 'thinking-control' }).allowed
}


const TABLE: Readonly<Record<string, Readonly<Partial<Record<Capability, CapabilityState>>>>> = {
  'codex-chatgpt': { 'prompt-cache-read': 'supported', 'prompt-cache-write': 'supported', 'thinking-replay': 'supported', 'server-side-compaction': 'supported', 'tool-search': 'unknown', 'append-only-tools': 'unknown', 'native-image': 'supported', 'native-video': 'unsupported', 'multi-agent-server': 'unknown', 'websocket-transport': 'unsupported', zdr: 'unknown' },
  claude: { 'prompt-cache-read': 'supported', 'prompt-cache-write': 'supported', 'thinking-replay': 'supported', 'server-side-compaction': 'unknown', 'tool-search': 'unknown', 'append-only-tools': 'unsupported', 'native-image': 'supported', 'native-video': 'unsupported', 'multi-agent-server': 'unsupported', 'websocket-transport': 'unsupported', zdr: 'unsupported' },
  'kimi-code': { 'prompt-cache-read': 'supported', 'prompt-cache-write': 'supported', 'thinking-replay': 'supported', 'server-side-compaction': 'unknown', 'tool-search': 'unsupported', 'append-only-tools': 'supported', 'native-image': 'supported', 'native-video': 'supported', 'multi-agent-server': 'unsupported', 'websocket-transport': 'unsupported', zdr: 'unsupported' },
  'minimax-code': { 'prompt-cache-read': 'supported', 'prompt-cache-write': 'supported', 'thinking-replay': 'unknown', 'server-side-compaction': 'unknown', 'tool-search': 'unsupported', 'append-only-tools': 'unsupported', 'native-image': 'supported', 'native-video': 'unsupported', 'multi-agent-server': 'unsupported', 'websocket-transport': 'unsupported', zdr: 'unsupported' },
  'command-code': { 'prompt-cache-read': 'supported', 'prompt-cache-write': 'unknown', 'thinking-replay': 'unknown', 'server-side-compaction': 'unsupported', 'tool-search': 'unsupported', 'append-only-tools': 'unsupported', 'native-image': 'supported', 'native-video': 'unsupported', 'multi-agent-server': 'unsupported', 'websocket-transport': 'unsupported', zdr: 'supported' },
  ollama: { 'prompt-cache-read': 'unsupported', 'prompt-cache-write': 'unsupported', 'thinking-replay': 'unsupported', 'server-side-compaction': 'unsupported', 'tool-search': 'unsupported', 'append-only-tools': 'unsupported', 'native-image': 'supported', 'native-video': 'unsupported', 'multi-agent-server': 'unsupported', 'websocket-transport': 'unsupported', zdr: 'unsupported' },
}

export function capabilityOf(provider: string, capability: Capability): CapabilityState {
  return TABLE[provider]?.[capability] ?? 'unknown'
}

/**
 * Legacy inventory only, never permission to send a model-specific parameter.
 * Production builders must use `evaluateCapability` / `requireCapability`.
 */
export function maySend(provider: string, capability: Capability): boolean {
  return capabilityOf(provider, capability) === 'supported'
}

export function capabilityTable(): Readonly<Record<string, Readonly<Partial<Record<Capability, CapabilityState>>>>> {
  return TABLE
}
