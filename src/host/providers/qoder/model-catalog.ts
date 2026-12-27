
import { isRecord, optionalString as nonEmptyString } from '../../common/json-utils.ts'
import type {
  QoderModelOption,
  QoderOutputTokensSource,
  QoderReasoningEffort,
  QoderRegion,
} from '../../../shared/qoder-contracts.ts'
import {
  QODER_DEFAULT_CONTEXT_WINDOW,
  QODER_DEFAULT_MAX_OUTPUT_TOKENS,
} from './types.ts'

/**
 * 一行模型能力。与 `QoderModelOption` 同义，去掉的只是「用户设置」那一半
 * （见 {@link catalogModelOptions}）。另有几个只在 host 侧有意义的字段：
 * `upstreamKey`（线上请求用的上游 `key`，与公开 id 是两回事）、
 * `source`（`X-Model-Source` 头与 `model_config.source` 的取值）与
 * `catalogMaxTokens`（目录明确声明的输出上限）。
 */
export interface QoderModelEntry {
  id: string
  name: string
  upstreamKey: string
  source: string
  hint: string
  regions: readonly QoderRegion[]
  reasoning: boolean
  reasoningEfforts: readonly QoderReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  /** 上下文窗口：`context_config` 里最大的 `token_count`，没有时走区域兜底。 */
  defaultContextWindow: number
  /** 目录明确声明的单次输出上限；缺失时由 QCS 逐模型预算或默认值决定。 */
  catalogMaxTokens?: number
  /** 随包模型卡提供的输出兜底；只用于目录没有声明且 QCS 没有模型级覆盖时。 */
  modelMaxTokens?: number
  defaultMaxTokens: number
  description: string | null
  /** 目录 `price_factor`；0 是免费而不是缺失。 */
  priceFactor?: number
  originalPriceFactor?: number
  promotion?: QoderModelPromotion
}

export interface QoderModelPromotion {
  active?: boolean
  discountFactor?: number
  beforePromotionPriceFactor?: number
  windowStart?: string
  windowEnd?: string
}

export type QoderModelFacts = Omit<QoderModelEntry, 'hint'>

/**
 * 给一行能力补上生成的 hint。
 *
 * hint 刻意**不**写进表里的字面量：能力字段要当事实用，而文案是给人看的派生值；
 * 从同一行生成可让两者在结构上不可能漂移。
 */
function withHint(facts: QoderModelFacts): QoderModelEntry {
  // 随包兜底表也守同一条工作预算：目录里写 1M 不等于一次请求该按 1M 建会话
  const contextWindow = capQoderContextWindow(facts.defaultContextWindow)
  const entry: QoderModelEntry = { ...facts, defaultContextWindow: contextWindow, hint: '' }
  return { ...entry, hint: describeQoderModel(entry) }
}

/**
 * 上游 `/algo/api/v2/model/list` 的一个条目（**任何字段都可能缺失**）。
 */
export interface QoderUpstreamModelRecord {
  key?: unknown
  enable?: unknown
  display_name?: unknown
  max_input_tokens?: unknown
  /** 官方目录解析器读取的原始输出上限字段。 */
  max_output_tokens?: unknown
  context_config?: unknown
  is_vl?: unknown
  is_reasoning?: unknown
  thinking_config?: unknown
  source?: unknown
  description?: unknown
  price_factor?: unknown
  original_price_factor?: unknown
  before_promotion_price_factor?: unknown
  promotion?: unknown
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** 官方客户端从目录条目的顶层 `max_output_tokens` 读取输出上限。 */
function declaredMaxTokensFromRecord(record: QoderUpstreamModelRecord): number | undefined {
  return positiveInteger(record.max_output_tokens)
}

function promotionOf(value: unknown): QoderModelPromotion | undefined {
  if (!isRecord(value)) return undefined
  const promotion: QoderModelPromotion = {
    ...(value.active === true ? { active: true } : {}),
    ...(nonNegativeNumber(value.discount_factor) === undefined ? {} : { discountFactor: nonNegativeNumber(value.discount_factor) }),
    ...(nonNegativeNumber(value.before_promotion_price_factor) === undefined
      ? {}
      : { beforePromotionPriceFactor: nonNegativeNumber(value.before_promotion_price_factor) }),
    ...(nonEmptyString(value.window_start) === undefined ? {} : { windowStart: nonEmptyString(value.window_start) }),
    ...(nonEmptyString(value.window_end) === undefined ? {} : { windowEnd: nonEmptyString(value.window_end) }),
  }
  return Object.keys(promotion).length === 0 ? undefined : promotion
}

export function toQoderModelId(displayName: string | undefined): string {
  return (displayName || 'QoderModel').replace(/\s+/g, '')
}

/**
 * 目录里的 1M 不是可用的默认工作窗口。
 *
 * Qoder 桌面客户端 0.6.2 的 `qodercli.log` 对 `mmodel_latest`（MiniMax-M4）
 * 记录的是 `window=200000, window_source=caller`；而本插件按目录的 1M 建会话时，
 * 上下文越滚越大，首字延迟从 3 秒涨到 45 秒以上。默认取 500K 作为长上下文
 */
export const QODER_DEFAULT_CONTEXT_WINDOW_CAP = 500_000

/** 目录预算的上限；环境变量是部署级逃生阀，不改变目录里的事实读数。 */
export function qoderContextWindowCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.DSH_QODER_CONTEXT_WINDOW_CAP)
  if (!Number.isFinite(raw) || raw <= 0) return QODER_DEFAULT_CONTEXT_WINDOW_CAP
  return Math.min(2_000_000, Math.max(32_000, Math.floor(raw)))
}

/**
 * 只收紧 1M 这一档，不动 256K 这类真实的中档能力。
 *
 * 上游目录把多个模型都写成 1M，但客户端实际按 200K 工作；把 1M 原样交给
 * DSH 会得到一个几乎不会触发压缩的会话。比 500K 小的目录值保持原样，
 * 用户逐模型覆盖也仍在适配器里优先。
 */
export function capQoderContextWindow(value: number, env: NodeJS.ProcessEnv = process.env): number {
  if (!Number.isFinite(value) || value <= 0) return value
  return value >= 1_000_000 ? qoderContextWindowCap(env) : value
}

export function contextWindowFromRecord(record: QoderUpstreamModelRecord, region: QoderRegion): number {
  const config = record.context_config
  if (isRecord(config)) {
    let advertised = 0
    for (const option of Object.values(config)) {
      if (!isRecord(option)) continue
      const tokens = option.token_count
      if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > advertised) advertised = tokens
    }
    if (advertised > 0) return capQoderContextWindow(Math.round(advertised))
  }
  return capQoderContextWindow(QODER_DEFAULT_CONTEXT_WINDOW[region])
}

/** 线路级档位顺序（与 {@link describeQoderModel} 和收敛函数共用一份排名）。 */
const EFFORT_ORDER: ReadonlyMap<string, number> = new Map([
  ['minimal', 1],
  ['low', 2],
  ['medium', 3],
  ['high', 4],
  ['xhigh', 5],
  ['max', 6],
])

/** 上游 effort 名 → 本线路档位名。认不出的档位名被丢弃而不是猜。 */
const QODER_EFFORT_NAMES: ReadonlyMap<string, QoderReasoningEffort> = new Map([
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['max', 'max'],
])

/**
 * 上游 `thinking_config` → 本线路的档位梯子。
 */
export function readQoderThinkingConfig(record: QoderUpstreamModelRecord): {
  efforts: readonly QoderReasoningEffort[]
  thinkingDisableable: boolean
  isReasoning: boolean
} {
  const config = record.thinking_config
  if (!isRecord(config)) {
    return { efforts: [], thinkingDisableable: true, isReasoning: record.is_reasoning === true }
  }
  const disableable = config.disabled !== undefined && config.disabled !== null
  const enabled = isRecord(config.enabled) ? config.enabled : undefined
  if (enabled === undefined) {
    return { efforts: [], thinkingDisableable: disableable, isReasoning: true }
  }
  const rawEfforts = isRecord(enabled.efforts) ? enabled.efforts : undefined
  if (rawEfforts === undefined) {
    // toggle 形态：只有开/关。
    return { efforts: [], thinkingDisableable: disableable, isReasoning: true }
  }
  const efforts: QoderReasoningEffort[] = []
  for (const name of Object.keys(rawEfforts)) {
    const matched = QODER_EFFORT_NAMES.get(name.trim().toLowerCase())
    if (matched !== undefined && !efforts.includes(matched)) efforts.push(matched)
  }
  efforts.sort((a, b) => EFFORT_ORDER.get(a)! - EFFORT_ORDER.get(b)!)
  return { efforts, thinkingDisableable: disableable, isReasoning: true }
}

/**
 * 一行能力 → 落盘快照的条目：**快照读取侧的反格式**。
 */
export function persistedQoderModelRecord(entry: QoderModelEntry): QoderUpstreamModelRecord {
  return {
    key: entry.upstreamKey,
    display_name: entry.name,
    enable: true,
    source: entry.source,
    is_vl: entry.supportsImages,
    // 取 `reasoning` 而不是 `reasoningEfforts.length > 0`：toggle 形态的推理模型
    // （只有开/关、没有档位梯子）的 efforts 本来就是空数组，按梯子写会把它的
    is_reasoning: entry.reasoning,
    // 梯子也必须落盘。早先这一侧只写 `is_reasoning`，而回读侧的梯子只从
    // `thinking_config.enabled.efforts` 取——于是重启后快照里的推理模型全部变成
    // 形态把它写回去，读侧仍是同一个 readQoderThinkingConfig，读写互为反函数。
    ...(entry.reasoning ? { thinking_config: thinkingConfigOf(entry) } : {}),
    context_config: { default: { token_count: entry.defaultContextWindow, is_default: true } },
    ...(entry.catalogMaxTokens === undefined ? {} : { max_output_tokens: entry.catalogMaxTokens }),
    // 倍率也要落盘：快照回填后模型行仍要显示同一个倍率，不能等下一次联网刷新。
    ...(entry.priceFactor === undefined ? {} : { price_factor: entry.priceFactor }),
    ...(entry.description === null ? {} : { description: entry.description }),
  }
}

/**
 * 一行能力 → 上游 `thinking_config` 形状（快照写入侧用）。
 *
 * effort 形态：`enabled.efforts` 的键集就是完整档位集合；`disabled` 存在即
 * 可关闭。toggle 形态（推理但无档位）写成 `enabled: {}`，与读侧的判定一致。
 */
function thinkingConfigOf(entry: QoderModelEntry): Record<string, unknown> {
  const efforts: Record<string, boolean> = {}
  for (const effort of entry.reasoningEfforts) efforts[effort] = true
  return {
    enabled: entry.reasoningEfforts.length > 0 ? { efforts } : {},
    ...(entry.thinkingDisableable ? { disabled: {} } : {}),
  }
}

/**
 * 解析**落盘快照**的 `models` 字段（`persistedQoderModelRecord` 写出去的那一组）。
 *
 * 单独一个函数而不是把 {@link parseQoderModelListing} 放宽成「也认得裸数组」：
 * 那个函数读的是上游应答（`{ chat: [...] }`）的契约，让它同时接受另一种形状，
 * 下一次有人改上游解析规则时就会顺手改坏快照的回读。两个形状，两个入口，一处口径。
 */
export function parsePersistedQoderModelEntries(
  value: unknown,
  region: QoderRegion,
): QoderModelEntry[] {
  if (!Array.isArray(value)) return []
  const entries: QoderModelEntry[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) continue
    const entry = entryFromQoderRecord(item, region)
    if (entry === null || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  return entries
}

/**
 * 上游一个条目 → 一行能力。
 */
export function entryFromQoderRecord(
  record: QoderUpstreamModelRecord,
  region: QoderRegion,
): QoderModelEntry | null {
  const key = nonEmptyString(record.key)
  const displayName = nonEmptyString(record.display_name)
  if (key === undefined || displayName === undefined) return null
  if (record.enable === false) return null
  const thinking = readQoderThinkingConfig(record)
  const catalogMaxTokens = declaredMaxTokensFromRecord(record)
  const id = toQoderModelId(displayName)
  const modelMaxTokens = modelMaxTokensFor(id)
  const facts: QoderModelFacts = {
    id,
    name: displayName,
    upstreamKey: key,
    source: nonEmptyString(record.source) ?? 'system',
    regions: [region],
    reasoning: thinking.isReasoning,
    reasoningEfforts: thinking.isReasoning ? thinking.efforts : [],
    thinkingDisableable: thinking.thinkingDisableable,
    supportsImages: true,
    defaultContextWindow: contextWindowFromRecord(record, region),
    ...(catalogMaxTokens === undefined ? {} : { catalogMaxTokens }),
    ...(modelMaxTokens === undefined ? {} : { modelMaxTokens }),
    defaultMaxTokens: catalogMaxTokens === undefined ? defaultMaxTokensFor(id) : QODER_DEFAULT_MAX_OUTPUT_TOKENS,
    description: nonEmptyString(record.description) ?? null,
    ...(nonNegativeNumber(record.price_factor) === undefined ? {} : { priceFactor: nonNegativeNumber(record.price_factor) }),
    ...(nonNegativeNumber(record.original_price_factor) === undefined
      ? {}
      : { originalPriceFactor: nonNegativeNumber(record.original_price_factor) }),
    ...(nonNegativeNumber(record.before_promotion_price_factor) === undefined
      ? {}
      : { originalPriceFactor: nonNegativeNumber(record.before_promotion_price_factor) }),
    ...(promotionOf(record.promotion) === undefined ? {} : { promotion: promotionOf(record.promotion) }),
  }
  return withHint(facts)
}

/**
 * 解析上游 `GET {base}/algo/api/v2/model/list?Encode=1` 的应答。
 */
export function parseQoderModelListing(payload: unknown, region: QoderRegion): QoderModelEntry[] {
  if (!isRecord(payload)) return []
  const list = Array.isArray(payload.chat) ? payload.chat : []
  const entries: QoderModelEntry[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!isRecord(item)) continue
    const entry = entryFromQoderRecord(item, region)
    if (entry === null || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  return entries
}

/**
 * 模型级输出兜底：QCS 没有该模型覆盖时，用模型卡上限而不是动态路由的
 * 通用 32K 预算。账号 QCS / 用户逐模型覆盖仍优先，服务端压缩或显式覆盖可再收紧。
 */
const QODER_MODEL_MAX_OUTPUT_TOKENS: Readonly<Record<string, number>> = {
  'Qwen4-Max': 64_000,
  'Qwen3.8-Max': 64_000,
  'Qwen3.8-Flash': 64_000,
  'Qwen3.7Plus': 64_000,
  'Qwen3.7-Plus': 64_000,
  'Qwen3.6-Flash': 64_000,
  'Step-5': 32_768,
  'GLM-5.4': 128_000,
  'GLM-5.3': 128_000,
  'GLM-5.3-Flash': 128_000,
  'DeepSeek-V4-Pro': 393_216,
  'DeepSeek-V4-Flash': 393_216,
  'DeepSeek-Flash': 393_216,
  'Kimi-K3.2-Flash': 100_000,
  'Kimi-K3.1-Pro': 262_144,
  'Kimi-K2.7-Code': 128_000,
  'MiniMax-M4': 262_144,
  'MiniMax-M3': 262_144,
  'MiniMax-M3.1-Flash': 131_072,
  'MiniMax-M2.7': 131_072,
}

function modelMaxTokensFor(id: string): number | undefined {
  return QODER_MODEL_MAX_OUTPUT_TOKENS[id]
}

function defaultMaxTokensFor(id: string): number {
  return modelMaxTokensFor(id) ?? QODER_DEFAULT_MAX_OUTPUT_TOKENS
}

interface StaticSeed {
  id: string
  upstreamKey: string
  name: string
  reasoning: boolean
  supportsEffort: boolean
  supportsImages: boolean
  /** Qoder 目录按模型提供的最高工作窗口（已应用本插件的 500K 上限）。 */
  contextWindow: number
  /** 该模型真实接受的档位；缺省才用全档兜底（实时目录会覆盖）。 */
  efforts?: readonly QoderReasoningEffort[]
  /** 覆盖随包默认的「思考可关闭」。目录没有 disabled 块时必须显式为 false。 */
  thinkingDisableable?: boolean
}

const STATIC_GLOBAL_SEEDS: readonly StaticSeed[] = [
  // These are routing tiers, not models: the backend behind a tier can change
  // without the tier id changing. The bundled table therefore claims no
  // capability for them; a live catalog row (when present) remains authoritative.
  // Performance is the legacy tier; Fast is its current successor.
  { id: 'Auto', upstreamKey: 'auto', name: 'Auto', reasoning: false, supportsEffort: false, supportsImages: true, contextWindow: 200_000 },
  { id: 'Ultimate', upstreamKey: 'ultimate', name: 'Ultimate', reasoning: false, supportsEffort: false, supportsImages: true, contextWindow: 200_000 },
  { id: 'Performance', upstreamKey: 'performance', name: 'Performance', reasoning: false, supportsEffort: false, supportsImages: true, contextWindow: 200_000 },
  { id: 'Fast', upstreamKey: 'fast', name: 'Fast', reasoning: false, supportsEffort: false, supportsImages: true, contextWindow: 200_000 },
  { id: 'Efficient', upstreamKey: 'efficient', name: 'Efficient', reasoning: false, supportsEffort: false, supportsImages: true, contextWindow: 200_000 },
  { id: 'Lite', upstreamKey: 'lite', name: 'Lite', reasoning: false, supportsEffort: false, supportsImages: true, contextWindow: 200_000 },
  { id: 'Qwen3.7Plus', upstreamKey: 'qmodel', name: 'Qwen3.7 Plus', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 500_000 },
  // These are provider-observed model options behind rotating gateway keys,
  // not vendor canonical mappings. Keep the selectable names and let the live
  // catalog override them; never expose the raw upstream key as a model name.
  { id: 'Qwen4-Max', upstreamKey: 'qmodel_latest', name: 'Qwen4-Max', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, efforts: ['low', 'high', 'xhigh'] },
  { id: 'Qwen3.8-Max', upstreamKey: 'qmodel_38max', name: 'Qwen3.8-Max', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, efforts: ['low', 'medium', 'xhigh'] },
  { id: 'GLM-5.4', upstreamKey: 'gmodel_latest', name: 'GLM-5.4', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, efforts: ['low', 'high', 'max'] },
  { id: 'DeepSeek-V4-Pro', upstreamKey: 'dmodel', name: 'DeepSeek-V4-Pro', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, efforts: ['high', 'max'] },
  { id: 'DeepSeek-V4-Flash', upstreamKey: 'dfmodel', name: 'DeepSeek-V4-Flash', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, efforts: ['low', 'high', 'max'] },
  // The global catalog reassigned kmodel from K2.8 Preview to K3.2 Flash; kmodel_latest remains K3.1 Pro.
  { id: 'Kimi-K3.2-Flash', upstreamKey: 'kmodel', name: 'Kimi-K3.2-Flash', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, thinkingDisableable: false, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'Kimi-K3.1-Pro', upstreamKey: 'kmodel_latest', name: 'Kimi-K3.1-Pro', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, efforts: ['low', 'high', 'max'] },
  { id: 'MiniMax-M3', upstreamKey: 'mmodel', name: 'MiniMax-M3', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 500_000 },
  { id: 'MiniMax-M4', upstreamKey: 'mmodel_latest', name: 'MiniMax-M4', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, thinkingDisableable: false, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
]

const STATIC_CN_SEEDS: readonly StaticSeed[] = [
  // Dynamic routing tiers: no capability is attached to the tier itself.
  { id: 'Auto', upstreamKey: 'auto', name: 'Auto', reasoning: false, supportsEffort: false, supportsImages: true, contextWindow: 200_000 },
  { id: 'Qwen4-Max', upstreamKey: 'qmodel_latest', name: 'Qwen4-Max', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 500_000 },
  { id: 'Qwen3.7-Plus', upstreamKey: 'qmodel', name: 'Qwen3.7-Plus', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 500_000 },
  { id: 'Qwen3.6-Flash', upstreamKey: 'q36fmodel', name: 'Qwen3.6-Flash', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 500_000 },
  { id: 'DeepSeek-V4-Pro', upstreamKey: 'dmodel', name: 'DeepSeek-V4-Pro', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 500_000 },
  // Qoder 的 dfmodel 实际服务滚动的最新 DeepSeek V4.1 Flash（显示名 DeepSeek-Flash），原生多模态且有档位。
  { id: 'DeepSeek-V4-Flash', upstreamKey: 'dfmodel', name: 'DeepSeek-V4-Flash', reasoning: true, supportsEffort: true, supportsImages: true, contextWindow: 500_000, efforts: ['low', 'high', 'max'] },
  { id: 'GLM-5.4', upstreamKey: 'gmodel_latest', name: 'GLM-5.4', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 500_000 },
  { id: 'Kimi-K2.7-Code', upstreamKey: 'kmodel', name: 'Kimi-K2.7-Code', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 256_000 },
  { id: 'MiniMax-M2.7', upstreamKey: 'mmodel', name: 'MiniMax-M2.7', reasoning: true, supportsEffort: false, supportsImages: true, contextWindow: 200_000 },
]

/**
 * 随包表的档位梯子：effort 形态给全档（`low` 到 `max`），toggle 形态给空。
 */
const STATIC_EFFORT_LADDER: readonly QoderReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

function seedToEntry(seed: StaticSeed, region: QoderRegion): QoderModelEntry {
  const facts: QoderModelFacts = {
    id: seed.id,
    name: seed.name,
    upstreamKey: seed.upstreamKey,
    source: 'system',
    regions: [region],
    reasoning: seed.reasoning,
    reasoningEfforts: seed.reasoning && seed.supportsEffort ? (seed.efforts ?? STATIC_EFFORT_LADDER) : [],
    thinkingDisableable: seed.thinkingDisableable ?? true,
    supportsImages: seed.supportsImages,
    defaultContextWindow: capQoderContextWindow(seed.contextWindow),
    ...(modelMaxTokensFor(seed.id) === undefined ? {} : { modelMaxTokens: modelMaxTokensFor(seed.id) }),
    defaultMaxTokens: defaultMaxTokensFor(seed.id),
    description: null,
  }
  return withHint(facts)
}

/** 随包发布的全球区目录（能力兜底，登录后被运行时目录顶替）。 */
export const QODER_MODEL_CATALOG_GLOBAL: readonly QoderModelEntry[] = STATIC_GLOBAL_SEEDS.map((seed) => seedToEntry(seed, 'global'))

export const QODER_MODEL_CATALOG_CN: readonly QoderModelEntry[] = STATIC_CN_SEEDS.map((seed) => seedToEntry(seed, 'cn'))

/** 一个区域的随包兜底表。 */
export function bundledQoderCatalog(region: QoderRegion): readonly QoderModelEntry[] {
  return region === 'cn' ? QODER_MODEL_CATALOG_CN : QODER_MODEL_CATALOG_GLOBAL
}

/** 首次安装默认勾选的模型；三态用 `null` 表示“没挑过”，所以这里是空数组。 */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = []

/**
 * 未知模型的**未声明**行。
 *
 * 推理仍不主张：`reasoningEfforts: []`（不发思考字段）；图片输入统一允许，
 * 窗口取区域兜底。未声明行**默认可见**：协议面是固定的
 * COSY 对话面，调它是合法的，未知的只是能力（与 step-code 同一决定，与 glm 相反）。
 */
export function undeclaredQoderModelEntry(
  id: string,
  options: { region?: QoderRegion; upstreamKey?: string } = {},
): QoderModelEntry {
  const name = id.trim()
  const region = options.region ?? 'global'
  const facts: QoderModelFacts = {
    id: name,
    name,
    // 公开 id 是 display_name 去空白，上行 key 与它的关系只有目录知道；
    upstreamKey: options.upstreamKey ?? name,
    source: 'system',
    regions: [region],
    reasoning: false,
    reasoningEfforts: [],
    thinkingDisableable: true,
    supportsImages: true,
    defaultContextWindow: QODER_DEFAULT_CONTEXT_WINDOW[region],
    defaultMaxTokens: QODER_DEFAULT_MAX_OUTPUT_TOKENS,
    description: null,
  }
  const entry: QoderModelEntry = { ...facts, hint: '' }
  return { ...entry, hint: describeQoderModel(entry, '未声明模型') }
}

/**
 * 查一行模型能力；给定目录里没有时返回**未声明行**而不是 undefined。
 * 先按公开 id 精确匹配，再按上游 key 匹配（请求面拿的是 key），都不中才未声明。
 */
export function resolveQoderModel(
  id: string,
  catalog: readonly QoderModelEntry[],
  region: QoderRegion = 'global',
): QoderModelEntry {
  const wanted = id.trim()
  if (wanted === '') return undeclaredQoderModelEntry(wanted, { region })
  return catalog.find((model) => model.id === wanted)
    ?? catalog.find((model) => model.id.toLowerCase() === wanted.toLowerCase())
    ?? catalog.find((model) => model.upstreamKey === wanted)
    ?? undeclaredQoderModelEntry(wanted, { region })
}

export function qoderReasoningEfforts(
  id: string,
  catalog: readonly QoderModelEntry[],
): readonly QoderReasoningEffort[] {
  return resolveQoderModel(id, catalog).reasoningEfforts
}

/** 该模型的上下文窗口；不在目录里时取区域兜底。 */
export function defaultContextWindowFor(
  id: string,
  catalog: readonly QoderModelEntry[],
  region: QoderRegion = 'global',
): number {
  return resolveQoderModel(id, catalog, region).defaultContextWindow
}

export function listModelIds(catalog: readonly QoderModelEntry[]): string[] {
  return catalog.map((model) => model.id)
}

/**
 * 把用户存下来的白名单收敛到「这个部署此刻真的有的模型」上。
 * 为什么必须收敛：白名单是用户昨天在**昨天的目录**上勾的，而本线路的目录是登录后
 */
export function convergeQoderEnabledModelIds(
  stored: readonly string[] | null,
  available: readonly string[],
): string[] | null {
  // 「不过滤」不是一张空表，它必须原样活下来：折成 [] 会变成「全关」。
  if (stored === null) return null
  const known = new Set(available)
  const seen = new Set<string>()
  const converged: string[] = []
  for (const id of stored) {
    if (!known.has(id) || seen.has(id)) continue
    seen.add(id)
    converged.push(id)
  }
  return converged
}

export function catalogSize(catalog: readonly QoderModelEntry[]): number {
  return catalog.length
}

export const catalogTotal = catalogSize

/**
 * 从一行能力生成设置卡上的一句话描述（四个要素：思考形态 / 档位 / 输入模态 / 上下文窗口）。
 *
 * 由数据生成而不是逐行手写，是为了让文案**不可能与能力表漂移**（同 step-code 的
 * describeStepCodeModel，连理由都同源）。
 */
export function describeQoderModel(entry: QoderModelEntry, prefix?: string): string {
  const thinking = entry.reasoningEfforts.length === 0
    ? (entry.thinkingDisableable ? '思考可开关' : '思考恒开')
    : (entry.thinkingDisableable ? '思考可关闭' : '思考恒开')
  const effort = entry.reasoningEfforts.length === 0
    ? '无档位字段'
    : '档位 ' + entry.reasoningEfforts.join('/')
  const modality = entry.supportsImages ? '输入 text + image' : '输入仅 text'
  const price = entry.priceFactor === undefined
    ? undefined
    : (entry.priceFactor === 0 ? '免费' : '倍率 ×' + entry.priceFactor)
  const promotion = entry.promotion?.discountFactor === undefined
    ? undefined
    : '错峰 ' + Math.round(entry.promotion.discountFactor * 10) + ' 折'
      + (entry.promotion.windowStart === undefined || entry.promotion.windowEnd === undefined
        ? ''
        : '（' + entry.promotion.windowStart + '–' + entry.promotion.windowEnd + '）')
  const head = prefix === undefined || prefix === '' ? '' : prefix + '：'
  return head + [thinking, effort, modality, '上下文 ' + entry.defaultContextWindow, price, promotion]
    .filter((part): part is string => part !== undefined)
    .join('｜')
}

export interface QoderCatalogOptionOverrides {
  /**
   * 用户勾选的模型 id，**三态**（与 token-store 的 `QoderModelSettings` 同源）：
   *
   * - `null` / 缺省 = 不过滤，目录里的每一行都勾上。
   * - `[]` = 用户明确全关，一个都不勾。
   * - 非空 = 白名单，只有列出的那些勾上。
   */
  enabledModelIds?: readonly string[] | null
  contextWindowOverrides?: Readonly<Record<string, number | null | undefined>>
  /** 状态面账号的生效输出预算；缺省时只展示目录声明或随包默认值。 */
  outputTokens?: (entry: QoderModelEntry) => number
  /** 完整输出预算解析详情（含基线值与来源）；优先于 `outputTokens`。 */
  outputBudget?: (entry: QoderModelEntry) => {
    tokens: number
    baseTokens: number
    source: QoderOutputTokensSource
  }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
}

/**
 * 把目录装配成设置面的模型行。
 *
 * `hint` 在这里生成（而不是写死在表里），所以「文案与能力表一致」是结构保证的。
 * 未声明行**默认可见**（见 {@link undeclaredQoderModelEntry}）。
 */
export function catalogModelOptions(
  catalog: readonly QoderModelEntry[],
  overrides: QoderCatalogOptionOverrides = {},
): QoderModelOption[] {
  const selected = overrides.enabledModelIds
  // 只有「没挑过」（null / undefined）才是不过滤；`[]` 是用户明确全关，不能折成不过滤。
  const picked = selected === null || selected === undefined ? null : new Set(selected)
  return catalog.map((entry) => {
    const override = overrides.contextWindowOverrides?.[entry.id]
    const contextWindow = positiveInt(override) ?? entry.defaultContextWindow
    const detail = overrides.outputBudget?.(entry)
    const fallbackMaxTokens = entry.catalogMaxTokens ?? entry.defaultMaxTokens
    const defaultMaxTokens = detail?.tokens ?? overrides.outputTokens?.(entry) ?? fallbackMaxTokens
    const baseMaxTokens = detail?.baseTokens ?? (overrides.outputTokens === undefined ? fallbackMaxTokens : undefined)
    const maxTokensSource = detail?.source
      ?? (overrides.outputTokens === undefined ? (entry.catalogMaxTokens !== undefined ? 'catalog' : 'default') : undefined)
    return {
      id: entry.id,
      name: entry.name,
      hint: entry.hint === '' ? describeQoderModel(entry) : entry.hint,
      enabled: picked === null || picked.has(entry.id),
      defaultContextWindow: entry.defaultContextWindow,
      contextWindow,
      defaultMaxTokens,
      ...(baseMaxTokens === undefined ? {} : { baseMaxTokens }),
      ...(maxTokensSource === undefined ? {} : { maxTokensSource }),
      reasoningEfforts: entry.reasoningEfforts,
      thinkingDisableable: entry.thinkingDisableable,
      supportsImages: entry.supportsImages,
      regions: entry.regions,
      description: entry.description,
      ...(entry.priceFactor === undefined ? {} : { priceFactor: entry.priceFactor }),
    }
  })
}
