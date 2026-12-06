
import type {
  GlmModelOption,
  GlmReasoningEffort,
  GlmRegion,
  GlmWire,
} from '../../../shared/glm-coding-plan-contracts.ts'
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } from './types.ts'

/**
 * 目录声明的协议面。
 */
export type GlmCatalogWire = GlmWire | null

export interface GlmModelEntry {
  id: string
  name: string
  hint: string
  regions: readonly GlmRegion[]
  /**
   * **空数组是有意语义**：该模型完全不发思考控制字段（`convergeGlmEffort` 对空梯子返回 `null`，
   * 两个 mapper 据此不发出 `reasoning_effort`）。这不是「忘了填」，是「不发」。
   */
  reasoningEfforts: readonly GlmReasoningEffort[]
  /**
   * 思考能否关闭。与上一条**正交**：档位非空而本项为 false = 恒定开启
   * （上游把 `thinking.type: "disabled"` 当错误拒绝）。
   */
  thinkingDisableable: boolean
  wire: GlmCatalogWire
  supportsImages: boolean
  defaultContextWindow: number
  defaultMaxTokens: number
  description: string | null
}

export type GlmModelFacts = Omit<GlmModelEntry, 'hint'>

/**
 * 给一行能力补上生成的 hint。
 *
 * hint 刻意**不**写进表里的字面量：能力字段要当事实使用，而文案是给人看的派生值；
 * 从同一行生成可让两者在结构上不可能漂移。
 */
function withHint(facts: GlmModelFacts): GlmModelEntry {
  const entry: GlmModelEntry = { ...facts, hint: '' }
  return { ...entry, hint: describeGlmModel(entry) }
}

const BOTH: readonly GlmRegion[] = ['cn', 'intl']

/**
 * **能力随端点变化的那一处**：本线路的两个 Coding Plan 基址上，视觉输入由套餐端桥接打开。
 */
export const GLM_VISION_BRIDGED_BY_PLAN_FACE: readonly string[] = [
  'https://api.z.ai/api/anthropic',
  'https://open.bigmodel.cn/api/anthropic',
]


/**
 * GLM-5.3 家族的思考梯子：`low` / `high` / `max`。
 */
const GLM53_EFFORTS: readonly GlmReasoningEffort[] = ['low', 'high', 'max']

/**
 * GLM-5.2 在 Coding Plan 下的真实梯子：**两档**，`high` / `max`。
 */
const GLM52_EFFORTS: readonly GlmReasoningEffort[] = ['high', 'max']

/**
 * GLM-5.3 家族与 GLM-5.2 的输出上限：128000。
 */
const GLM5_MAX_OUTPUT = 128_000

/**
 * GLM-5-Turbo 的输出上限：64000。
 */
const GLM5_TURBO_MAX_OUTPUT = 64_000

/**
 * 逐模型事实表（不含 hint，见 {@link withHint}）。
 *
 * 四行都取「两区都服务」，依据是官方 builtin 规则集里 `zai-*` 与 `bigmodel-*` 两个家族
 * 的 Coding Plan 账号规则启用的是**同一个 id 集合**（见
 * {@link GLM_START_PLAN_EXCLUDED_MODEL_IDS} 的证据表）——所以这份表没有需要「取小值」的
 */
const GLM_MODEL_FACTS: readonly GlmModelFacts[] = [
  {
    id: 'GLM-5.4',
    name: 'GLM-5.4',
    regions: BOTH,
    // 官方 docs.z.ai / Coding Plan 档位仍为 low / high / max（默认 max），
    // 且与 GLM-5.3 同属强制思考模型：发 thinking.type: "disabled" 会被网关报 400/1210 拒绝。
    reasoningEfforts: GLM53_EFFORTS,
    thinkingDisableable: false,
    wire: 'anthropic',
    // 模型本体原生支持多模态（Image / Video / Text / File），且叠加 Coding Plan 站点规则均为 true。
    supportsImages: true,
    defaultContextWindow: 1_000_000,
    defaultMaxTokens: GLM5_MAX_OUTPUT,
    description: '新一代旗舰（Loop Transformer），1M 上下文，原生多模态，强制思考。',
  },
  {
    id: 'GLM-5.3',
    name: 'GLM-5.3',
    regions: BOTH,
    reasoningEfforts: GLM53_EFFORTS,
    // reasoningLevel.values 是 ["low","high","max"]——**没有** "disabled"，
    // 官方那条 Anthropic 面的 map 也没有 disabled 分支（恒发 type: enabled）。
    // 官方深度思考说明另记着：GLM-5.3 / GLM-5.3-FLASH / GLM-4.7 把
    // thinking.type: "disabled" 当错误拒绝。
    thinkingDisableable: false,
    wire: 'anthropic',
    supportsImages: true,
    defaultContextWindow: 1_000_000,
    defaultMaxTokens: GLM5_MAX_OUTPUT,
    description: '旗舰模型，1M 上下文，Coding Plan 端点支持图片输入，强制思考。',
  },
  {
    id: 'GLM-5.3-Flash',
    name: 'GLM-5.3-Flash',
    regions: BOTH,
    reasoningEfforts: GLM53_EFFORTS,
    thinkingDisableable: false,
    wire: 'anthropic',
    // 收图，且这一次**基础规则本身就是 true**（`.*glm-5\.3-flash(...)?` 直接写
    // supportsImage/supportsVideo: true），与 GLM-5.3 那种「靠站点规则救回来」的情况不同。
    supportsImages: true,
    defaultContextWindow: 1_000_000,
    defaultMaxTokens: GLM5_MAX_OUTPUT,
    description: '多模态快速模型，1M 上下文，支持图片输入。',
  },
  {
    id: 'GLM-5.2',
    name: 'GLM-5.2',
    regions: BOTH,
    // 两档，不是三档：见 GLM52_EFFORTS 的来源说明。
    reasoningEfforts: GLM52_EFFORTS,
    thinkingDisableable: true,
    wire: 'anthropic',
    supportsImages: true,
    defaultContextWindow: 1_000_000,
    defaultMaxTokens: GLM5_MAX_OUTPUT,
    description: '上一代旗舰，1M 上下文，Coding Plan 端点支持图片输入（新套餐会路由到 GLM-5.3）。',
  },
  {
    id: 'GLM-5.1',
    name: 'GLM-5.1',
    regions: BOTH,
    // 已核验资料只给出窗口、输出上限与纯文本输入，未披露思考档位；
    // 空梯子表示不向该模型发送任何档位字段，避免把猜测写成能力。
    reasoningEfforts: [],
    thinkingDisableable: false,
    wire: 'anthropic',
    supportsImages: false,
    // 官方配置里的实际窗口是 202752，不是四舍五入后的 200000。
    defaultContextWindow: 202_752,
    defaultMaxTokens: GLM5_MAX_OUTPUT,
    description: '上一代 GLM 模型，200K 上下文，纯文本输入。',
  },
  {
    id: 'GLM-5-Turbo',
    name: 'GLM-5-Turbo',
    regions: BOTH,
    reasoningEfforts: [],
    thinkingDisableable: true,
    wire: 'anthropic',
    supportsImages: true,
    // 上下文窗口是 200000，与 GLM-5.3 家族的 1M 不同：窗口不得按名字推断。
    defaultContextWindow: 200_000,
    defaultMaxTokens: GLM5_TURBO_MAX_OUTPUT,
    description: '面向快速推理与 agent 流程的高效模型。',
  },
]

/**
 * 随包发布的目录（每一行的 `hint` 已生成）。
 *
 * 导出的是生成结果而不是上面那张字面量表：这样目录的每一行——包括调用方自己
 * `parseCatalogListing` 拼出来的行——都保证 `hint` 非空且与能力一致。
 */
export const GLM_MODEL_CATALOG: readonly GlmModelEntry[] = GLM_MODEL_FACTS.map(withHint)

/**
 * 本线路目录中的模型**全部**是 Coding Plan 模型；反倒是 Start Plan 缺 `GLM-5.3`。
 */
export const GLM_START_PLAN_EXCLUDED_MODEL_IDS: readonly string[] = ['GLM-5.4', 'GLM-5.3']

/** 目录里全部 id，声明顺序即设置页的默认顺序。 */
export const GLM_MODEL_IDS: readonly string[] = GLM_MODEL_CATALOG.map((model) => model.id)

/**
 * 首次安装默认勾选的模型。
 *
 * 刻意是全部行：这张表已经是 Coding Plan 面的模型全集（官方 builtin 配置公布的那一份），
 * 藏掉任何一行都等于不给用户开启它的办法——与其如此，不如让用户在设置页里自己取消。
 */
export const DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = [...GLM_MODEL_IDS]

/**
 * 解析一个目录 id。精确拼写优先；忽略大小写后必须**唯一**命中才算已知，
 * 这样重复别名不会被任意一行悄悄接管。
 */
function uniqueCatalogMatch(
  id: string,
  catalog: readonly GlmModelEntry[],
): GlmModelEntry | undefined {
  const wanted = id.trim()
  if (wanted === '') return undefined
  const exact = catalog.find((model) => model.id === wanted)
  if (exact !== undefined) return exact
  const matches = catalog.filter((model) => model.id.toLowerCase() === wanted.toLowerCase())
  return matches.length === 1 ? matches[0] : undefined
}

/**
 * 已知目录 id 的规范拼写；未知 id 原样返回，不做裁剪或大小写改写。
 */
export function canonicalGlmModelId(
  id: string,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): string {
  return uniqueCatalogMatch(id, catalog)?.id ?? id
}

/** 把一组模型选择归一成规范拼写并去重，保留首次出现的顺序。 */
export function canonicalGlmModelIds(
  ids: readonly string[],
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const id of ids) {
    const canonical = canonicalGlmModelId(id, catalog)
    if (seen.has(canonical)) continue
    seen.add(canonical)
    normalized.push(canonical)
  }
  return normalized
}

/**
 * 归一覆盖表的键。规范拼写已经存在时优先它；否则同组别名按键的代码单元序取第一个，
 * 让冲突结果不依赖对象的枚举顺序。
 */
export function canonicalGlmModelOverrideKeys<T>(
  overrides: Readonly<Record<string, T>>,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): Record<string, T> {
  const sorted = Object.entries(overrides).sort(([left], [right]) => (
    left < right ? -1 : left > right ? 1 : 0
  ))
  const normalized: Record<string, T> = {}
  for (const [key, value] of sorted) {
    const canonical = canonicalGlmModelId(key, catalog)
    if (canonical !== key && Object.prototype.hasOwnProperty.call(overrides, canonical)) continue
    if (Object.prototype.hasOwnProperty.call(normalized, canonical)) continue
    normalized[canonical] = value
  }
  return normalized
}

function findEntry(id: string, catalog: readonly GlmModelEntry[]): GlmModelEntry | undefined {
  return uniqueCatalogMatch(id, catalog)
}

export function isGlmModelId(
  id: unknown,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): id is string {
  return typeof id === 'string' && findEntry(id, catalog) !== undefined
}

export function glmReasoningEfforts(
  id: string,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): readonly GlmReasoningEffort[] {
  return findEntry(id, catalog)?.reasoningEfforts ?? []
}

/** 该模型是否接受图片输入；不在目录里时为 false（不认图比乱认图安全）。 */
export function glmModelSupportsImages(
  id: string,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): boolean {
  return findEntry(id, catalog)?.supportsImages ?? false
}

export function glmModelWire(
  id: string,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): GlmCatalogWire {
  return findEntry(id, catalog)?.wire ?? null
}

/** 该模型的输出上限；不在目录里时取 `./types.ts` 的兜底值（那里已标注未验证）。 */
export function maxOutputTokensFor(
  id: string,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): number {
  return findEntry(id, catalog)?.defaultMaxTokens ?? DEFAULT_MAX_TOKENS
}

/** 该模型的上下文窗口；不在目录里时取 `./types.ts` 的兜底值（那里已标注未验证）。 */
export function defaultContextWindowFor(
  id: string,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): number {
  return findEntry(id, catalog)?.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW
}

/**
 * 目录没有转录过的 id 的**未声明**行。
 */
export function undeclaredGlmModelEntry(
  id: string,
  options: { region?: GlmRegion; contextWindow?: number } = {},
): GlmModelEntry {
  const name = id.trim()
  const contextWindow = typeof options.contextWindow === 'number'
    && Number.isFinite(options.contextWindow)
    && options.contextWindow > 0
    ? Math.round(options.contextWindow)
    : DEFAULT_CONTEXT_WINDOW
  const entry: GlmModelEntry = {
    id: name,
    name,
    hint: '',
    regions: options.region === undefined ? BOTH : [options.region],
    reasoningEfforts: [],
    thinkingDisableable: true,
    wire: null,
    supportsImages: false,
    defaultContextWindow: contextWindow,
    defaultMaxTokens: DEFAULT_MAX_TOKENS,
    description: null,
  }
  return { ...entry, hint: describeGlmModel(entry, '未声明模型') }
}

/**
 * 查一行模型能力；目录里没有时返回**未声明行**而不是 undefined。
 *
 * 返回未声明行而不是空，是为了让调用方只需要处理一种东西：每个 id 都有一份「不主张什么」的声明，
 * 适配器据 `wire === null` 拒绝它即可，不必另开一条「找不到模型」的分支。
 */
export function resolveGlmModel(
  id: string,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): GlmModelEntry {
  return findEntry(id, catalog) ?? undeclaredGlmModelEntry(id)
}

export function modelsForRegion(
  region: GlmRegion,
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
): GlmModelEntry[] {
  return catalog.filter((model) => model.regions.includes(region))
}

export function listModelIds(catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG): string[] {
  return catalog.map((model) => model.id)
}

export function catalogSize(catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG): number {
  return catalog.length
}

/**
 * 从能力数据生成文案，避免展示文案与两个 mapper 依赖的事实字段漂移。
 */
export function describeGlmModel(entry: GlmModelEntry, prefix?: string): string {
  const thinking = entry.thinkingDisableable ? '思考可关闭' : '思考恒开'
  const effort = entry.reasoningEfforts.length === 0
    ? '无档位字段'
    : '档位 ' + entry.reasoningEfforts.join('/')
  const modality = entry.supportsImages ? '输入 text + image' : '输入仅 text'
  const head = prefix === undefined || prefix === '' ? '' : prefix + '：'
  return head + [thinking, effort, modality, '上下文 ' + entry.defaultContextWindow].join('｜')
}

export interface GlmCatalogOptionOverrides {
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
  catalog: readonly GlmModelEntry[] = GLM_MODEL_CATALOG,
  overrides: GlmCatalogOptionOverrides = {},
): GlmModelOption[] {
  const enabled = overrides.enabledModelIds === undefined
    ? undefined
    : new Set(canonicalGlmModelIds(overrides.enabledModelIds, catalog))
  const contextWindowOverrides = overrides.contextWindowOverrides === undefined
    ? undefined
    : canonicalGlmModelOverrideKeys(overrides.contextWindowOverrides, catalog)
  return catalog.map((entry) => {
    const override = contextWindowOverrides?.[entry.id]
    const contextWindow = typeof override === 'number' && Number.isFinite(override) && override > 0
      ? Math.round(override)
      : entry.defaultContextWindow
    return {
      id: entry.id,
      name: entry.name,
      hint: entry.hint === '' ? describeGlmModel(entry) : entry.hint,
      // 未声明行默认不勾选：目录里多出一个 id 不等于它可以被安全调用。
      enabled: enabled === undefined ? entry.wire !== null : enabled.has(entry.id),
      defaultContextWindow: entry.defaultContextWindow,
      contextWindow,
      defaultMaxTokens: entry.defaultMaxTokens,
      reasoningEfforts: entry.reasoningEfforts,
      thinkingDisableable: entry.thinkingDisableable,
      wire: entry.wire ?? 'anthropic',
      supportsImages: entry.supportsImages,
      regions: entry.regions,
      description: entry.description,
    }
  })
}
