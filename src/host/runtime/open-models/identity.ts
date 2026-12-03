import { isDeepSeekV41Flash } from '../deepseek-v41-flash/match.ts'

export type OpenModelFamily =
  | 'kimi-k2'
  | 'kimi-k28'
  | 'kimi-k3'
  | 'kimi-k31'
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
  | 'longcat-open'
  | 'gpt-oss'

/**
 * Exact model-family identity for runtime tactics. This is not a wire alias resolver:
 * provider adapters keep their own wire IDs, budgets and live-catalog overrides.
 */
const EXACT_FAMILIES: Readonly<Record<string, OpenModelFamily>> = Object.freeze({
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
  'hy3': 'hunyuan-hy3',
  'hy3-paid': 'hunyuan-hy3',
  'hy4': 'hunyuan-hy4',
  'hy4-preview': 'hunyuan-hy4',
  'hy4-flash': 'hunyuan-hy4',
  'longcat-2.0': 'longcat-open',
  'longcat-2.0:free': 'longcat-open',
  'longcat-2.5': 'longcat-open',
  'gpt-oss': 'gpt-oss',
  'gpt-oss-20b': 'gpt-oss',
  'gpt-oss-120b': 'gpt-oss',
})

const KIMI_CODE_FAMILIES: Readonly<Record<string, OpenModelFamily>> = Object.freeze({
  'k3': 'kimi-k3',
  'k3-256k': 'kimi-k3',
  'k3.1-pro': 'kimi-k31',
  'k3.1-pro-highspeed': 'kimi-k31',
  'kimi-for-coding': 'kimi-k28',
  'kimi-for-coding-highspeed': 'kimi-k2',
})

function normalizedModelName(model: string): string {
  const trimmed = model.trim().toLowerCase()
  const slash = trimmed.lastIndexOf('/')
  let name = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim()
  name = name.replace(/\[(?:1m|256k)\]$/i, '')
  // Ollama size/quant tags do not change the model family; route suffixes such as :free do.
  name = name.replace(/:(?:latest|\d+(?:\.\d+)?b(?:-[a-z0-9._-]+)?|q\d+[a-z0-9._-]*)$/i, '')
  return name
}

export function bareOpenModelId(model: string): string {
  return normalizedModelName(model)
}

export function matchOpenModelFamily(model: unknown, provider?: unknown): OpenModelFamily | undefined {
  if (typeof model !== 'string' || isDeepSeekV41Flash(model, provider)) return undefined
  const name = normalizedModelName(model)
  if (name.length === 0) return undefined
  const providerId = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  if (providerId === 'kimi-code') {
    const aliasFamily = KIMI_CODE_FAMILIES[name]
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
