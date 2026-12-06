
/** host/client 共享契约；类型名冻结，任何凭据都不得越过这条边界。 */

import type {
  AccountPoolStatusDto,
  PoolAccountSummaryDto,
} from './account-pool-contracts.ts'

export const STEP_CODE_PROVIDER_ID = 'step-code'

export const STEP_CODE_PROVIDER_NAME = 'Step Code（Step Plan 订阅）'

/**
 * 路由前缀（host 暴露、client 消费）。
 *
 * 与其余各订阅线路一致：每条线路把自己的设置面挂在 `/<line>/api` 下，
 * 不挂到 Codex 那条线路的 `/api/dsh-chatgpt-subscription` 前缀下面。
 */
export const STEP_CODE_ROUTE_PREFIX = '/step-code/api'

/**
 * 凭据 profile：线路里唯一的「凭据种类 + 区域」联合。
 */
export type StepCodeProfile = 'step_plan' | 'step_plan_oversea' | 'platform_cn' | 'platform_oversea'

/**
 * 全部 profile，声明顺序即设置页的默认顺序。
 *
 * 它是**线路认识的凭据清单**，不是模型清单，也不是凭据优先级。
 */
export const STEP_CODE_PROFILES: readonly StepCodeProfile[] = [
  'step_plan',
  'step_plan_oversea',
  'platform_cn',
  'platform_oversea',
]

/**
 * 账号所属区域。
 */
export type StepCodeRegion = 'cn' | 'intl'

/**
 * profile → 区域。
 *
 * 这是四行 profile 表里**唯一**由 profile 自述、无需再查端点的映射，所以放进共享契约：
 * host 与 client 都要在只拿到 profile 的场合回答区域（卡片列、区域徽标、
 * 跨区报错的措辞），两份实现各写一张表就是一次漂移。
 */
const REGION_BY_PROFILE: Readonly<Record<StepCodeProfile, StepCodeRegion>> = {
  step_plan: 'cn',
  step_plan_oversea: 'intl',
  platform_cn: 'cn',
  platform_oversea: 'intl',
}

export function stepCodeRegionOf(profile: StepCodeProfile): StepCodeRegion {
  return REGION_BY_PROFILE[profile]
}

export function isStepCodeProfile(value: unknown): value is StepCodeProfile {
  return typeof value === 'string' && (STEP_CODE_PROFILES as readonly string[]).includes(value)
}

export function isStepCodeRegion(value: unknown): value is StepCodeRegion {
  return value === 'cn' || value === 'intl'
}

/**
 * 本线路能命名的思考档位。
 *
 * 取值就是 DSH 的完整档位词汇，而不是上游那一档或几档：上游不认识的档位一律被
 * `convergeStepCodeEffort`（host 侧 `types.ts`）收敛到**模型真实梯子**上再发出去，
 * 两份词汇表是分开的——详见 `STEP_CODE_REASONING_EFFORTS` 的注释。
 */
export type StepCodeReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * 线路级档位词汇表，从低到高。
 * 设置卡片只渲染这一份列表——它是**线路级词汇表**，不是某个模型的能力表。
 */
export const STEP_CODE_REASONING_EFFORTS: readonly StepCodeReasoningEffort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

export function isStepCodeReasoningEffort(value: unknown): value is StepCodeReasoningEffort {
  return typeof value === 'string' && (STEP_CODE_REASONING_EFFORTS as readonly string[]).includes(value)
}

/**
 * 额度窗口的稳定标识。
 *
 * 两条取值分属**两代套餐**，上游同时在用，所以是三个而不是两个：
 *
 * - `five-hour`：老式 5 小时滚动窗口（载荷字段 `five_hour_usage_left_rate`）。
 */
export type StepCodeQuotaWindowKey = 'five-hour' | 'weekly' | 'credit'

/** 一个额度窗口。 */
export interface StepCodeQuotaWindow {
  key: StepCodeQuotaWindowKey
  /** 已用百分比，0-100。上游没给出有界额度时为 null（不是 0%）。 */
  usedPercent: number | null
  resetsAt: number | null
}

/**
 * 一个 Credit 桶。
 *
 * 新式套餐（`plan_family=2`）把额度拆成若干桶（订阅额度 / 充值额度 …），
 * 每个桶有自己的总额、剩余与失效时刻。它们不是「窗口」——窗口有已用百分比，
 * 桶有绝对量，所以两种形状分别建模，不硬塞进同一张进度条。
 */
export interface StepCodeQuotaBucket {
  total: number
  remaining: number
  expiresAt: number | null
  resetsAt: number | null
}

/**
 * 某一时刻的整份额度快照。
 *
 * `kind` 如实记录读到的是哪一代套餐，而不是把两代揉成一份「看起来一样」的形状：
 * 老式账号只有两个窗口，新式账号只有 Credit 桶，混在一起会让卡片画出一条
 * 上游从没说过存在的进度条。
 */
export interface StepCodeQuotaSnapshotDto {
  /**
   * 读到的是哪一代载荷。
   *
   * - `windowed`：老式的 5 小时 / 周窗口。
   * - `credit`：新式的 Credit 月池。
   * - `unknown`：两端都认不出来（上游改版、或账号根本没有 Step Plan 套餐）。
   */
  kind: 'windowed' | 'credit' | 'unknown'
  planName: string | null
  planFamily: number | null
  windows: StepCodeQuotaWindow[]
  creditBuckets: StepCodeQuotaBucket[]
  renewsAt: number | null
  fetchedAt: number
  sources: string[]
  region: StepCodeRegion
  /**
   * 可用重置卡数量。
   *
   * `null` 表示上游未应答或响应形状不可识别；`0` 表示明确读到零张。
   * 本线路只展示数量，永远不自动使用或兑换重置卡。
   */
  resetCards: number | null
}

/** 额度活动的公开状态；每个取值对应一种用户可见结论。 */
export type StepCodeCampaignState =
  | 'disabled'
  | 'idle'
  | 'claimable'
  | 'not_open'
  | 'sold_out'
  | 'claimed'
  | 'verification_required'
  | 'rate_limited'
  | 'granting'
  | 'granted'
  | 'uncertain'
  | 'failed'
  | 'unavailable'

/**
 * 额度活动的只读状态切片。
 *
 * 这里没有任何凭据或桌面端一次性 token；`verifyUrl` 只在服务端要求实名认证时出现，
 * 供用户主动打开官方认证页。
 */
export interface StepCodeCampaignStatusDto {
  enabled: boolean
  state: StepCodeCampaignState
  checkedAt: number | null
  lastAttemptAt: number | null
  retryAfterSeconds: number | null
  verifyUrl: string | null
  /** 面向用户的失败原因；不得包含上游响应正文或任何凭据。 */
  error?: string | null
}

/**
 * 设置卡片渲染的一行模型（图标 + 名称 + 一句话描述 + 行尾勾）。
 */
export interface StepCodeModelOption {
  id: string
  name: string
  hint: string
  enabled: boolean
  defaultContextWindow: number
  /** 生效窗口：有覆盖值时用覆盖值，否则等于 `defaultContextWindow`。 */
  contextWindow: number
  defaultMaxTokens: number
  /**
   * 该模型**真实**接受的思考档位；空数组表示它不接受 `reasoning_effort`。
   *
   * 这是「模型真实梯子」，与 `STEP_CODE_REASONING_EFFORTS`（线路级词汇表）是两回事。
   */
  reasoningEfforts: readonly StepCodeReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  maxInputTokens: number
  profiles: readonly StepCodeProfile[]
  description: string | null
}

/**
 * 一个池内账号的展示行。
 *
 * 扩展共享的 `PoolAccountSummaryDto`，因此同样只带非机密信息：
 * 这里没有任何字段派生自 api_key、Oasis-Token 或账号密码，连 Key 的片段也不给。
 */
export interface StepCodeAccountSummaryDto extends PoolAccountSummaryDto {
  profile: StepCodeProfile
  region: StepCodeRegion
  accountName?: string
}

/**
 * 云端轮询登录流程的实时状态，卡片轮询它。
 *
 * 这条线路**不开本地回调端口**：流程跑在 host 上，卡片只跟随这里
 * （与其余各线路的登录面同构）。用户在浏览器里人工确认，host 轮询取回凭据。
 */
export interface StepCodeLoginFlowStatus {
  status: 'idle' | 'pending' | 'complete' | 'error'
  profile?: StepCodeProfile
  /** 浏览器必须打开的授权页（`{authBase}/cli-login-remote?flow_id=…`，由客户端自己拼）。 */
  authorizeUrl?: string
  startedAt?: number
  completedAt?: number
  expiresAt?: number
  pollIntervalSec?: number
  progress?: string
  uid?: string
  /** 失败原因（面向用户，不是堆栈）。 */
  error?: string
  /**
   * 本次失败是否值得自动回落。
   */
  retryable?: boolean
}

export interface StepCodeSettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: StepCodeReasoningEffort | null
  selectedAccountId?: string | null
    /**
     * 是否在请求里发送缓存参数（见本文件的缓存一节）。
     */
  cacheRequestParams?: boolean
  autoClaimCampaigns?: boolean
}

export interface StepCodeConnectionDto {
  connected: boolean
  latencyMs: number
  account: StepCodeAccountSummaryDto | null
  model: string | null
  checkedAt: number
  error?: string
}

/**
 * adopt（本机已登录的 stepcode 客户端登录态）的一次尝试结果。
 *
 * adopt 只是省一次登录的快捷路径，**失败永不阻断**：每个 `reason` 对应一种
 * 「换一条路登录」的说明，卡片据此给出不同的下一步。
 */
export interface StepCodeAdoptResultDto {
  attempted: boolean
  adopted: boolean
    /**
     * 失败原因。
     * `not-a-stepcode-login` 是「文件在、也能解析，但里面不是 Step 的登录态」
     * （例如同一份 auth.json 里别的 provider 条目），与 `unsupported-shape`
     */
  reason?: 'no-credentials-file' | 'invalid-credentials' | 'unsupported-shape' | 'not-a-stepcode-login'
  profile?: StepCodeProfile
  region?: StepCodeRegion
}

/**
 * 开发者中心额度凭据的**状态**（不是凭据本身）。
 *
 * 额度面用 `Cookie: Oasis-Token=<t>; Oasis-Webid=<device_id>` 鉴权，那个 token
 * 等价于一次账号登录。它只存在于 host，永远不过这条边界；这里下发的只是
 * 「有没有、从哪来、大概什么时候过期、读它时出了什么问题」。
 */
export interface StepCodeQuotaCredentialStatusDto {
  hasCredential: boolean
  source: 'auto' | 'manual' | null
  account?: string | null
  expiresAt?: number | null
  error?: string | null
}

/**
 * 请求侧缓存参数的出厂状态：关。
 */
export const STEP_CODE_CACHE_REQUEST_PARAMS_DEFAULT = false

/** 自动领取额度活动包的出厂状态：关。 */
export const STEP_CODE_AUTO_CLAIM_CAMPAIGNS_DEFAULT = false

/**
 * `prompt_cache_key` 的长度上限：64 个**码点**。
 *
 * 按码点而不是 UTF-16 长度截断，是因为这个值会是一段会话 id 之类的短标识，
 * 而代理链与日志系统都按字符数计长；按码点截断得到的字符串在任何一种计数下都不会超标。
 */
export const STEP_CODE_PROMPT_CACHE_KEY_MAX_LENGTH = 64

/**
 * 响应侧「缓存读入量」的解析优先级，从先到后。
 *
 * 这条链是本线路最容易被想当然的一处，顺序有理由：
 *
 * 1. `prompt_tokens_details.cached_tokens` —— OpenAI 规范的字段，最优先。
 */
export const STEP_CODE_CACHE_READ_FIELD_ORDER = [
  'prompt_tokens_details.cached_tokens',
  'cache_read_input_tokens',
  'cached_tokens',
  'prompt_cache_hit_tokens',
] as const

/**
 * 缓存**写**入量在本线路恒为 0，卡片据此显式声明。
 */
export const STEP_CODE_CACHE_WRITE_NOTE = 'always-zero-on-this-route'

/**
 * 模型单价在官方表里全为 0，因此本线路的缓存用量卡片**只剩 token 维度**。
 */
export const STEP_CODE_PRICING_STATUS = 'undocumented-zero' as const

/**
 * 本进程累计的缓存用量（**只读展示**，不含任何金额）。
 *
 * 只放 token：官方模型表把 cost 四键全写成 0（{@link STEP_CODE_PRICING_STATUS}），
 * 所以卡片能诚实给出的只有「读入多少、未命中多少、样本多大」这三件事。
 */
export interface StepCodeCacheStatsDto {
  cacheReadTokens: number
  missedInputTokens: number
  cacheWriteTokens: number
  /** 这些数字覆盖了几次请求；样本未知时为 null（卡片据此决定要不要显示样本量）。 */
  requests: number | null
}

/**
 * 设置卡片与 composer 徽标渲染所需的全部状态。
 *
 * 继承共享的号池切片，因此每条元素只带非机密展示信息；令牌永远不过这条边界。
 */
export interface StepCodeStatusDto extends Partial<AccountPoolStatusDto> {
  enabled?: boolean
  authenticated: boolean
  hasCredentials: boolean
  providerId: typeof STEP_CODE_PROVIDER_ID
  storagePath: string
  /** 下一次登录要用的 profile；区域由它唯一决定。 */
  profile: StepCodeProfile
  account: StepCodeAccountSummaryDto | null
  quota: StepCodeQuotaSnapshotDto | null
  lastFetchedAt: number | null
  quotaRefreshing?: boolean
  /** 额度读取失败的原因；与快照并列给出，而不是互相取代。 */
  quotaError?: string | null
  models: StepCodeModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: StepCodeReasoningEffort | null
  login?: StepCodeLoginFlowStatus | null
  /** 开发者中心额度凭据的状态（**不是**凭据本身）。 */
  quotaCredential?: StepCodeQuotaCredentialStatusDto
  campaign: StepCodeCampaignStatusDto
  cacheRequestParams: boolean
  /**
   * 本进程累计的缓存用量；尚无样本时为 undefined。
   *
   * 客户端把「未下发」与「下发了一个 0」分开渲染（占位符 vs 真实的 0%），
   * 所以这里刻意是可选的：缺失表达的是「还不知道」，不是「没有命中」。
   */
  cacheStats?: StepCodeCacheStatsDto
  cacheHint?: { idleMs: number; totalTokens: number }
  serving: boolean
  conflict: string | null
}
