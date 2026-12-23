import { isRecord } from '../../common/json-utils.ts'
import { withoutRelayOnePrice } from '../../common/runtime-model-id.ts'
import { createHash } from 'node:crypto'
import { RELAYONE_REASONING_EFFORTS } from '../../../shared/relayone-contracts.ts'
import type {
  RelayOneModelDto,
  RelayOneModelKind,
  RelayOneProtocol,
  RelayOneReasoningEffort,
} from '../../../shared/relayone-contracts.ts'
import type { RelayOneSettings } from './token-store.ts'

export interface RelayOneModelEntry {
  id: string
  name: string
  kind: RelayOneModelKind
  groups: readonly string[]
  endpoints: readonly string[]
  protocol: RelayOneProtocol | null
  vendor: string | null
  description: string | null
  contextWindow: number
  maxOutputTokens: number
  reasoningEfforts: readonly RelayOneReasoningEffort[]
  supportsImages: boolean
  /** Model-specific media billing/input schema published by /api/pricing. */
  parameterSchema: Readonly<Record<string, unknown>> | null
}

interface UpstreamModel {
  id: string
  ownedBy: string | null
  endpoints: readonly string[]
}
interface PricingRecord {
  groups: readonly string[]
  endpoints: readonly string[]
  vendorId: number | null
  description: string | null
  tags: string
  parameterSchema: Readonly<Record<string, unknown>> | null
}
interface PricingCatalog {
  rows: ReadonlyMap<string, PricingRecord>
  vendors: ReadonlyMap<number, string>
}

const text = (value: unknown): string | null => typeof value === 'string' && value.trim() !== '' ? value.trim() : null
const strings = (value: unknown): string[] => Array.isArray(value)
  ? [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim()))]
  : []
const finiteNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null

/** Parse the OpenAI-shaped /v1/models envelope. Only these ids are callable by the key. */
export function parseRelayOneModelListing(payload: unknown): UpstreamModel[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return []
  const seen = new Set<string>()
  const result: UpstreamModel[] = []
  for (const raw of payload.data) {
    if (!isRecord(raw)) continue
    const id = text(raw.id) ?? text(raw.model_name)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    result.push({ id, ownedBy: text(raw.owned_by) ?? text(raw.owner_by), endpoints: strings(raw.supported_endpoint_types) })
  }
  return result
}

export function parseRelayOnePricing(payload: unknown): PricingCatalog {
  const vendors = new Map<number, string>()
  const rows = new Map<string, PricingRecord>()
  if (!isRecord(payload)) return { rows, vendors }
  if (Array.isArray(payload.vendors)) {
    for (const raw of payload.vendors) {
      if (!isRecord(raw)) continue
      const id = finiteNumber(raw.id)
      const name = text(raw.name)
      if (id !== null && name !== null) vendors.set(id, name)
    }
  }
  if (Array.isArray(payload.data)) {
    for (const raw of payload.data) {
      if (!isRecord(raw)) continue
      const id = text(raw.model_name) ?? text(raw.id)
      if (id === null) continue
      rows.set(id, {
        groups: strings(raw.enable_groups).length > 0 ? strings(raw.enable_groups) : strings(raw.enable_group),
        endpoints: strings(raw.supported_endpoint_types),
        vendorId: finiteNumber(raw.vendor_id),
        description: text(raw.description),
        tags: typeof raw.tags === 'string' ? raw.tags : '',
        parameterSchema: isRecord(raw.billing_usage_schema) ? structuredClone(raw.billing_usage_schema) : null,
      })
    }
  }
  return { rows, vendors }
}

const DEFAULT_REASONING: readonly RelayOneReasoningEffort[] = ['low', 'medium', 'high']
const ADAPTIVE_REASONING: readonly RelayOneReasoningEffort[] = [...DEFAULT_REASONING, 'xhigh', 'max']
const DISABLEABLE_ADAPTIVE_REASONING: readonly RelayOneReasoningEffort[] = ['none', ...ADAPTIVE_REASONING]
const LOW_HIGH_MAX_REASONING: readonly RelayOneReasoningEffort[] = ['low', 'high', 'max']
const DEEPSEEK_REASONING: readonly RelayOneReasoningEffort[] = ['none', ...LOW_HIGH_MAX_REASONING]
const QWEN_REASONING: readonly RelayOneReasoningEffort[] = ['low', 'high', 'xhigh']
const SWE_REASONING: readonly RelayOneReasoningEffort[] = ['medium', 'high', 'max']
const KIMI_K27_REASONING: readonly RelayOneReasoningEffort[] = ['none', 'low', 'medium', 'high']
const GROK_47_REASONING: readonly RelayOneReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']
const GEMINI_HELIUM_REASONING: readonly RelayOneReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh']

interface AdaptiveThinkingPolicy {
  efforts: readonly RelayOneReasoningEffort[]
  enabledByDefault: boolean
  allowsTemperatureWhenOff: boolean
}

const GATEWAY_LONG_CONTEXT_SUFFIX = /\S\[1m\]$/
const GATEWAY_LONG_CONTEXT_WINDOW = 1_000_000

interface GatewayModelIdentity {
  model: string
  longContext: boolean
}

/** Strip only gateway decorations whose meaning is known; other suffixes stay in the identity. */
function gatewayModelIdentity(id: string): GatewayModelIdentity {
  const normalized = withoutRelayOnePrice(id)
  const longContext = GATEWAY_LONG_CONTEXT_SUFFIX.test(normalized)
  const base = longContext ? normalized.slice(0, -4) : normalized
  return { model: base.slice(base.lastIndexOf('/') + 1), longContext }
}

/** The capability key for a decorated wire id. Requests must still send the original id. */
export function relayOneGatewayModelId(id: string): string {
  return gatewayModelIdentity(id).model
}

function knownClaudeAdaptiveThinking(model: string): AdaptiveThinkingPolicy | undefined {
  if (/^claude-(?:opus|sonnet)-4-6$/.test(model)) {
    return { efforts: [...DEFAULT_REASONING, 'max'], enabledByDefault: false, allowsTemperatureWhenOff: true }
  }
  if (/^claude-opus-4-[78]$/.test(model)) {
    return { efforts: ADAPTIVE_REASONING, enabledByDefault: false, allowsTemperatureWhenOff: false }
  }
  if (/^claude-(?:(?:opus|sonnet)-5|haiku-5-5)$/.test(model)) {
    return { efforts: DISABLEABLE_ADAPTIVE_REASONING, enabledByDefault: true, allowsTemperatureWhenOff: false }
  }
  if (/^claude-(?:(?:opus|sonnet)-5-[56]|(?:fable|mythos)-5(?:-[12])?)$/.test(model)) {
    return { efforts: ADAPTIVE_REASONING, enabledByDefault: true, allowsTemperatureWhenOff: false }
  }
  if (model === 'claude-mythos-preview') {
    return { efforts: [...DEFAULT_REASONING, 'max'], enabledByDefault: true, allowsTemperatureWhenOff: false }
  }
  return undefined
}

/**
 * Public Messages capabilities, not the Claude Code subscription's OAuth/betas.
 * https://platform.claude.com/docs/en/build-with-claude/thinking#when-thinking-turns-on
 * https://platform.claude.com/docs/en/build-with-claude/effort#effort-levels
 */
export function relayOneClaudeAdaptiveThinking(id: string, forceAdaptive = false): AdaptiveThinkingPolicy | undefined {
  // Match known models (including dated ids), not arbitrary gateway suffixes like -fast.
  const model = relayOneGatewayModelId(id).replace(/-\d{8}$/, '')
  const known = knownClaudeAdaptiveThinking(model)
  if (forceAdaptive && model.startsWith('claude-')) {
    // An explicit upstream 400 overrides only the conservative enablement and temperature policy.
    return { efforts: known?.efforts ?? DEFAULT_REASONING, enabledByDefault: true, allowsTemperatureWhenOff: false }
  }
  return known
}

/** RelayOne passes requests through to the vendor, so model facts follow the vendor's public
 * contract rather than a subscription line's lower plan cap. Sources include the Claude/Gemini
 * model tables, Alibaba's Qwen4-Max and Qwen3.8 guides, xAI's Grok guides, MiniMax's M4 page,
 * Step's Step-5 reasoning guide, and the sibling official-client registries in kimi-code,
 * minimax-code, glm-coding-plan and qianwen-token-plan. */
function modelFactsForBase(model: string, protocol: RelayOneProtocol | null): Pick<RelayOneModelEntry, 'contextWindow' | 'maxOutputTokens' | 'supportsImages' | 'reasoningEfforts'> {
  if (/^(gpt-|o[134](?:-|$)|codex)/.test(model)) {
    return { contextWindow: 272_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: RELAYONE_REASONING_EFFORTS }
  }
  if (model.startsWith('claude-')) {
    const adaptive = protocol === 'anthropic' ? relayOneClaudeAdaptiveThinking(model) : undefined
    const reasoningEfforts = adaptive?.efforts ?? DEFAULT_REASONING
    if (/^claude-(?:(?:opus|sonnet)-5(?:-[56])?|haiku-5-5|(?:fable|mythos)-5(?:-[12])?)$/.test(model)) {
      return { contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts }
    }
    if (/^claude-haiku-4-5(?:-\d{8})?$/.test(model)) {
      return { contextWindow: 200_000, maxOutputTokens: 64_000, supportsImages: true, reasoningEfforts }
    }
    return { contextWindow: 200_000, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts }
  }
  if (model === 'gemini-helium') {
    return { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: GEMINI_HELIUM_REASONING }
  }
  if (/^gemini-4-(?:argon|carbon|hydrogen)$/.test(model)) {
    return { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model === 'gemini-4-neon') {
    return { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: DEFAULT_REASONING }
  }
  // The `-按次` wire ids are the same Gemini 4 models sold per call; only the price suffix differs.
  if (/^gemini-4-(?:argon|carbon|hydrogen|neon)-按次$/.test(model)) {
    return { contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model === 'gemini-3.8-flash') {
    return { contextWindow: 1_000_000, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model === 'minimax-m4') {
    return { contextWindow: 1_000_000, maxOutputTokens: 262_144, supportsImages: true, reasoningEfforts: ADAPTIVE_REASONING }
  }
  if (model === 'minimax-m3') {
    return { contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ADAPTIVE_REASONING }
  }
  if (model === 'minimax-m3.1-flash') {
    return { contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ADAPTIVE_REASONING }
  }
  if (model === 'kimi-k3') {
    return { contextWindow: 1_048_576, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: LOW_HIGH_MAX_REASONING }
  }
  if (model === 'kimi-k2.7-code') {
    return { contextWindow: 262_144, maxOutputTokens: 262_144, supportsImages: true, reasoningEfforts: KIMI_K27_REASONING }
  }
  if (model === 'kimi-k3.1-pro') {
    return { contextWindow: 1_048_576, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: LOW_HIGH_MAX_REASONING }
  }
  if (model === 'kimi-k3.2-flash') {
    return { contextWindow: 1_048_576, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: LOW_HIGH_MAX_REASONING }
  }
  if (model === 'qwen4-max') {
    return { contextWindow: 1_000_000, maxOutputTokens: 262_144, supportsImages: true, reasoningEfforts: QWEN_REASONING }
  }
  if (model === 'qwen-3.8-flash' || model === 'qwen3.8-flash') {
    return { contextWindow: 1_000_000, maxOutputTokens: 131_072, supportsImages: true, reasoningEfforts: QWEN_REASONING }
  }
  if (model === 'qwen3.8-max') {
    return { contextWindow: 1_000_000, maxOutputTokens: 131_072, supportsImages: true, reasoningEfforts: QWEN_REASONING }
  }
  if (model === 'qwen3.7-max') {
    return { contextWindow: 1_000_000, maxOutputTokens: 65_536, supportsImages: false, reasoningEfforts: QWEN_REASONING }
  }
  // RelayOne's DeepSeek models accept no image input on this line; keep the family text-only
  // instead of inheriting the vendor's own V4.1 Flash vision support.
  if (model === 'deepseek-v4.1-flash' || model === 'deepseek-v4.1-flash-1017' || model === 'deepseek-v4.1-flash-1214') {
    return { contextWindow: 1_000_000, maxOutputTokens: 393_216, supportsImages: false, reasoningEfforts: DEEPSEEK_REASONING }
  }
  if (model === 'deepseek-v4-pro') {
    return { contextWindow: 1_000_000, maxOutputTokens: 393_216, supportsImages: false, reasoningEfforts: DEEPSEEK_REASONING }
  }
  // DeepSeek's current id and legacy names resolve to the same V4.1 Flash
  // contract; do not let them fall through to the generic 256K/32K row.
  if (model === 'deepseek-flash' || model === 'deepseek-v4-flash' || model === 'deepseek-v4-flash-vision-exp') {
    return { contextWindow: 1_000_000, maxOutputTokens: 393_216, supportsImages: false, reasoningEfforts: DEEPSEEK_REASONING }
  }
  if (model === 'deepseek-v4-flash-0731') {
    return { contextWindow: 1_000_000, maxOutputTokens: 393_216, supportsImages: false, reasoningEfforts: DEEPSEEK_REASONING }
  }
  if (model === 'deepseek-v4-pro-0813') {
    return { contextWindow: 1_000_000, maxOutputTokens: 393_216, supportsImages: false, reasoningEfforts: DEEPSEEK_REASONING }
  }
  if (model === 'deepseek-v4.1-flash-pj' || model === 'deepseek-v4.1-flash-abliterated') {
    return { contextWindow: 1_000_000, maxOutputTokens: 393_216, supportsImages: false, reasoningEfforts: DEEPSEEK_REASONING }
  }
  if (model === 'glm-5.2') {
    return { contextWindow: 1_000_000, maxOutputTokens: 131_072, supportsImages: true, reasoningEfforts: ['none', 'high', 'max'] }
  }
  if (model === 'glm-5.3' || model === 'glm-5.4') {
    return { contextWindow: 1_048_576, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: LOW_HIGH_MAX_REASONING }
  }
  if (model === 'glm-5.3-flash') {
    return { contextWindow: 1_048_576, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: LOW_HIGH_MAX_REASONING }
  }
  if (model === 'grok-4.7' || model === 'grok-4.7-build-fast') {
    return { contextWindow: 500_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: GROK_47_REASONING }
  }
  if (model === 'grok-4.5' || model === 'grok-4.6') {
    return { contextWindow: 500_000, maxOutputTokens: 64_000, supportsImages: true, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model === 'hy4' || model === 'hy4-preview') {
    return { contextWindow: 1_048_576, maxOutputTokens: 16_384, supportsImages: false, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model === 'step-5') {
    return { contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, reasoningEfforts: ADAPTIVE_REASONING }
  }
  if (model === 'step-5-preview') {
    return { contextWindow: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model === 'swe-2' || model === 'swe-2-flash') {
    return { contextWindow: 128_000, maxOutputTokens: 8_192, supportsImages: false, reasoningEfforts: SWE_REASONING }
  }
  if (model.includes('gemini') || model.includes('banana')) {
    return { contextWindow: 1_000_000, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model.includes('qwen') || model.includes('kimi')) {
    return { contextWindow: 256_000, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model.includes('deepseek')) {
    return { contextWindow: 256_000, maxOutputTokens: 32_768, supportsImages: false, reasoningEfforts: DEFAULT_REASONING }
  }
  if (model.includes('glm') || model.includes('minimax') || model.includes('step')) {
    return { contextWindow: 200_000, maxOutputTokens: 16_384, supportsImages: false, reasoningEfforts: DEFAULT_REASONING }
  }
  return { contextWindow: 128_000, maxOutputTokens: 8_192, supportsImages: false, reasoningEfforts: [] }
}

function modelFacts(id: string, protocol: RelayOneProtocol | null): Pick<RelayOneModelEntry, 'contextWindow' | 'maxOutputTokens' | 'supportsImages' | 'reasoningEfforts'> {
  const identity = gatewayModelIdentity(id)
  const facts = modelFactsForBase(identity.model, protocol)
  // The long-context alias is a window fact only; output and reasoning remain base-model facts.
  return identity.longContext
    ? { ...facts, contextWindow: Math.max(facts.contextWindow, GATEWAY_LONG_CONTEXT_WINDOW) }
    : facts
}

function mediaKind(id: string, groups: readonly string[], endpoints: readonly string[], tags: string): RelayOneModelKind {
  const normalizedTags = tags.toLowerCase()
  const groupText = groups.join('\n')
  if (/(?:^|[,\s])model-type:video(?:$|[,\s])/i.test(normalizedTags) || /视频/.test(groupText)) return 'video'
  if (endpoints.includes('image-generation') || /(?:^|[,\s])model-type:image(?:$|[,\s])/i.test(normalizedTags)
    || /图片|生图/.test(groupText) || /^midjourney/i.test(id)) return 'image'
  return 'chat'
}

export function isRelayOneOpenAIModel(id: string, vendor: string | null): boolean {
  return vendor?.toLowerCase() === 'openai' || /^(?:gpt-|o[134](?:-|$)|codex)/i.test(relayOneGatewayModelId(id))
}

/** Host-side protocol policy; clients render the result instead of inferring from a name. */
export function selectRelayOneProtocol(
  id: string,
  vendor: string | null,
  endpoints: readonly string[],
  kind: RelayOneModelKind = 'chat',
): RelayOneProtocol | null {
  if (kind !== 'chat') return null
  if (endpoints.includes('openai-response') || endpoints.includes('openai-responses')) return 'openai-responses'
  if (endpoints.includes('anthropic')) return 'anthropic'
  if (isRelayOneOpenAIModel(id, vendor)) return 'openai-responses'
  if (endpoints.length === 0 || endpoints.includes('openai')) return 'openai-chat'
  return null
}

/** Merge live accessibility with public metadata. Public-only models are deliberately not added. */
export function mergeRelayOneCatalog(listingPayload: unknown, pricingPayload?: unknown): RelayOneModelEntry[] {
  const listing = parseRelayOneModelListing(listingPayload)
  const pricing = parseRelayOnePricing(pricingPayload)
  return listing.flatMap(model => {
    const row = pricing.rows.get(model.id)
    const endpoints = model.endpoints.length > 0 ? model.endpoints : row?.endpoints ?? []
    const groups = row?.groups ?? []
    const vendor = row?.vendorId !== null && row?.vendorId !== undefined
      ? pricing.vendors.get(row.vendorId) ?? null : null
    const kind = mediaKind(model.id, groups, endpoints, row?.tags ?? '')
    const protocol = selectRelayOneProtocol(model.id, vendor, endpoints, kind)
    if (kind === 'chat' && protocol === null) return []
    return [{
      id: model.id,
      name: model.id,
      kind,
      groups,
      endpoints,
      protocol,
      vendor,
      description: row?.description ?? null,
      parameterSchema: row?.parameterSchema ?? null,
      ...modelFacts(model.id, protocol),
    }]
  })
}

export function relayOneProtocolLabel(protocol: RelayOneProtocol | null): string {
  return protocol === 'openai-responses' ? 'Responses'
    : protocol === 'anthropic' ? 'Claude Messages'
      : protocol === 'openai-chat' ? 'Chat Completions' : 'Media'
}
export function describeRelayOneModel(entry: RelayOneModelEntry): string {
  return [entry.vendor, relayOneProtocolLabel(entry.protocol), ...entry.groups].filter(Boolean).join(' · ')
}

export function convergeRelayOneEnabledModelIds(
  catalog: readonly RelayOneModelEntry[],
  selected: readonly string[] | null,
): string[] | null {
  if (selected === null) return null
  const live = new Set(catalog.filter(entry => entry.kind === 'chat').map(entry => entry.id))
  const wanted = new Set(selected)
  return catalog.filter(entry => entry.kind === 'chat' && wanted.has(entry.id) && live.has(entry.id)).map(entry => entry.id)
}

export function relayOneModelOptions(
  catalog: readonly RelayOneModelEntry[],
  settings: RelayOneSettings,
): RelayOneModelDto[] {
  const selected = settings.enabledModelIds === null ? null : new Set(convergeRelayOneEnabledModelIds(catalog, settings.enabledModelIds))
  return catalog.map(entry => ({
    id: entry.id,
    name: entry.name,
    kind: entry.kind,
    hint: describeRelayOneModel(entry),
    enabled: entry.kind === 'chat' && (selected === null || selected.has(entry.id)),
    groups: [...entry.groups],
    endpoints: [...entry.endpoints],
    protocol: entry.protocol,
    vendor: entry.vendor,
    description: entry.description,
    contextWindow: settings.contextWindowOverrides[entry.id] ?? entry.contextWindow,
    defaultContextWindow: entry.contextWindow,
    maxOutputTokens: entry.maxOutputTokens,
    reasoningEfforts: [...entry.reasoningEfforts],
    supportsImages: entry.supportsImages,
  }))
}

export function resolveRelayOneModel(
  catalog: readonly RelayOneModelEntry[],
  id: string,
): RelayOneModelEntry | undefined {
  const wanted = id.trim()
  return catalog.find(entry => entry.id === wanted)
}

export function relayOneCatalogGroups(catalog: readonly RelayOneModelEntry[]): string[] {
  return [...new Set(catalog.flatMap(entry => entry.groups))]
}

/** Stable content fingerprint; reference equality is not a change detector. */
export function relayOneCatalogFingerprint(catalog: readonly RelayOneModelEntry[]): string {
  return createHash('sha256').update(JSON.stringify(catalog)).digest('hex')
}

/** The production snapshot writer uses this exact record shape. */
export function persistedRelayOneModelRecord(entry: RelayOneModelEntry): Record<string, unknown> {
  return {
    id: entry.id, name: entry.name, kind: entry.kind, groups: [...entry.groups], endpoints: [...entry.endpoints],
    protocol: entry.protocol, vendor: entry.vendor, description: entry.description,
    contextWindow: entry.contextWindow, maxOutputTokens: entry.maxOutputTokens,
    reasoningEfforts: [...entry.reasoningEfforts], supportsImages: entry.supportsImages,
    parameterSchema: entry.parameterSchema,
  }
}

/** Parser paired with persistedRelayOneModelRecord; malformed snapshots are rejected as a whole. */
export function parsePersistedRelayOneModelEntries(value: unknown): RelayOneModelEntry[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const result: RelayOneModelEntry[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (!isRecord(raw)) return undefined
    const id = text(raw.id)
    const kind = raw.kind
    const protocol = raw.protocol
    if (id === null || seen.has(id) || !['chat', 'image', 'video'].includes(String(kind))) return undefined
    if (protocol !== null && !['openai-responses', 'openai-chat', 'anthropic'].includes(String(protocol))) return undefined
    const contextWindow = finiteNumber(raw.contextWindow)
    const maxOutputTokens = finiteNumber(raw.maxOutputTokens)
    if (contextWindow === null || contextWindow <= 0 || maxOutputTokens === null || maxOutputTokens <= 0) return undefined
    seen.add(id)
    const entry: RelayOneModelEntry = {
      id, name: text(raw.name) ?? id, kind: kind as RelayOneModelKind,
      groups: strings(raw.groups), endpoints: strings(raw.endpoints), protocol: protocol as RelayOneProtocol | null,
      vendor: text(raw.vendor), description: text(raw.description),
      // Local capability policy is recomputed on upgrades instead of freezing an old ladder.
      ...modelFacts(id, protocol as RelayOneProtocol | null),
      parameterSchema: isRecord(raw.parameterSchema) ? structuredClone(raw.parameterSchema) : null,
    }
    result.push(entry)
  }
  return result
}

export function isRelayOneProtocolUnsupported(status: number, detail: string): boolean {
  if (![400, 404, 405, 422].includes(status)) return false
  const normalized = detail.toLowerCase()
  if (/model_not_found|invalid token|insufficient|context|tool|argument|parameter/.test(normalized)
    && !/unsupported (?:api|endpoint|protocol)/.test(normalized)) return false
  return /unknown (?:endpoint|path)|unsupported (?:api|endpoint|protocol)|not support(?:ed|s)?(?: .*)?(?:responses|messages|chat completions)|no route|cannot be used with/.test(normalized)
}

export function fallbackRelayOneProtocol(entry: RelayOneModelEntry, current: RelayOneProtocol): RelayOneProtocol | null {
  if (current === 'openai-responses') {
    if (entry.endpoints.includes('anthropic')) return 'anthropic'
    if (entry.endpoints.includes('openai') || entry.endpoints.length === 0) return 'openai-chat'
  }
  if (current === 'anthropic' && entry.endpoints.includes('openai')) return 'openai-chat'
  return null
}
