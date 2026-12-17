/**
 * Runtime prompt-cache lifetime resolution & observed hit-ratio liveness probe.
 *
 * Complements `prompt-cache-policy.ts` without mutating any built-in policy contract:
 * 1. Honors deployment overrides, recorded per-session write TTLs, and built-in policies.
 * 2. Covers official documented TTLs for built-in DSH routes (OpenAI 5m / GPT-5.6+ 30m,
 *    Anthropic 5m/1h, Kimi 25m, MiniMax 30m, Gemini 1h, Alibaba 5m) and Ollama's
 *    `OLLAMA_KEEP_ALIVE` duration (default 5m, negative = resident).
 * 3. Infers upstream model-family TTLs for registered models on multi-provider gateways (Copilot, RelayOne, etc.).
 * 4. Combines TTL countdown with real upstream `cacheReadTokens` hit-ratio telemetry so
 *    dynamic LRU providers (DeepSeek disk cache, GLM, MiMo, high-load Gemini) self-detect
 *    warm vs. evicted cache states accurately without guessing fixed timers.
 */
import { isCodexModelId } from '../../shared/model-catalog.ts'
import { resolveModelCapabilityTier } from './model-capability-tier.ts'
import { runtimeModelId } from './runtime-model-id.ts'
import { promptCachePolicyKey, promptCachePolicyOf, type PromptCacheOverrides } from './prompt-cache-policy.ts'
import { cacheExpiryLeadWindowMs } from '../runtime/compaction-gate.ts'

const SECOND_MS = 1_000
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const MAX_KEEP_ALIVE_MS = 30 * 24 * HOUR_MS

export const OLLAMA_DEFAULT_KEEP_ALIVE_MS = 5 * MINUTE_MS
const OBSERVED_MIN_PROMPT_TOKENS = 2_048
export const OBSERVED_WARM_HIT_RATIO = 0.5
const OBSERVED_PRIOR_WARM_RATIO = 0.6
const OBSERVED_EVICTED_HIT_RATIO = 0.25

const MULTI_UPSTREAM_GATEWAYS: ReadonlySet<string> = new Set([
  'copilot',
  'opencode-go',
  'opencode-zen',
  'relayone',
  'command-code',
  'cline-pass',
  'opendesign',
  'workbuddy-subscription',
  'codearts',
  'sub2api',
])

export type EffectiveCacheTtlSource =
  | 'override'
  | 'recorded'
  | 'policy'
  | 'ollama-keep-alive'
  | 'official-provider'
  | 'gateway-model'
  | 'unknown'

export interface EffectiveCacheTtl {
  /** Positive TTL in ms; `0` means immediately evicted (e.g. OLLAMA_KEEP_ALIVE=0). */
  readonly ttlMs?: number
  /** True when the model stays resident indefinitely (e.g. OLLAMA_KEEP_ALIVE=-1). */
  readonly infinite?: boolean
  readonly source: EffectiveCacheTtlSource
}

export interface EffectiveCacheTtlInput {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly recordedTtlMs?: number | undefined
  readonly overrides?: PromptCacheOverrides | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

function normalizedProvider(provider: string | undefined): string {
  return typeof provider === 'string' ? provider.trim().toLowerCase() : ''
}

function positiveMs(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

/**
 * Parse Ollama's `OLLAMA_KEEP_ALIVE` value (e.g. `"5m"`, `"30m"`, `"1h30m"`, `"300"`, `"-1"`, `"0"`).
 * Empty/unset falls back to Ollama's 5-minute default; negative values mean resident (`'infinite'`).
 */
export function parseOllamaKeepAliveMs(raw: string | number | undefined): number | 'infinite' {
  if (raw === undefined) return OLLAMA_DEFAULT_KEEP_ALIVE_MS
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return OLLAMA_DEFAULT_KEEP_ALIVE_MS
    if (raw < 0) return 'infinite'
    if (raw === 0) return 0
    return Math.min(MAX_KEEP_ALIVE_MS, Math.floor(raw * SECOND_MS))
  }
  const text = raw.trim().toLowerCase()
  if (text === '' || text.length > 64) return OLLAMA_DEFAULT_KEEP_ALIVE_MS
  if (/^-\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h)?$/.test(text)) return 'infinite'
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const secs = Number(text)
    if (!Number.isFinite(secs)) return OLLAMA_DEFAULT_KEEP_ALIVE_MS
    if (secs === 0) return 0
    return Math.min(MAX_KEEP_ALIVE_MS, Math.floor(secs * SECOND_MS))
  }
  // Go `time.ParseDuration` style segments: e.g. `1h30m`, `45s`, `500ms`.
  const segmentPattern = /(\d+(?:\.\d+)?)(ms|s|m|h)/g
  let matchedChars = 0
  let totalMs = 0
  let match: RegExpExecArray | null
  while ((match = segmentPattern.exec(text)) !== null) {
    if (match.index !== matchedChars) return OLLAMA_DEFAULT_KEEP_ALIVE_MS
    matchedChars += match[0].length
    const amount = Number(match[1])
    if (!Number.isFinite(amount)) return OLLAMA_DEFAULT_KEEP_ALIVE_MS
    const unit = match[2]
    if (unit === 'h') totalMs += amount * HOUR_MS
    else if (unit === 'm') totalMs += amount * MINUTE_MS
    else if (unit === 's') totalMs += amount * SECOND_MS
    else if (unit === 'ms') totalMs += amount
  }
  if (matchedChars !== text.length || matchedChars === 0) return OLLAMA_DEFAULT_KEEP_ALIVE_MS
  if (totalMs === 0) return 0
  return Math.min(MAX_KEEP_ALIVE_MS, Math.max(1, Math.floor(totalMs)))
}

/** Official OpenAI prompt cache baseline TTL by model generation (GPT-5.6+/6 Responses = 30m default). */
function openAiOfficialTtlMs(bareModel: string): number {
  if (/^gpt-(?:5\.6|6(?:\.\d+)?)(?:-|$)/.test(bareModel)) {
    return 30 * MINUTE_MS
  }
  if (/^gpt-5\.5(?:-|$)/.test(bareModel)) {
    return HOUR_MS
  }
  return 5 * MINUTE_MS
}

/** Exact model identity is route-scoped; a matching family prefix alone is not a registration. */
function isRegisteredModel(provider: string, bareModel: string): boolean {
  if (bareModel === '') return false
  return isCodexModelId(bareModel) || resolveModelCapabilityTier(bareModel, provider) !== undefined
}

function isRegisteredOpenAiModel(provider: string, bareModel: string): boolean {
  return /^(?:gpt-|o[134](?:-|$))/.test(bareModel) && isRegisteredModel(provider, bareModel)
}

/** Upstream model-family baseline TTL used for registered models on multi-upstream gateways when the gateway publishes none. */
function gatewayModelBaselineTtlMs(provider: string, bareModel: string): number | undefined {
  if (!isRegisteredModel(provider, bareModel)) return undefined
  if (bareModel.startsWith('claude-')) return 5 * MINUTE_MS
  if (/^(?:gpt-|o[134](?:-|$))/.test(bareModel)) return openAiOfficialTtlMs(bareModel)
  if (bareModel.startsWith('kimi-')) return 25 * MINUTE_MS
  if (bareModel.startsWith('minimax-')) return 30 * MINUTE_MS
  if (bareModel.startsWith('qwen')) return 5 * MINUTE_MS
  if (bareModel.startsWith('gemini-')) return HOUR_MS
  // DeepSeek / GLM / MiMo / Step use dynamic server-side LRU; leave unknown for hit-ratio liveness.
  return undefined
}

/**
 * Resolve the effective cache TTL for a `(provider, model)` pair across overrides,
 * recorded request tiers, built-in policies, official vendor docs, Ollama keep_alive,
 * and multi-provider gateway model inference.
 */
export function resolveEffectiveCacheTtl(input: EffectiveCacheTtlInput): EffectiveCacheTtl {
  const provider = normalizedProvider(input.provider)
  const bareModel = typeof input.model === 'string' ? runtimeModelId(input.model, provider) : ''
  if (provider === '') return { source: 'unknown' }

  const override = input.overrides?.[provider] ?? input.overrides?.[promptCachePolicyKey(provider)]
  const overrideTtl = positiveMs(override?.ttlMs)
  if (overrideTtl !== undefined) {
    return { ttlMs: overrideTtl, source: 'override' }
  }

  const recorded = positiveMs(input.recordedTtlMs)
  if (recorded !== undefined) {
    return { ttlMs: recorded, source: 'recorded' }
  }

  try {
    const builtIn = promptCachePolicyOf(provider, override)
    const policyTtl = positiveMs(builtIn.ttlMs)
    if (policyTtl !== undefined) {
      return { ttlMs: policyTtl, source: 'policy' }
    }
  } catch {
    // Ignore invalid policy lookup and continue to official fallbacks.
  }

  if (provider === 'ollama') {
    const keepAlive = parseOllamaKeepAliveMs((input.env ?? process.env)?.OLLAMA_KEEP_ALIVE)
    if (keepAlive === 'infinite') {
      return { infinite: true, source: 'ollama-keep-alive' }
    }
    return { ttlMs: keepAlive, source: 'ollama-keep-alive' }
  }

  if ((provider === 'openai' || provider === 'chatgpt-api' || provider === 'codex-chatgpt') && isRegisteredOpenAiModel(provider, bareModel)) {
    return { ttlMs: openAiOfficialTtlMs(bareModel), source: 'official-provider' }
  }
  if (provider === 'anthropic') {
    return { ttlMs: 5 * MINUTE_MS, source: 'official-provider' }
  }
  if (provider === 'kimi' || provider === 'moonshot') {
    return { ttlMs: 25 * MINUTE_MS, source: 'official-provider' }
  }
  if (provider === 'minimax') {
    return { ttlMs: 30 * MINUTE_MS, source: 'official-provider' }
  }
  if (provider === 'alibaba-token-plan') {
    return { ttlMs: 5 * MINUTE_MS, source: 'official-provider' }
  }
  if (provider === 'gemini' || provider === 'google') {
    return { ttlMs: HOUR_MS, source: 'official-provider' }
  }
  // DeepSeek (disk LRU), GLM, MiMo, Tencent TokenHub publish no fixed timer; rely on hit-ratio liveness.
  if (MULTI_UPSTREAM_GATEWAYS.has(provider)) {
    const inferred = gatewayModelBaselineTtlMs(provider, bareModel)
    if (inferred !== undefined) {
      return { ttlMs: inferred, source: 'gateway-model' }
    }
  }

  return { source: 'unknown' }
}

export type SessionCacheLivenessState = 'warm' | 'expiring' | 'cold' | 'unknown'

export type SessionCacheLivenessReason =
  | 'route-switched'
  | 'infinite-ttl'
  | 'zero-ttl'
  | 'observed-miss-drop'
  | 'observed-warm-hit'
  | 'ttl-expired'
  | 'ttl-expiring'
  | 'within-ttl'
  | 'unknown'

export interface SessionCacheLivenessInput {
  readonly ttl: EffectiveCacheTtl
  readonly lastActiveAt?: number | undefined
  readonly now: number
  readonly routeSwitched?: boolean | undefined
  /** Latest real upstream cache hit ratio in [0, 1]. */
  readonly latestHitRatio?: number | undefined
  /** Previous turn's real upstream cache hit ratio in [0, 1]. */
  readonly previousHitRatio?: number | undefined
  /** Prompt token count of the latest turn (avoids misclassifying tiny prompts < 2048 tokens). */
  readonly latestPromptTokens?: number | undefined
}

export interface SessionCacheLiveness {
  readonly state: SessionCacheLivenessState
  readonly reason: SessionCacheLivenessReason
  readonly remainingMs?: number
  readonly effectiveTtlMs?: number
}

function validRatio(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined
}

/**
 * Dual-track cache liveness check combining effective TTL countdown with real
 * upstream `cacheReadTokens` hit-ratio telemetry.
 */
export function evaluateSessionCacheLiveness(
  input: SessionCacheLivenessInput,
): SessionCacheLiveness {
  if (input.routeSwitched === true) {
    return { state: 'cold', reason: 'route-switched' }
  }

  const latestHit = validRatio(input.latestHitRatio)
  const prevHit = validRatio(input.previousHitRatio)
  const sufficientPrompt = typeof input.latestPromptTokens === 'number'
    && Number.isFinite(input.latestPromptTokens)
    && input.latestPromptTokens >= OBSERVED_MIN_PROMPT_TOKENS
  const observedEviction = sufficientPrompt
    && prevHit !== undefined && prevHit >= OBSERVED_PRIOR_WARM_RATIO
    && latestHit !== undefined && latestHit < OBSERVED_EVICTED_HIT_RATIO

  if (input.ttl.ttlMs === 0) {
    return { state: 'cold', reason: 'zero-ttl', effectiveTtlMs: 0 }
  }
  if (observedEviction) {
    return {
      state: 'cold',
      reason: 'observed-miss-drop',
      ...(input.ttl.ttlMs === undefined ? {} : { effectiveTtlMs: input.ttl.ttlMs }),
    }
  }
  if (input.ttl.infinite === true) {
    return { state: 'warm', reason: 'infinite-ttl' }
  }

  const ttlMs = positiveMs(input.ttl.ttlMs)
  if (ttlMs !== undefined && typeof input.lastActiveAt === 'number' && Number.isFinite(input.lastActiveAt) && input.lastActiveAt > 0) {
    const age = input.now - input.lastActiveAt
    if (age >= ttlMs) {
      return { state: 'cold', reason: 'ttl-expired', remainingMs: 0, effectiveTtlMs: ttlMs }
    }
    if (age >= 0) {
      const remainingMs = ttlMs - age
      const leadMs = cacheExpiryLeadWindowMs(ttlMs)
      if (leadMs > 0 && remainingMs <= leadMs) {
        return { state: 'expiring', reason: 'ttl-expiring', remainingMs, effectiveTtlMs: ttlMs }
      }
      return { state: 'warm', reason: 'within-ttl', remainingMs, effectiveTtlMs: ttlMs }
    }
  }

  // Dynamic LRU providers with no fixed TTL: infer warmth from observed upstream hit ratio.
  if (sufficientPrompt && latestHit !== undefined && latestHit >= OBSERVED_WARM_HIT_RATIO) {
    return { state: 'warm', reason: 'observed-warm-hit' }
  }

  return {
    state: 'unknown',
    reason: 'unknown',
    ...(ttlMs === undefined ? {} : { effectiveTtlMs: ttlMs }),
  }
}
