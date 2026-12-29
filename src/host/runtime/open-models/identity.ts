import { runtimeModelId } from '../../common/runtime-model-id.ts'
import { isDeepSeekV41Flash } from '../deepseek-v41-flash/match.ts'

export type OpenModelFamily =
  | 'kimi-k2'
  | 'kimi-k28'
  | 'kimi-k3'
  | 'kimi-k31'
  | 'kimi-k32-flash'
  | 'glm-4'
  | 'glm-5'
  | 'glm-52'
  | 'glm-53-flash'
  | 'glm-54'
  | 'deepseek-v3'
  | 'deepseek-r1'
  | 'deepseek-v32'
  | 'deepseek-v4'
  | 'minimax-m2'
  | 'minimax-m3'
  | 'minimax-m4'
  | 'qwen-dense'
  | 'qwen-open'
  | 'step-3'
  | 'step-5'
  | 'mimo-open'
  | 'ling-open'
  | 'hunyuan-hy3'
  | 'hunyuan-hy4'
  | 'hunyuan-hy41-flash'
  | 'longcat-open'
  | 'gpt-oss'
  | 'mistral-large-4'
  | 'nemotron-open'
  | 'muse-spark-open'
  | 'openpangu-2'
  | 'ornith-open'
  | 'beam-open'
  | 'inkling-open'
  | 'laguna-open'
  | 'gemma-4'

/**
 * Exact model-family identity for runtime tactics. This is not a wire alias resolver:
 * provider adapters keep their own wire IDs, budgets and live-catalog overrides.
 */
export const EXACT_FAMILIES: Readonly<Record<string, OpenModelFamily>> = Object.freeze({
  'kimi-k2.5': 'kimi-k2',
  'kimi-k2.6': 'kimi-k2',
  'kimi-k2.7-code': 'kimi-k2',
  'kimi-k2.7-code-highspeed': 'kimi-k2',
  'kimi-k2-thinking': 'kimi-k2',
  'kimi-k2.8-preview': 'kimi-k28',
  'kimi-k3': 'kimi-k3',
  'kimi-k3.1': 'kimi-k31',
  'kimi-k3.1-pro': 'kimi-k31',
  'kimi-k3.1-pro-highspeed': 'kimi-k31',
  'kimi-k3-1': 'kimi-k31',
  'kimi-k3-1-pro': 'kimi-k31',
  'kimi-k3-1-pro-highspeed': 'kimi-k31',
  'glm-4.5': 'glm-4',
  'glm-4.5-air': 'glm-4',
  'glm-4.6': 'glm-4',
  'glm-4.6v': 'glm-4',
  'glm-4.7': 'glm-4',
  'glm-5': 'glm-5',
  'glm-5.0': 'glm-5',
  'glm-5-turbo': 'glm-5',
  'glm-5.0-turbo': 'glm-5',
  'glm-5.1': 'glm-5',
  'glm-5.2': 'glm-52',
  'glm-5.2-fast': 'glm-52',
  'glm-5.3': 'glm-52',
  'glm-5.3-flash': 'glm-53-flash',
  'glm-5.3-flashx': 'glm-53-flash',
  'glm-5.4': 'glm-54',
  'deepseek-v3': 'deepseek-v3',
  'deepseek-v3-0324': 'deepseek-v3',
  'deepseek-v3.1': 'deepseek-v3',
  'deepseek-v3.1-terminus': 'deepseek-v3',
  'deepseek-r1': 'deepseek-r1',
  'deepseek-r1-0528': 'deepseek-r1',
  'deepseek-v3.2': 'deepseek-v32',
  'deepseek-v3-2-volc': 'deepseek-v32',
  'deepseek-v3.2-exp': 'deepseek-v32',
  'deepseek-v3.2-speciale': 'deepseek-v32',
  'deepseek-v4-pro': 'deepseek-v4',
  'deepseek-v4-pro-0813': 'deepseek-v4',
  'deepseek-v4-pro-202606': 'deepseek-v4',
  'deepseek-v4-flash': 'deepseek-v4',
  'deepseek-v4-flash-0731': 'deepseek-v4',
  'deepseek-v4-flash-fast': 'deepseek-v4',
  'deepseek-v4-flash-vision-exp': 'deepseek-v4',
  'minimax-m2.5': 'minimax-m2',
  'minimax-m2.7': 'minimax-m2',
  'minimax-m2.7-highspeed': 'minimax-m2',
  'minimax-m2.7-free': 'minimax-m2',
  'minimax-m3': 'minimax-m3',
  'minimax-m3-free': 'minimax-m3',
  'minimax-m3:free': 'minimax-m3',
  'minimax-m3.1-flash': 'minimax-m3',
  'minimax-m3.1-flash:free': 'minimax-m3',
  'minimax-m4': 'minimax-m4',
  'qwen2.5': 'qwen-dense',
  'qwen2.5-32b-instruct': 'qwen-dense',
  'qwen3': 'qwen-dense',
  'qwen3-32b': 'qwen-dense',
  'qwen3-vl-235b': 'qwen-dense',
  'qwen3-vl-235b-a22b-instruct': 'qwen-dense',
  'qwen3-vl-235b-a22b-thinking': 'qwen-dense',
  'qwq': 'qwen-dense',
  'qwq-32b': 'qwen-dense',
  'qwen3.5': 'qwen-open',
  'qwen3.5-35b-a3b': 'qwen-open',
  'qwen3.6-flash': 'qwen-open',
  'qwen3.6-plus': 'qwen-open',
  'qwen3.6-max-preview': 'qwen-open',
  'qwen3.7-flash': 'qwen-open',
  'qwen3.7-plus': 'qwen-open',
  'qwen3.7-max': 'qwen-open',
  'qwen3.8': 'qwen-open',
  'qwen3.8-27b': 'qwen-open',
  'qwen3.8-flash': 'qwen-open',
  'qwen3.8-flash-next': 'qwen-open',
  'qwen3.8-omni-flash': 'qwen-open',
  'qwen3.8-max': 'qwen-open',
  'qwen3.8-max-prime': 'qwen-open',
  'qwen3.8-max-0902': 'qwen-open',
  'qwen3.8-2.4t-a95b': 'qwen-open',
  'qwen4-max': 'qwen-open',
  'qwen4-max-preview': 'qwen-open',
  'qwen4.0-max-preview': 'qwen-open',
  'qwen4-35b-a3b': 'qwen-open',
  'qwen4-35b-a3b-fp8': 'qwen-open',
  'step-3.5-flash': 'step-3',
  'step-3.7-flash': 'step-3',
  'step-5': 'step-5',
  'step-5-preview': 'step-5',
  'mimo-v2.5': 'mimo-open',
  'mimo-v2.5-pro': 'mimo-open',
  'mimo-v2.6': 'mimo-open',
  'mimo-v2.6-flash': 'mimo-open',
  'mimo-v2.6-flash-free': 'mimo-open',
  'mimo-v2.6-pro': 'mimo-open',
  'mimo-v2.6-pro-ultraspeed': 'mimo-open',
  'ling-3.0-flash-sante': 'ling-open',
  'ling-3.0-flash-sante:free': 'ling-open',
  'ling-3.1-flash': 'ling-open',
  'ling-3.1-flash:free': 'ling-open',
  'ling-3.1-flash-1019': 'ling-open',
  'ling-3.1-flash-1019:free': 'ling-open',
  'ling-3.2-air': 'ling-open',
  'ling-3.2-air:free': 'ling-open',
  'hy3': 'hunyuan-hy3',
  'hy3-paid': 'hunyuan-hy3',
  'hy4': 'hunyuan-hy4',
  'hy4-preview': 'hunyuan-hy4',
  'hy4-flash': 'hunyuan-hy4',
  'hy4.1-flash': 'hunyuan-hy41-flash',
  'longcat-2.0': 'longcat-open',
  'longcat-2.0:free': 'longcat-open',
  'longcat-2.5': 'longcat-open',
  'gpt-oss': 'gpt-oss',
  'gpt-oss-20b': 'gpt-oss',
  'gpt-oss-120b': 'gpt-oss',
  'mistral-large-4': 'mistral-large-4',
  'mistral-large-4-1t-a52b': 'mistral-large-4',
  'mistral-large-4-1t-a52b-nvfp4': 'mistral-large-4',
  'nemotron-3-ultra-550b-a55b': 'nemotron-open',
  'nvidia-nemotron-3-ultra-550b-a55b-bf16': 'nemotron-open',
  'nvidia-nemotron-3-ultra-550b-a55b-nvfp4': 'nemotron-open',
  'nemotron-3.5-super-vl': 'nemotron-open',
  'nvidia-nemotron-3.5-super-vl-120b-a12b-bf16': 'nemotron-open',
  'nvidia-nemotron-3.5-super-vl-120b-a12b-nvfp4': 'nemotron-open',
  // Only the open-weight Muse Spark release belongs here; Muse Spark 1.x and Muse Wonder are closed API models.
  'muse-spark-open': 'muse-spark-open',
  'muse-spark-open-816b-a42b': 'muse-spark-open',
  'openpangu-2.0-pro': 'openpangu-2',
  'openpangu-2.0-flash': 'openpangu-2',
  'ornith-1.5-122b': 'ornith-open',
  'ornith-1.5-122b:free': 'ornith-open',
  'beam-1.0': 'beam-open',
  'beam-1.0-501b-a23b': 'beam-open',
  'inkling-small': 'inkling-open',
  'laguna-s-2.1': 'laguna-open',
  'laguna-s-2.1-free': 'laguna-open',
  'gemma4': 'gemma-4',
  'gemma4:e2b': 'gemma-4',
  'gemma4:e4b': 'gemma-4',
  'gemma-4-31b': 'gemma-4',
  'gemma-4-31b-it': 'gemma-4',
  'gemma-4-26b-a4b': 'gemma-4',
  'gemma-4-26b-a4b-it': 'gemma-4',
  'gemma-4-e4b': 'gemma-4',
  'gemma-4-e4b-it': 'gemma-4',
  'gemma-4-e2b': 'gemma-4',
  'gemma-4-e2b-it': 'gemma-4',
})

/** Provider-scoped aliases kept out of `EXACT_FAMILIES` so short or gateway-specific names cannot leak across lines. */
export const PROVIDER_SCOPED_FAMILIES: Readonly<Record<string, Readonly<Record<string, OpenModelFamily>>>> = Object.freeze({
  'ollama': Object.freeze({
    'gemma4:31b': 'gemma-4',
    'gemma4:26b': 'gemma-4',
    'qwen3:32b': 'qwen-dense',
    'qwen2.5:32b-instruct': 'qwen-dense',
    'qwq:32b': 'qwen-dense',
    'gpt-oss:20b': 'gpt-oss',
    'gpt-oss:120b': 'gpt-oss',
    'deepseek-r1:70b': 'deepseek-r1',
  }),
  'kimi-code': Object.freeze({
    'k3': 'kimi-k3',
    'k3-256k': 'kimi-k3',
    'k3.1-pro': 'kimi-k31',
    'k3.1-pro-highspeed': 'kimi-k31',
    'k3.2-flash': 'kimi-k32-flash',
    'kimi-for-coding': 'kimi-k28',
    'kimi-for-coding-highspeed': 'kimi-k2',
  }),
  'qoder': Object.freeze({
    'qwen3.7plus': 'qwen-open',
    'kimi-k3.2-flash': 'kimi-k32-flash',
  }),
  'workbuddy-subscription': Object.freeze({
    'kimi-k3.2-flash': 'kimi-k32-flash',
    'kimi-k3.2-flash-paid': 'kimi-k32-flash',
    // The paid row is the gateway's billing alias for the same Hy4.1 flash model.
    'hy4.1-flash-paid': 'hunyuan-hy41-flash',
  }),
  'opencode-go': Object.freeze({
    'kimi-k3.2-flash': 'kimi-k32-flash',
    // Go kept the Hy4 flash wire id when it replaced the serving model with Hy4.1 flash.
    'hy4-flash': 'hunyuan-hy41-flash',
  }),
  'opencode-zen': Object.freeze({
    // Zen's free tier also kept the legacy canonical id while renaming the served model.
    'hy4-flash-free': 'hunyuan-hy41-flash',
  }),
  'relayone': Object.freeze({
    'qwen-3.8-flash': 'qwen-open',
    'kimi-k3.2-flash': 'kimi-k32-flash',
  }),
  'opendesign': Object.freeze({
    'kimi-k3.2-flash': 'kimi-k32-flash',
  }),
  'command-code': Object.freeze({
    'beam:free': 'beam-open',
    'inkling': 'inkling-open',
  }),
  'minimax-code': Object.freeze({
    'minimax-m3.1-flash-preview': 'minimax-m3',
  }),
  // The Doubao Work menu deliberately uses hyphenated stable ids. Reuse only
  // families whose names map exactly to an existing profile; unknown/dynamic
  // rows stay on the generic path.
  'doubao-work': Object.freeze({
    'kimi-k3-1-pro': 'kimi-k31',
    'kimi-k3-1-pro-highspeed': 'kimi-k31',
    'kimi-k3': 'kimi-k3',
    'glm-5-3': 'glm-52',
    'glm-5-3-flash': 'glm-53-flash',
    'glm-5-4': 'glm-54',
    'deepseek-v4-pro-ga': 'deepseek-v4',
    'qwen4-max': 'qwen-open',
    'qwen3-8-max': 'qwen-open',
    'minimax-m4': 'minimax-m4',
  }),
})

export function bareOpenModelId(model: string): string {
  return runtimeModelId(model)
}

export function matchOpenModelFamily(model: unknown, provider?: unknown): OpenModelFamily | undefined {
  if (typeof model !== 'string' || isDeepSeekV41Flash(model, provider)) return undefined
  const providerId = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  const name = runtimeModelId(model, providerId)
  if (name.length === 0) return undefined
  const scopedFamilies = providerId.length > 0 ? PROVIDER_SCOPED_FAMILIES[providerId] : undefined
  if (scopedFamilies !== undefined) {
    const aliasFamily = scopedFamilies[name]
    if (aliasFamily !== undefined) return aliasFamily
  }
  return EXACT_FAMILIES[name]
}

export function isOpenModelFamily(model: unknown, family: OpenModelFamily, provider?: unknown): boolean {
  return matchOpenModelFamily(model, provider) === family
}

export function isAnyOpenModelFamily(model: unknown, families: readonly OpenModelFamily[], provider?: unknown): boolean {
  const matched = matchOpenModelFamily(model, provider)
  return matched !== undefined && families.includes(matched)
}
