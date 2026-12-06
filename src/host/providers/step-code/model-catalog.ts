
import type {
  StepCodeModelOption,
  StepCodeProfile,
  StepCodeReasoningEffort,
} from '../../../shared/step-code-contracts.ts'
import {
  DEFAULT_CONTEXT_WINDOW,
  MODEL_DEFAULTS,
  USABLE_MODEL_TYPES,
  defaultMaxTokens,
} from './types.ts'

/**
 * 尾部会被剥掉的段，按这个顺序反复剥离。
 *
 * 顺序有意义：`/v1/messages` 必须排在 `/messages` 与 `/v1` 前面，
 * 否则长后缀会先被短后缀吃掉一半，剩下的半截再也认不出来。
 */
const TRAILING_SUFFIXES: readonly string[] = ['/v1/messages', '/messages', '/v1']

/**
 * 把一个 Step 端点归一化到「路由前缀」。
 *
 * Step 的配置（以及旧版 models.json）接受三种写法：带版本的操作 URL（`/v1/messages`）、
 * `/messages` 操作、以及 `/v1` 父路径。把这些尾部段循环剥掉，调用方才能在同一个值上
 * 按当前方言补上正确的后缀而不把版本段发两次。
 */
export function normalizeStepCodeApiBaseUrl(value: string): string {
  try {
    const url = new URL(value)
    let pathname = url.pathname.replace(/\/+$/, '')
    while (pathname) {
      const lower = pathname.toLowerCase()
      const suffix = TRAILING_SUFFIXES.find((candidate) => lower.endsWith(candidate))
      if (!suffix) break
      pathname = pathname.slice(0, -suffix.length).replace(/\/+$/, '')
    }
    url.pathname = pathname || '/'
    return url.toString().replace(/\/$/, '')
  } catch {
    return value
  }
}

/**
 * OpenAI 风格的 base（`.../v1`），供 chat 与目录发现共用。
 * `apiBase` 传进来时通常已经归一化过（尾部 `/v1` 已剥），所以补一个 `/v1`
 */
export function stepCodeOpenAiBaseUrl(apiBase: string): string {
  return normalizeStepCodeApiBaseUrl(apiBase) + '/v1'
}

/**
 * 逐模型详情查询的 base：**域名根的 `/v1`**。
 */
export function stepCodeModelsDetailBaseUrl(apiBase: string): string {
  try {
    return new URL(apiBase).origin + '/v1'
  } catch {
    return apiBase
  }
}

/** chat completions 的完整 URL（OpenAI 兼容面，全部四条 profile 走这一条）。 */
export function stepCodeChatCompletionsUrl(apiBase: string): string {
  return stepCodeOpenAiBaseUrl(apiBase) + '/chat/completions'
}

export function stepCodeModelsUrl(apiBase: string): string {
  return stepCodeOpenAiBaseUrl(apiBase) + '/models'
}

export interface StepCodeModelEntry {
  id: string
  name: string
  hint: string
  profiles: readonly StepCodeProfile[]
  /**
   * 该模型**真实**接受的思考档位梯子（mapper 会把它当 ladder 传给收敛函数）。
   *
   * **空数组是有意语义**：该模型完全不发思考控制字段
   * （`convergeStepCodeEffort` 对空梯子返回 null，mapper 据此不发出 `reasoning_effort`）。
   * 这不是「忘了填」，是「不发」。
   */
  reasoningEfforts: readonly StepCodeReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  defaultContextWindow: number
  defaultMaxTokens: number
  /**
   * 目录**真实**声明的输出上限；端点没报就是 undefined。
   *
   * 与 {@link defaultMaxTokens} 是两件事，**后者不是 cap**：它是上下文窗口派生的
   * 兜底，只给设置面看（host 元数据）。wire 上只有这个字段才是真的上限，
   * 没有它就不发 `max_tokens`（见 mapper 的 `buildChatRequest`）。
   */
  maxOutputTokens?: number
  description: string | null
}

export type StepCodeModelFacts = Omit<StepCodeModelEntry, 'hint'>

type StepCodeKnownModelFacts = Pick<
  StepCodeModelFacts,
  'name' | 'defaultContextWindow' | 'reasoningEfforts' | 'thinkingDisableable' | 'supportsImages' | 'description'
> & {
  readonly maxOutputTokens: number
  readonly defaultReasoningEffort?: StepCodeReasoningEffort
}

/**
 * 官方模型页（托管 API）：
 * - Step 5 GA：1M 上下文、65536 输出上限、text/image/video 输入、low/medium/high/xhigh/max。
 */
const KNOWN_STEP_MODEL_FACTS: Readonly<Record<string, StepCodeKnownModelFacts>> = {
  'step-5': {
    name: 'Step 5',
    defaultContextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high',
    thinkingDisableable: false,
    supportsImages: true,
    description: '面向 Agentic Work 的旗舰模型，支持编程、专业办公、网页设计、多步骤 Agent 与多模态理解。',
  },
  'step-5-preview': {
    name: 'Step 5 Preview',
    defaultContextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
    thinkingDisableable: false,
    supportsImages: true,
    description: '面向真实任务的新一代旗舰基模，重点覆盖编程与专业知识工作。',
  },
}

/**
 * 给一行能力补上生成的 hint。
 *
 * hint 刻意**不**写进表里的字面量：能力字段要当事实用，而文案是给人看的派生值；
 * 从同一行生成可让两者在结构上不可能漂移。
 */
function withHint(facts: StepCodeModelFacts): StepCodeModelEntry {
  const entry: StepCodeModelEntry = { ...facts, hint: '' }
  return { ...entry, hint: describeStepCodeModel(entry) }
}

interface UpstreamModelRecord {
  id?: unknown
  name?: unknown
  model_type?: unknown
  max_input_tokens?: unknown
  /**
   * 输出上限（**未公开扩展字段**，与 `max_input_tokens` 同族）。
   */
  max_output_tokens?: unknown
  maxOutputTokens?: unknown
  enable_reason?: unknown
  enable_vision_input?: unknown
  reasoning_effort_support_list?: unknown
  description?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * `model_type` 的过滤策略。
 */
function filterUsableModels(
  records: readonly UpstreamModelRecord[],
): UpstreamModelRecord[] {
  const typed = records.filter((record) => nonEmptyString(record.model_type) !== undefined)
  if (typed.length === 0) return [...records]
  return typed.filter((record) => {
    const type = nonEmptyString(record.model_type)
    return type !== undefined && USABLE_MODEL_TYPES.includes(type)
  })
}

/**
 * 上游 `reasoning_effort_support_list` → 本线路的档位梯子。
 */
function readEffortLadder(record: UpstreamModelRecord): {
  efforts: readonly StepCodeReasoningEffort[]
  thinkingDisableable: boolean
} {
  const raw = record.reasoning_effort_support_list
  const values = Array.isArray(raw) ? raw : []
  const efforts: StepCodeReasoningEffort[] = []
  let thinkingDisableable = false
  for (const value of values) {
    const name = nonEmptyString(value)?.toLowerCase()
    if (name === undefined) continue
    if (name === 'off' || name === 'none' || name === 'disabled' || name === 'disable') {
      thinkingDisableable = true
      continue
    }
    const matched = STEP_CODE_EFFORT_NAMES.get(name)
    if (matched !== undefined && !efforts.includes(matched)) efforts.push(matched)
  }
  efforts.sort((a, b) => EFFORT_ORDER.get(a)! - EFFORT_ORDER.get(b)!)
  return { efforts, thinkingDisableable }
}

/** 线路级档位顺序（与 {@link describeStepCodeModel} 与收敛函数共用一份排名）。 */
const EFFORT_ORDER: ReadonlyMap<StepCodeReasoningEffort, number> = new Map([
  ['minimal', 1],
  ['low', 2],
  ['medium', 3],
  ['high', 4],
  ['xhigh', 5],
  ['max', 6],
])

const STEP_CODE_EFFORT_NAMES: ReadonlyMap<string, StepCodeReasoningEffort> = new Map([
  ['minimal', 'minimal'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['max', 'max'],
])

/**
 * 上游一个条目 → 一行能力。
 */
function entryFromUpstream(record: UpstreamModelRecord): StepCodeModelEntry | null {
  const id = nonEmptyString(record.id)
  if (id === null || id === undefined) return null
  const known = KNOWN_STEP_MODEL_FACTS[id]
  const ladder = readEffortLadder(record)
  const hasEfforts = ladder.efforts.length > 0
  const contextWindow = positiveInt(record.max_input_tokens)
    ?? known?.defaultContextWindow
    ?? MODEL_DEFAULTS.contextWindow
  const reasoning = typeof record.enable_reason === 'boolean'
    ? record.enable_reason
    : hasEfforts || known !== undefined || MODEL_DEFAULTS.reasoning
  const vision = typeof record.enable_vision_input === 'boolean'
    ? record.enable_vision_input
    : known?.supportsImages ?? false
  // 真实输出上限：**端点报才有**。没报就是 undefined（= 没有 cap），
  // 不拿上下文窗口顶替——那会把 host 窗口元数据当成 wire 上限发出去。
  const declaredOutput = positiveInt(record.max_output_tokens)
    ?? positiveInt(record.maxOutputTokens)
    ?? known?.maxOutputTokens
  const facts: StepCodeModelFacts = {
    id,
    name: nonEmptyString(record.name) ?? known?.name ?? id,
    // 目录发现本身没有「这条 profile 独占」的证据：同一个 id 通常四条 profile 都有。
    profiles: ALL_PROFILES,
    // 端点报了 enable_reason=false 时即使给了档位列表也不发档位——它明说自己不推理。
    reasoningEfforts: reasoning ? (hasEfforts ? ladder.efforts : known?.reasoningEfforts ?? []) : [],
    thinkingDisableable: reasoning ? (hasEfforts ? ladder.thinkingDisableable : known?.thinkingDisableable ?? true) : true,
    supportsImages: vision,
    defaultContextWindow: contextWindow,
    defaultMaxTokens: defaultMaxTokens(contextWindow),
    ...(declaredOutput === undefined ? {} : { maxOutputTokens: declaredOutput }),
    description: nonEmptyString(record.description) ?? known?.description ?? null,
  }
  return withHint(facts)
}

/** 四条 profile：目录发现拿到的 id 在每条 profile 上都可能出现，所以默认全列。 */
const ALL_PROFILES: readonly StepCodeProfile[] = ['step_plan', 'step_plan_oversea', 'platform_cn', 'platform_oversea']

/**
 * 解析上游 `GET {base}/v1/models` 的应答。
 *
 * 接受 `{ data: [...] }`（OpenAI 形状）与裸数组两种形状：两个都要认，是因为
 * 「目录空掉」与「目录里多了奇怪的条目」同样难排查，而多认一种形状的代价是零。
 */
export function parseStepCodeModelListing(payload: unknown): StepCodeModelEntry[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : []
  const records = list.filter((item): item is UpstreamModelRecord => isRecord(item))
  const entries: StepCodeModelEntry[] = []
  for (const record of filterUsableModels(records)) {
    const entry = entryFromUpstream(record)
    if (entry !== null) entries.push(entry)
  }
  return entries
}

/**
 * 随包发布的目录：**空**。
 */
export const STEP_CODE_MODEL_CATALOG: readonly StepCodeModelEntry[] = []

/** 随包目录里的全部 id（恒为空数组；保留导出形状是为了让调用方的类型推导稳定）。 */
export const STEP_CODE_MODEL_IDS: readonly string[] = STEP_CODE_MODEL_CATALOG.map((model) => model.id)

/**
 * 首次安装默认勾选的模型。
 *
 * 恒为空：因为随包目录是空的（见上），而真实目录在登录后才由运行时发现。
 */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = [...STEP_CODE_MODEL_IDS]

/**
 * 未知模型的**未声明**行。
 */
export function undeclaredStepCodeModelEntry(
  id: string,
  options: { contextWindow?: number; profiles?: readonly StepCodeProfile[] } = {},
): StepCodeModelEntry {
  const name = id.trim()
  const contextWindow = positiveInt(options.contextWindow) ?? DEFAULT_CONTEXT_WINDOW
  const facts: StepCodeModelFacts = {
    id: name,
    name,
    profiles: options.profiles ?? ALL_PROFILES,
    reasoningEfforts: [],
    thinkingDisableable: true,
    supportsImages: false,
    defaultContextWindow: contextWindow,
    defaultMaxTokens: defaultMaxTokens(contextWindow),
    description: null,
  }
  const entry: StepCodeModelEntry = { ...facts, hint: '' }
  return { ...entry, hint: describeStepCodeModel(entry, '未声明模型') }
}

/**
 * 查一行模型能力；给定目录里没有时返回**未声明行**而不是 undefined。
 *
 * 返回未声明行而不是空，是为了让调用方只需要处理一种东西：每个 id 都有一份
 * 「不主张什么」的声明，不必另开一条「找不到模型」的分支。
 */
export function resolveStepCodeModel(
  id: string,
  catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG,
): StepCodeModelEntry {
  const wanted = id.trim()
  if (wanted === '') return undeclaredStepCodeModelEntry(wanted)
  return catalog.find((model) => model.id === wanted)
    ?? catalog.find((model) => model.id.toLowerCase() === wanted.toLowerCase())
    ?? undeclaredStepCodeModelEntry(wanted)
}

/**
 * 用户没有显式选择档位时，这个模型自己的默认档位。
 *
 * 只来自 {@link KNOWN_STEP_MODEL_FACTS}：运行时目录没有「默认档位」字段，
 * 未知模型返回 undefined，让上游按自己的默认处理。
 */
export function defaultStepCodeReasoningEffort(id: string): StepCodeReasoningEffort | undefined {
  const known = KNOWN_STEP_MODEL_FACTS[id.trim().toLowerCase()]
  const effort = known?.defaultReasoningEffort
  return effort !== undefined && known?.reasoningEfforts.includes(effort) ? effort : undefined
}

export function stepCodeReasoningEfforts(
  id: string,
  catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG,
): readonly StepCodeReasoningEffort[] {
  return resolveStepCodeModel(id, catalog).reasoningEfforts
}

/** 该模型是否接受图片输入；不在目录里时为 false（不认图比乱认图安全）。 */
export function stepCodeModelSupportsImages(
  id: string,
  catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG,
): boolean {
  return resolveStepCodeModel(id, catalog).supportsImages
}

/** 该模型的输出上限；不在目录里时取「等于上下文窗口」。 */
export function maxOutputTokensFor(
  id: string,
  catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG,
): number {
  return resolveStepCodeModel(id, catalog).defaultMaxTokens
}

/**
 * 该模型**真实**声明的输出上限；目录没声明（端点不报）时是 undefined。
 */
export function declaredMaxOutputTokensFor(
  id: string,
  catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG,
): number | undefined {
  return resolveStepCodeModel(id, catalog).maxOutputTokens
}

export function defaultContextWindowFor(
  id: string,
  catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG,
): number {
  return resolveStepCodeModel(id, catalog).defaultContextWindow
}

export function listModelIds(catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG): string[] {
  return catalog.map((model) => model.id)
}

export function catalogSize(catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG): number {
  return catalog.length
}

/**
 * {@link catalogSize} 的别名。
 *
 * 存在的唯一理由是名字歧义：本线路的「随包目录」恒为空，所以下游看到 `catalog` 时
 * 需要能一眼分清它指随包表还是运行时发现的表（运行时表要传进来，随包表不用）。
 * 两个名字指向同一个函数，不是两份逻辑。
 */
export const catalogTotal = catalogSize

/** 一条 profile 能调的模型（`profiles` 是路由事实：不在列表里的不要发过去）。 */
export function modelsForProfile(
  profile: StepCodeProfile,
  catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG,
): StepCodeModelEntry[] {
  return catalog.filter((model) => model.profiles.includes(profile))
}

/**
 * 从一行能力生成设置卡上的一句话描述（四个要素：思考形态 / 档位 / 输入模态 / 上下文窗口）。
 *
 * 从能力数据生成文案，避免展示文案与 mapper 依赖的事实字段漂移。
 */
export function describeStepCodeModel(entry: StepCodeModelEntry, prefix?: string): string {
  const thinking = entry.thinkingDisableable ? '思考可关闭' : '思考恒开'
  const effort = entry.reasoningEfforts.length === 0
    ? '无档位字段'
    : '档位 ' + entry.reasoningEfforts.join('/')
  const modality = entry.supportsImages ? '输入 text + image' : '输入仅 text'
  const head = prefix === undefined || prefix === '' ? '' : prefix + '：'
  return head + [thinking, effort, modality, '上下文 ' + entry.defaultContextWindow].join('｜')
}

export interface StepCodeCatalogOptionOverrides {
    /**
   * 用户勾选的模型 id。
   *
   * **缺省或空数组 = 不过滤（全选）**；非空 = 显式选择（含只有一项）。
   */
  enabledModelIds?: readonly string[]
  contextWindowOverrides?: Readonly<Record<string, number | null | undefined>>
}

/**
 * 把目录装配成设置面的模型行。
 *
 * `hint` 在这里生成（而不是写死在表里），所以「文案与能力表一致」是结构保证的：
 * 表里改一次档位或图片支持，卡片上的那句话就跟着变。
 */
export function catalogModelOptions(
  catalog: readonly StepCodeModelEntry[] = STEP_CODE_MODEL_CATALOG,
  overrides: StepCodeCatalogOptionOverrides = {},
): StepCodeModelOption[] {
  const selected = overrides.enabledModelIds
  const noFilter = selected === undefined || selected.length === 0
  return catalog.map((entry) => {
    const override = overrides.contextWindowOverrides?.[entry.id]
    const contextWindow = positiveInt(override) ?? entry.defaultContextWindow
    return {
      id: entry.id,
      name: entry.name,
      hint: entry.hint === '' ? describeStepCodeModel(entry) : entry.hint,
      enabled: noFilter || selected.includes(entry.id),
      defaultContextWindow: entry.defaultContextWindow,
      contextWindow,
      defaultMaxTokens: entry.defaultMaxTokens,
      reasoningEfforts: entry.reasoningEfforts,
      thinkingDisableable: entry.thinkingDisableable,
      supportsImages: entry.supportsImages,
      maxInputTokens: entry.defaultContextWindow,
      profiles: entry.profiles,
      description: entry.description,
    }
  })
}
