/**
 * 精简思考示范的模型与路由契约。
 *
 * 这里只列已实测能把示范作为历史思考回放的模型；具体供应商与模型组合由宿主
 * 从 LLM 注册表生成，再按模型识别与线路承载能力过滤。新增模型时，必须同时补上
 * 模型识别、线路承载证据和对应测试，不能把这里当能力推断表。
 */
export const REASONING_SEED_MODEL_IDS = [
  'deepseek-v41-flash',
  'minimax-m4',
  'glm-5.4',
] as const

/** 一个可配置的精简思考示范模型家族。 */
export type ReasoningSeedModelId = (typeof REASONING_SEED_MODEL_IDS)[number]

/** 精简思考示范目录的浏览器相对路径。 */
export const REASONING_SEED_ROUTES_RELATIVE_PATH = 'api/dsh-chatgpt-subscription/reasoning-seed/routes'

/** 精简思考示范目录的宿主绝对路径。 */
export const REASONING_SEED_ROUTES_PATH = '/' + REASONING_SEED_ROUTES_RELATIVE_PATH

/** 用户选中的一个具体供应商模型路线。 */
export interface ReasoningSeedTarget {
  /** 供应商路由 id，例如 `qoder`。 */
  readonly provider: string
  /** 该路线目录里的模型 id，例如 `MiniMax-M4`。 */
  readonly model: string
}
/**
 * 未写任何示范配置时的默认路线。
 *
 * CodeArts 的 DeepSeek V4.1 Flash 默认使用精简思考示范；用户写入空数组即可关闭，
 * 旧的 DeepSeek/MiniMax 开关只要有一个开启仍会完全接管默认值。
 */
export const DEFAULT_REASONING_SEED_TARGETS: readonly ReasoningSeedTarget[] = [
  { provider: 'codearts', model: 'deepseek-v4.1-flash' },
]

/** 二级配置页展示的一条路线。 */
export interface ReasoningSeedRouteOption extends ReasoningSeedTarget {
  /** 供应商显示名。 */
  readonly providerName: string
  /** 模型显示名。 */
  readonly modelName: string
  /** 已知的示范模型家族；目录里的其他模型不填。 */
  readonly family?: ReasoningSeedModelId
  /** 旧布尔开关是否默认覆盖这条已验证路线。 */
  readonly legacyDefault: boolean
}

/**
 * 判断一个值是否是可配置的示范模型 id。
 * @param value - 任意配置值。
 * @returns 是清单内的模型 id 时返回 true。
 */
export function isReasoningSeedModelId(value: unknown): value is ReasoningSeedModelId {
  return typeof value === 'string' && (REASONING_SEED_MODEL_IDS as readonly string[]).includes(value)
}

/**
 * 生成一条供应商模型路线的稳定键。
 * @param target - 供应商与模型 id。
 * @returns 用于去重与比较的键。
 */
export function reasoningSeedTargetKey(target: ReasoningSeedTarget): string {
  return `${target.provider.trim().toLowerCase()}\u0000${target.model.trim()}`
}

/**
 * 过滤、去重并保留顺序的目标路线。
 * @param value - 配置或快照里的原始数组。
 * @returns 合法的供应商模型路线；未知结构与重复项被丢弃。
 */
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

/**
 * 判断一个值是否是一条完整的目录路线。
 * @param value - 路由响应里的任意条目。
 * @returns 字段齐全时返回 true。
 */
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
