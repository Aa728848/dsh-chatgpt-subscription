
/** host/client 共享契约；类型名冻结，任何凭据都不得越过这条边界。 */

import type {
  AccountPoolStatusDto,
  PoolAccountSummaryDto,
} from './account-pool-contracts.ts'

export const GLM_CODING_PLAN_PROVIDER_ID = 'glm-coding-plan'

export const GLM_CODING_PLAN_PROVIDER_NAME = 'GLM（ZCode 账号）'

/**
 * 路由前缀（host 暴露、client 消费）。
 *
 * 与其余各订阅线路一致：每条线路把自己的设置面挂在 `/<line>/api` 下，
 * 不挂到 Codex 那条线路的 `/api/dsh-chatgpt-subscription` 前缀下面。
 */
export const GLM_CODING_PLAN_ROUTE_PREFIX = '/glm-coding-plan/api'

/**
 * 账号所属区域。
 */
export type GlmRegion = 'cn' | 'intl'

export type GlmWire = 'anthropic' | 'openai'

/**
 * 本线路能命名的思考档位。
 */
export type GlmReasoningEffort = 'low' | 'high' | 'max'

/**
 * 线路级档位词汇表，从低到高。
 * 设置卡片只渲染这一份列表——它是**线路级词汇表**，不是某个模型的能力表。
 */
export const GLM_REASONING_EFFORTS: readonly GlmReasoningEffort[] = ['low', 'high', 'max']

export function isGlmRegion(value: unknown): value is GlmRegion {
  return value === 'cn' || value === 'intl'
}

/** 协议面参数是否是这条线路的两种面之一。 */
export function isGlmWire(value: unknown): value is GlmWire {
  return value === 'anthropic' || value === 'openai'
}

/**
 * 配额窗口的稳定标识。
 */
export type GlmQuotaWindowKey = 'five-hour' | 'weekly' | 'monthly'

/**
 * 账号当前**用的是什么额度**。
 */
export type GlmAllowanceKind = 'plan' | 'free-trial' | 'unknown'

/** 额度类型参数是否落在本线路认识的三个取值上。 */
export function isGlmAllowanceKind(value: unknown): value is GlmAllowanceKind {
  return value === 'plan' || value === 'free-trial' || value === 'unknown'
}

/**
 * 一个配额窗口。
 *
 * 呈现单位是「已用百分比」而不是「剩余百分比」：额度型套餐（CREDIT_LIMIT）
 * 的比例 = `currentValue`/`usage`，与 token 型（TOKENS_LIMIT）不同源，
 * 归一成本线路统一的一个已用百分比才能画同一条进度条。
 */
export interface GlmQuotaWindow {
  key: GlmQuotaWindowKey
  usedPercent: number | null
  resetsAt: number | null
}

export interface GlmQuotaSnapshotDto {
  planName: string | null
  planLevel: string | null
  windows: GlmQuotaWindow[]
  renewsAt: number | null
  fetchedAt: number
  sources: string[]
  /**
   * 当前这份快照背后用的是付费套餐还是免费体验额度。
   */
  allowance?: GlmAllowanceKind
}

export interface GlmModelOption {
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
   * 这是「模型真实梯子」，与 `GLM_REASONING_EFFORTS`（线路级词汇表）是两回事。
   */
  reasoningEfforts: readonly GlmReasoningEffort[]
  thinkingDisableable: boolean
  /** 该模型走哪个协议面。 */
  wire: GlmWire
  supportsImages: boolean
  regions: readonly GlmRegion[]
  description: string | null
}

/**
 * 一个池内账号的展示行。
 *
 * 扩展共享的 `PoolAccountSummaryDto`，因此同样只带非机密信息：
 * 这里没有任何字段派生自 OAuth token、业务 JWT 或 Coding Plan Key，
 * 连「Key 的后四位」这类片段也不给。
 */
export interface GlmAccountSummaryDto extends PoolAccountSummaryDto {
  region: GlmRegion
  organizationId?: string
  accountName?: string
}

/** 账号身份（设置卡片渲染用），不带任何凭据。 */
export interface GlmAccountDto {
  id: string
  userId: string | null
  email: string | null
  displayName: string | null
  region: GlmRegion
  authenticatedAt: number | null
}

/**
 * 浏览器 OAuth 登录流程的实时状态，卡片轮询它。
 *
 * 浏览器不是卡片能控制的东西，所以流程跑在 host 上，卡片只跟随这里
 * （与其余各线路的登录面同构）。
 */
export interface GlmLoginFlowStatus {
  status: 'idle' | 'pending' | 'complete' | 'error'
  region?: GlmRegion
  /** 浏览器必须打开的授权页（已带上 appId / client_id 参数）。 */
  authorizeUrl?: string
  startedAt?: number
  completedAt?: number
  expiresAt?: number
  pollIntervalSec?: number
  progress?: string
  email?: string
  /** 失败原因（面向用户，不是堆栈）。 */
  error?: string
  /**
   * 本次失败是否值得自动回落。
   */
  retryable?: boolean
}

export interface GlmSettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: GlmReasoningEffort | null
  selectedAccountId?: string | null
}

export interface GlmConnectionDto {
  connected: boolean
  latencyMs: number
  account: GlmAccountSummaryDto | null
  model: string | null
  checkedAt: number
  error?: string
}

/**
 * adopt（本机已登录的 ZCode 客户端登录态）的一次尝试结果。
 */
export interface GlmAdoptResultDto {
  attempted: boolean
  adopted: boolean
  reason?:
    | 'no-credentials-file'
    | 'secret-unavailable'
    | 'decrypt-failed'
    | 'token-expired'
    | 'exchange-failed'
    | 'not-a-zcode-login'
  region?: GlmRegion
}

/**
 * 设置卡片与 composer 徽标渲染所需的全部状态。
 *
 * 继承共享的号池切片，因此每条元素只带非机密展示信息；令牌永远不过这条边界。
 */
export interface GlmStatusDto extends Partial<AccountPoolStatusDto> {
  enabled?: boolean
  authenticated: boolean
  hasCredentials: boolean
  providerId: typeof GLM_CODING_PLAN_PROVIDER_ID
  storagePath: string
  region: GlmRegion
  account: GlmAccountDto | null
  quota: GlmQuotaSnapshotDto | null
  lastFetchedAt: number | null
  quotaRefreshing?: boolean
  /** 配额读取失败的原因；与快照并列给出，而不是互相取代。 */
  quotaError?: string | null
  models: GlmModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: GlmReasoningEffort | null
  login?: GlmLoginFlowStatus | null
  /**
   * 登录落盘时探活认定的额度类型（付费套餐 / 免费体验额度 / 未判定）。
   *
   * 与 `quota.allowance` 分开给：免费额度账号很可能**读不到配额快照**
   * （配额接口本身可能就是它拒绝服务的那一面），那时只有这一项能诚实地告诉用户
   * 「你是免费体验额度，不是付费套餐」。
   */
  allowance?: GlmAllowanceKind
  serving: boolean
  conflict: string | null
}
