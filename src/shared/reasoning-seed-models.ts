/**
 * 仅列已实测能把示范作为历史思考回放的模型；具体供应商/模型组合由宿主从
 * LLM 注册表生成并按识别与线路承载能力过滤。新增模型必须同时补识别、承载
 * 证据和测试，不能把这里当能力推断表。
 */
export const REASONING_SEED_MODEL_IDS = [
  'deepseek-v41-flash',
  'minimax-m4',
  'glm-5.4',
] as const

export type ReasoningSeedModelId = (typeof REASONING_SEED_MODEL_IDS)[number]

export const REASONING_SEED_ROUTES_RELATIVE_PATH = 'api/dsh-chatgpt-subscription/reasoning-seed/routes'

export const REASONING_SEED_ROUTES_PATH = '/' + REASONING_SEED_ROUTES_RELATIVE_PATH

export interface ReasoningSeedTarget {
  readonly provider: string
  readonly model: string
}
/**
 * CodeArts 的 DeepSeek V4.1 Flash 默认使用精简思考示范；写入空数组可关闭，
 * 旧 DeepSeek/MiniMax 开关只要有一个开启仍会完全接管默认值。
 */
export const DEFAULT_REASONING_SEED_TARGETS: readonly ReasoningSeedTarget[] = [
  { provider: 'codearts', model: 'deepseek-v4.1-flash' },
]

export interface ReasoningSeedRouteOption extends ReasoningSeedTarget {
  readonly providerName: string
  readonly modelName: string
  readonly family?: ReasoningSeedModelId
  readonly legacyDefault: boolean
}

export function isReasoningSeedModelId(value: unknown): value is ReasoningSeedModelId {
  return typeof value === 'string' && (REASONING_SEED_MODEL_IDS as readonly string[]).includes(value)
}

export function reasoningSeedTargetKey(target: ReasoningSeedTarget): string {
  return `${target.provider.trim().toLowerCase()}\u0000${target.model.trim()}`
}

/** 过滤、去重并保留顺序；未知结构与重复项丢弃。 */
export function parseReasoningSeedTargets(value: unknown): ReasoningSeedTarget[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const targets: ReasoningSeedTarget[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const candidate = entry as { provider?: unknown; model?: unknown }
    if (typeof candidate.provider !== 'string' || typeof candidate.model !== 'string') continue
    const provider = candidate.provider.trim()
    const model = candidate.model.trim()
    if (provider === '' || model === '') continue
    const target = { provider, model }
    const key = reasoningSeedTargetKey(target)
    if (seen.has(key)) continue
    seen.add(key)
    targets.push(target)
  }
  return targets
}

export function isReasoningSeedRouteOption(value: unknown): value is ReasoningSeedRouteOption {
  if (typeof value !== 'object' || value === null) return false
  const route = value as Record<string, unknown>
  return typeof route.provider === 'string' && route.provider !== ''
    && typeof route.model === 'string' && route.model !== ''
    && typeof route.providerName === 'string'
    && typeof route.modelName === 'string'
    && (route.family === undefined || isReasoningSeedModelId(route.family))
    && typeof route.legacyDefault === 'boolean'
}
