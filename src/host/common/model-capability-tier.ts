/**
 * Exact route-scoped model capability tiers calibrated by cross-checking six
 * independent evidence sources (asOf: 2026-12):
 * 1. Composite intelligence: Artificial Analysis Intelligence Index v5
 * 2. Real-repo & CLI agent benchmarks: SWE-bench Pro, Terminal-Bench 4.x, DeepSWE v1.1, OSWorld 2.1
 * 3. Human blind preference: LMArena WebDev / Code Arena
 * 4. Long-context degradation resistance: MRCR v2 (8-needle), RULER, NoLiMa
 * 5. Developer production consensus: Claude Code, Codex CLI, Cursor, HN/Reddit workflows
 * 6. In-repo empirical runtime profiles (`open-models/profiles.ts`, `deepseek-v41-flash/`):
 *    models with documented long-turn spin/loop/schema failure modes stay in `standard`
 *    even when a single benchmark peaks high, so adaptive mode never strips needed guards.
 *
 * Tier criteria:
 * - `frontier`: passes all four cross-source gates (top-tier SWE-bench Pro / Terminal-Bench 4,
 *   strong MRCR/NoLiMa retention, top Arena/developer agent consensus, and no known chronic
 *   loop/schema defects in this harness). Strips Layer B nudges in `adaptive` mode; soft watermark +5%.
 * - `standard`: strong production workhorses, prior-gen flagships, and frontier open-weight models
 *   (also the conservative fallback for any unregistered model). Keeps steady guidance & baseline watermark.
 * - `lightweight`: fast/small/edge models with higher long-context decay. Pulls soft watermark -10%.
 *
 * OpenAI astronomical naming: Sol = largest flagship, Terra = balanced mid-tier, Luna = smallest/fastest.
 *
 * Invariant: never infer capability from broad prefixes or by stripping route
 * qualifiers (`:free`, date snapshots, `-highspeed`). Unregistered models always
 * return `undefined` and fall back conservatively to `standard`.
 */
import type { ModelCapabilityTier } from '../../shared/runtime-meter.ts'
import { runtimeModelId } from './runtime-model-id.ts'

export const EXACT_MODEL_TIERS: Readonly<Record<string, ModelCapabilityTier>> = Object.freeze({
  // Frontier tier: passes all 4 cross-source gates (coding agent, long-context retention,
  // human/developer consensus, and no documented chronic harness failure modes):
  // Anthropic 5.x + Opus 4.8 (SWE-bench Pro ~69.2%, strong MRCR v2 1M retention, Claude Code top consensus)
  'claude-fable-5-2': 'frontier',
  'claude-fable-5-1': 'frontier',
  'claude-fable-5': 'frontier',
  // OpenDesign spells the same Anthropic ids with dotted point versions.
  'claude-fable-5.2': 'frontier',
  'claude-opus-5-6': 'frontier',
  'claude-sonnet-5-6': 'frontier',
  'claude-opus-5-5': 'frontier',
  'claude-opus-5': 'frontier',
  'claude-opus-4-8': 'frontier',
  'claude-sonnet-5-5': 'frontier',
  'claude-sonnet-5': 'frontier',
  'claude-opus-5.6': 'frontier',
  'claude-sonnet-5.6': 'frontier',
  'claude-opus-5.5': 'frontier',
  'claude-opus-4.8': 'frontier',
  'claude-sonnet-5.5': 'frontier',
  // OpenAI Astra, Sol (flagship astronomical tier) & GPT-5.5 (MRCR v2 ~87.5%, Terminal-Bench leader)
  'gpt-6.3-astra': 'frontier',
  'gpt-6.2-astra': 'frontier',
  'gpt-6-astra': 'frontier',
  'gpt-6.2-sol': 'frontier',
  'gpt-6.1-sol': 'frontier',
  'gpt-6-sol': 'frontier',
  'gpt-5.6-sol': 'frontier',
  'gpt-5.5': 'frontier',
  // Google Gemini 4 flagships (Neon/Carbon/Argon: Arena & Terminal-Bench 4.1 61-65%, native 1M+ retention)
  'gemini-4-neon': 'frontier',
  'gemini-4-carbon': 'frontier',
  'gemini-4-argon': 'frontier',
  'gemini-4-hydrogen': 'standard',
  'gemini-helium': 'standard',

  // Standard tier: balanced workhorses, earlier-gen flagships, and top open-weight models
  // (including strong open-weights like Kimi K3.1 Pro, DeepSeek V4.1 Flash, MiniMax M4, GLM-5.4
  // whose in-repo runtime profiles document specific loop/spin/schema guards worth retaining):
  // OpenAI Terra mid-tier & earlier GPT-5.x/o3
  'gpt-6.2-terra': 'standard',
  'gpt-6.1-terra': 'standard',
  'gpt-6-terra': 'standard',
  'gpt-5.6-terra': 'standard',
  'gpt-5.4': 'standard',
  'gpt-5.3-codex': 'standard',
  'gpt-5.2-codex': 'standard',
  'gpt-5.2': 'standard',
  'gpt-5.1-codex-max': 'standard',
  'gpt-5.1-codex': 'standard',
  'gpt-5.1': 'standard',
  'gpt-5-codex': 'standard',
  'gpt-5': 'standard',
  'o3': 'standard',
  'o3-pro': 'standard',
  // Anthropic prior-gen 4.5-4.7
  'claude-opus-4-7': 'standard',
  'claude-opus-4-6': 'standard',
  'claude-opus-4-5': 'standard',
  'claude-opus-4-5-20251101': 'standard',
  'claude-sonnet-4-6': 'standard',
  'claude-sonnet-4-5': 'standard',
  'claude-sonnet-4-5-20250929': 'standard',
  // Google Gemini 2.5 / 3.x Pro
  'gemini-3.1-pro': 'standard',
  'gemini-3.1-pro-preview': 'standard',
  'gemini-3-pro': 'standard',
  'gemini-3-pro-preview': 'standard',
  'gemini-2.5-pro': 'standard',
  // xAI Grok (Grok 4.7 = 46)
  'grok-4.7': 'standard',
  'grok-4': 'standard',
  // MiniMax (M4 = 47), Qwen (Qwen4-Max = 43), GLM (GLM-5.4 = 42), Step (Step 5 = 40), Kimi K3.x
  'minimax-m4': 'standard',
  'minimax-m3': 'standard',
  'minimax-m3-free': 'standard',
  'minimax-m3:free': 'standard',
  'minimax-m2.7': 'standard',
  'minimax-m2.7-highspeed': 'standard',
  'minimax-m2.7-free': 'standard',
  'minimax-m2.5': 'standard',
  'qwen4-max': 'standard',
  'qwen4-max-preview': 'standard',
  'qwen4.0-max-preview': 'standard',
  'qwen3.8': 'standard',
  'qwen3.8-max': 'standard',
  'qwen3.8-max-prime': 'standard',
  'qwen3.8-max-0902': 'standard',
  'qwen3.8-2.4t-a95b': 'standard',
  'qwen3.7-max': 'standard',
  'qwen3.7-plus': 'standard',
  'qwen3.6-plus': 'standard',
  'qwen3.6-max-preview': 'standard',
  'qwen3.5': 'standard',
  'qwen3-vl-235b': 'standard',
  'qwen3-vl-235b-a22b-instruct': 'standard',
  'qwen3-vl-235b-a22b-thinking': 'standard',
  'glm-5.4': 'standard',
  'glm-5.3': 'standard',
  'glm-5.2': 'standard',
  'glm-5.1': 'standard',
  'glm-5': 'standard',
  'glm-5.0': 'standard',
  'glm-4.7': 'standard',
  'glm-4.6': 'standard',
  'glm-4.6v': 'standard',
  'glm-4.5': 'standard',
  'kimi-k3.1-pro': 'standard',
  'kimi-k3.1-pro-highspeed': 'standard',
  'kimi-k3.1': 'standard',
  'kimi-k3-1': 'standard',
  'kimi-k3-1-pro': 'standard',
  'kimi-k3-1-pro-highspeed': 'standard',
  'kimi-k3': 'standard',
  'kimi-k2.8-preview': 'standard',
  'kimi-k2.7-code': 'standard',
  'kimi-k2.7-code-highspeed': 'standard',
  'kimi-k2.6': 'standard',
  'kimi-k2.5': 'standard',
  'kimi-k2-thinking': 'standard',
  'step-5': 'standard',
  'step-5-preview': 'standard',
  'mimo-v2.6-pro': 'standard',
  'mimo-v2.6-pro-ultraspeed': 'standard',
  'mimo-v2.6': 'standard',
  'mimo-v2.5-pro': 'standard',
  'mimo-v2.5': 'standard',
  'longcat-2.5': 'standard',
  'longcat-2.0': 'standard',
  'longcat-2.0:free': 'standard',
  // Large open-weight families registered in open-models/identity.ts
  'hy4': 'standard',
  'hy4-preview': 'standard',
  'hy3': 'standard',
  'hy3-paid': 'standard',
  'gpt-oss': 'standard',
  'gpt-oss-120b': 'standard',
  'mistral-large-4': 'standard',
  'mistral-large-4-1t-a52b': 'standard',
  'mistral-large-4-1t-a52b-nvfp4': 'standard',
  'nemotron-3-ultra-550b-a55b': 'standard',
  'nvidia-nemotron-3-ultra-550b-a55b-bf16': 'standard',
  'nvidia-nemotron-3-ultra-550b-a55b-nvfp4': 'standard',
  'nemotron-3.5-super-vl': 'standard',
  'nvidia-nemotron-3.5-super-vl-120b-a12b-bf16': 'standard',
  'nvidia-nemotron-3.5-super-vl-120b-a12b-nvfp4': 'standard',
  'muse-spark-open': 'standard',
  'muse-spark-open-816b-a42b': 'standard',
  'openpangu-2.0-pro': 'standard',
  'ornith-1.5-122b': 'standard',
  'ornith-1.5-122b:free': 'standard',
  'beam-1.0': 'standard',
  'beam-1.0-501b-a23b': 'standard',
  'laguna-s-2.1': 'standard',
  'laguna-s-2.1-free': 'standard',
  'ergo-1.0': 'standard',
  // DeepSeek V4 Pro & V4.1 Flash (large MoE, DeepSWE 74-77% / AA ~39.5) + V3.x / R1
  'deepseek-v4-pro': 'standard',
  'deepseek-v4-pro-0813': 'standard',
  'deepseek-v4-pro-202606': 'standard',
  'deepseek-v4.1-flash': 'standard',
  'deepseek-v4.1-flash-1017': 'standard',
  'deepseek-v4.1-flash-1214': 'standard',
  'deepseek-v4.1-flash-free': 'standard',
  'deepseek-v4.1-flash-economy': 'standard',
  'deepseek-v4.1-flash-sg': 'standard',
  'deepseek-v4-flash': 'standard',
  'deepseek-v4-flash-0731': 'standard',
  'deepseek-v4-flash-fast': 'standard',
  'deepseek-v4-flash-vision-exp': 'standard',
  'deepseek-v3.2': 'standard',
  'deepseek-v3-2-volc': 'standard',
  'deepseek-v3.2-exp': 'standard',
  'deepseek-v3.2-speciale': 'standard',
  'deepseek-v3.1': 'standard',
  'deepseek-v3.1-terminus': 'standard',
  'deepseek-v3': 'standard',
  'deepseek-v3-0324': 'standard',
  'deepseek-r1': 'standard',
  'deepseek-r1-0528': 'standard',

  // Lightweight tier (AA Index v5 < 35: fast/small/edge tiers):
  // OpenAI Luna (smallest/fastest) & mini/nano variants
  'gpt-6.2-luna': 'lightweight',
  'gpt-6.1-luna': 'lightweight',
  'gpt-6-luna': 'lightweight',
  'gpt-5.6-luna': 'lightweight',
  'gpt-5.4-mini': 'lightweight',
  'gpt-5.4-nano': 'lightweight',
  'gpt-5.1-codex-mini': 'lightweight',
  'gpt-5-mini': 'lightweight',
  'gpt-5-nano': 'lightweight',
  'gpt-4.1-mini': 'lightweight',
  'gpt-4.1-nano': 'lightweight',
  'o4-mini': 'lightweight',
  // Anthropic Haiku
  'claude-haiku-5-5': 'lightweight',
  'claude-haiku-5.5': 'lightweight',
  'claude-haiku-4-5': 'lightweight',
  'claude-haiku-4-5-20251001': 'lightweight',
  // Google Flash & Gemma
  'gemini-3-flash': 'lightweight',
  'gemini-3.8-flash': 'lightweight',
  'gemini-3.7-flash': 'lightweight',
  'gemini-3.6-flash': 'lightweight',
  'gemini-3.5-flash': 'lightweight',
  'gemini-3.5-flash-lite': 'lightweight',
  'gemini-3.1-flash-lite': 'lightweight',
  'gemini-3-flash-preview': 'lightweight',
  'gemini-2.5-flash': 'lightweight',
  'gemini-2.5-flash-lite': 'lightweight',
  'gemma4': 'lightweight',
  'gemma4:e2b': 'lightweight',
  'gemma4:e4b': 'lightweight',
  'gemma-4-31b': 'lightweight',
  'gemma-4-31b-it': 'lightweight',
  'gemma-4-26b-a4b': 'lightweight',
  'gemma-4-26b-a4b-it': 'lightweight',
  'gemma-4-e4b': 'lightweight',
  'gemma-4-e4b-it': 'lightweight',
  'gemma-4-e2b': 'lightweight',
  'gemma-4-e2b-it': 'lightweight',
  // Compact / fast open-weight & regional models (Qwen4-35B-A3B = 25, Ling 3.2 Flash = 33, etc.)
  'qwen4-35b-a3b': 'lightweight',
  'qwen4-35b-a3b-fp8': 'lightweight',
  'qwen3.8-27b': 'lightweight',
  'qwen3.8-flash': 'lightweight',
  'qwen3.8-flash-next': 'lightweight',
  'qwen3.8-omni-flash': 'lightweight',
  'qwen3.7-flash': 'lightweight',
  'qwen3.6-flash': 'lightweight',
  'qwen3.5-35b-a3b': 'lightweight',
  'qwen3': 'lightweight',
  'qwen3-32b': 'lightweight',
  'qwen2.5': 'lightweight',
  'qwen2.5-32b-instruct': 'lightweight',
  'qwq': 'lightweight',
  'qwq-32b': 'lightweight',
  'glm-5.3-flash': 'lightweight',
  'glm-5.3-flashx': 'lightweight',
  'glm-5-turbo': 'lightweight',
  'glm-5.0-turbo': 'lightweight',
  'glm-5.2-fast': 'lightweight',
  'glm-4.5-air': 'lightweight',
  'minimax-m3.1-flash': 'lightweight',
  'minimax-m3.1-flash:free': 'lightweight',
  'step-3.5-flash': 'lightweight',
  'step-3.7-flash': 'lightweight',
  'mimo-v2.6-flash': 'lightweight',
  'mimo-v2.6-flash-free': 'lightweight',
  'ling-3.0-flash-sante': 'lightweight',
  'ling-3.0-flash-sante:free': 'lightweight',
  'ling-3.1-flash': 'lightweight',
  'ling-3.1-flash:free': 'lightweight',
  'ling-3.1-flash-1019': 'lightweight',
  'ling-3.1-flash-1019:free': 'lightweight',
  'ling-3.2-air': 'lightweight',
  'ling-3.2-air:free': 'lightweight',
  'hy4-flash': 'lightweight',
  'hy4.1-flash': 'lightweight',
  'muse-ember-1.0': 'lightweight',
  'muse-ember-1.1': 'lightweight',
  'openpangu-2.0-flash': 'lightweight',
  'inkling-small': 'lightweight',
  'gpt-oss-20b': 'lightweight',
})

/** Provider-scoped exact aliases so short gateway IDs never leak across lines. */
export const PROVIDER_SCOPED_TIERS: Readonly<Record<string, Readonly<Record<string, ModelCapabilityTier>>>> = Object.freeze({
  'ollama': Object.freeze({
    'gemma4:31b': 'lightweight',
    'gemma4:26b': 'lightweight',
    'qwen3:32b': 'lightweight',
    'qwen2.5:32b-instruct': 'lightweight',
    'qwq:32b': 'lightweight',
    'gpt-oss:20b': 'lightweight',
    'gpt-oss:120b': 'standard',
    'deepseek-r1:70b': 'standard',
  }),
  'opendesign': Object.freeze({
    'claude-fable-5.1': 'frontier',
    'deepseek-v4.1-flash-eco-1214': 'standard',
    // Same K3.2 Flash benchmark tier as the Kimi Code route, under the gateway's dotted-prefix id.
    'kimi-k3.2-flash': 'standard',
  }),
  'kimi-code': Object.freeze({
    'k3': 'standard',
    'k3-256k': 'standard',
    'k3.1-pro': 'standard',
    'k3.1-pro-highspeed': 'standard',
    // Official max-effort launch table tracks DeepSeek V4.1 Flash 1214 (standard), e.g. Terminal-Bench 4.1
    // 60.6 vs 61.1 and FrontierSWE v2 46.2 vs 39.7; below frontier models on long-horizon reasoning.
    'k3.2-flash': 'standard',
    'kimi-for-coding': 'standard',
    'kimi-for-coding-highspeed': 'standard',
  }),
  'minimax-code': Object.freeze({
    'minimax-m3.1-flash-preview': 'lightweight',
    'deepseek-flash': 'standard',
  }),
  'qoder': Object.freeze({
    'qwen3.7plus': 'standard',
    // Qoder's global live catalog carries Kimi-K3.2-Flash under the kmodel key.
    'kimi-k3.2-flash': 'standard',
  }),
  'workbuddy-subscription': Object.freeze({
    'kimi-k3.2-flash': 'standard',
    'kimi-k3.2-flash-paid': 'standard',
    'hy4.1-flash-paid': 'lightweight',
  }),
  'opencode-go': Object.freeze({
    'kimi-k3.2-flash': 'standard',
    'hy4-flash': 'lightweight',
  }),
  'relayone': Object.freeze({
    'gemini-4-argon-按次': 'frontier',
    'gemini-4-carbon-按次': 'frontier',
    'gemini-4-neon-按次': 'frontier',
    'gemini-4-hydrogen-按次': 'standard',
    'deepseek-flash': 'standard',
    'qwen-3.8-flash': 'lightweight',
    'kimi-k3.2-flash': 'standard',
  }),
  'command-code': Object.freeze({
    'beam:free': 'standard',
    'inkling': 'lightweight',
    'deepseek-v4.1-flash-fast': 'standard',
    'deepseek-v4.1-flash-ultrafast': 'standard',
  }),
  'opencode-zen': Object.freeze({
    'deepseek-v4.1-flash-fast': 'standard',
    'deepseek-v4.1-flash-ultra-fast': 'standard',
    'hy4-flash-free': 'lightweight',
  }),
  'tencent-tokenhub': Object.freeze({
    'deepseek-flash': 'standard',
  }),
  'doubao-work': Object.freeze({
    'seed-lite-7b': 'lightweight',
    'deepseek-v4-1-flash': 'standard',
    'kimi-k3-1-pro': 'standard',
    'kimi-k3-1-pro-highspeed': 'standard',
    'kimi-k3': 'standard',
    'glm-5-3': 'standard',
    'glm-5-3-flash': 'lightweight',
    'deepseek-v4-pro-ga': 'standard',
    'doubao-2-1-pro': 'standard',
    'glm-5-4': 'standard',
    'qwen4-max': 'standard',
    'qwen3-8-max': 'standard',
    'mimo-v2-6-flash': 'lightweight',
    'mimo-v2-6-pro': 'standard',
    'minimax-m4': 'standard',
  }),
})

/**
 * Resolve the exact capability tier for a `(model, provider)` pair.
 * Returns `undefined` for unregistered models so callers can distinguish
 * explicitly classified models from conservative defaults.
 */
export function resolveModelCapabilityTier(
  model: unknown,
  provider?: unknown,
): ModelCapabilityTier | undefined {
  if (typeof model !== 'string') return undefined
  const providerId = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  const normalized = runtimeModelId(model, providerId)
  if (normalized.length === 0) return undefined
  if (providerId.length > 0) {
    const scoped = PROVIDER_SCOPED_TIERS[providerId]
    if (scoped !== undefined) {
      const hit = scoped[normalized]
      if (hit !== undefined) return hit
    }
  }
  return EXACT_MODEL_TIERS[normalized]
}

/**
 * Effective capability tier with conservative `'standard'` fallback for unknown models.
 */
export function effectiveModelCapabilityTier(
  model: unknown,
  provider?: unknown,
): ModelCapabilityTier {
  return resolveModelCapabilityTier(model, provider) ?? 'standard'
}
