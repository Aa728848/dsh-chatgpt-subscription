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

export type WorkBuddyReasoningSeedMode = 'reasoning' | 'visible'

/**
 * WorkBuddy carries the seed on every concrete Chat model except the product exclusions. DeepSeek
 * ignores both reasoning fields, so its rows use visible assistant content. Signed/encrypted families
 * stay off entirely, and dynamic routes stay off because their target is unknown.
 */
const WORKBUDDY_DYNAMIC_ROUTES: ReadonlySet<string> = new Set([
  'auto', 'default', 'default-model', 'fast-model', 'balanced-model', 'primary-model',
])

/**
 * DeepSeek V4.1 Flash's visible-content seed did not improve reasoning in use, so both regional ids
 * stay off. Other WorkBuddy DeepSeek models keep their visible carriage.
 */
const WORKBUDDY_SEED_DISABLED_MODELS: ReadonlySet<string> = new Set([
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-sg',
])

export function workBuddyReasoningSeedMode(model: unknown): WorkBuddyReasoningSeedMode | undefined {
  if (typeof model !== 'string') return undefined
  const id = model.trim().toLowerCase()
  if (id === '' || WORKBUDDY_DYNAMIC_ROUTES.has(id)) return undefined
  const leaf = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  if (leaf.includes('image') || leaf.includes('video')) return undefined
  if (/^(?:kimi|k[23](?:$|[-.])|step|qwen|qwq)/.test(leaf)) return undefined
  if (/^(?:openai|gpt|claude|anthropic|gemini|google|codex|grok|xai)/.test(leaf) || /^o[134](?:$|[-.])/.test(leaf)) return undefined
  if (WORKBUDDY_SEED_DISABLED_MODELS.has(leaf)) return undefined
  if (leaf.startsWith('deepseek')) return 'visible'
  return 'reasoning'
}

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

/**
 * 供应商当前能否提供示范目录：disabled 表示未注册（已关闭或未安装），blocked 表示
 * 已注册但当前设置下不承载示范。设置页据此给已保存路线显示真实名称与状态。
 */
export type ReasoningSeedProviderState = 'ready' | 'pending' | 'failed' | 'blocked' | 'disabled'

export interface ReasoningSeedProviderInfo {
  readonly id: string
  readonly name: string
  readonly state: ReasoningSeedProviderState
}

const PROVIDER_STATES: readonly string[] = ['ready', 'pending', 'failed', 'blocked', 'disabled']

export function isReasoningSeedProviderInfo(value: unknown): value is ReasoningSeedProviderInfo {
  if (typeof value !== 'object' || value === null) return false
  const info = value as { id?: unknown; name?: unknown; state?: unknown }
  return typeof info.id === 'string' && info.id.trim() !== ''
    && typeof info.name === 'string'
    && typeof info.state === 'string' && PROVIDER_STATES.includes(info.state)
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
