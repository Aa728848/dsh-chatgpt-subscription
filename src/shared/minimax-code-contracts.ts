
import type {
  AccountRotationStrategy,
  PoolAccountSummaryDto,
} from './account-pool-contracts.ts'

export const MINIMAX_CODE_PROVIDER_ID = 'minimax-code'
export const MINIMAX_CODE_PROVIDER_NAME = 'MiniMax Code（编程订阅）'

/** 区域。cn 用 account.minimax.cn / agent.minimax.cn；global 用对应 .io 域名。 */
export type MinimaxCodeRegion = 'cn' | 'global'

/**
 * 思考档位词汇；没有 `default` 档，调用方未选时不发送 effort，由各模型真实默认值决定。
 */
export type MinimaxCodeReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * 线路级思考档位表，供设置卡片渲染；单个模型接受哪些档位由 `reasoningEfforts` 给出。
 */
export const MINIMAX_CODE_REASONING_EFFORTS: readonly MinimaxCodeReasoningEffort[] =
  ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * 线路路由前缀；与 claude、kimi-code 等线路一致，不复用 Codex 的 `/api/dsh-chatgpt-subscription`。
 */
export const MINIMAX_CODE_ROUTE_PREFIX = '/minimax-code/api'

export interface MinimaxCodeAccount {
  id: string
  label: string
  email?: string
  /** 凭据代数，每次刷新自增；用于诊断两侧刷新争用。 */
  generation: number
  expiresAtMs: number
}

export interface MinimaxCodeCredentialStorage {
  /** minimax-native = 直接复用 MiniMax Code 的 auth.json；其余为插件自持。 */
  kind: 'minimax-native' | 'dpapi' | 'file'
  path?: string
}

export interface MinimaxCodeWebLogin {
  loginId: string
  userCode: string
  verificationUri: string
  expiresInSec: number
}

/**
 * 一个配额窗口；5 小时与每周窗口分别呈现，周窗口的渲染值是 percentage × boost。
 */
export interface MinimaxCodeQuotaWindow {
  /** 稳定标识，由客户端本地化成窗口名；不要在这里放展示文案。 */
  key: 'interval' | 'weekly'
  /** 剩余百分比（周窗口已乘上 boost）。服务端未给出时为 null。 */
  remainingPercent: number | null
  /** 已用百分比；由剩余百分比取反得到。 */
  usedPercent?: number
  /** 已用/总量；仅当服务端计数与其百分比自洽时才有值（见 host 侧消歧说明）。 */
  used?: number
  total?: number
  /** 该窗口重置的绝对时刻（Unix 毫秒）。 */
  resetsAtMs?: number
  /** 服务端把该窗口标为不限量。 */
  unlimited?: boolean
}

export interface MinimaxCodeQuota {
  label: string
  usedPercent?: number
  resetsAtMs?: number
  /** 每个窗口的明细；服务端只给了一个数字时缺省。 */
  windows?: MinimaxCodeQuotaWindow[]
  /** 本快照读取时刻（Unix 毫秒），便于卡片判断数据新旧。 */
  fetchedAtMs?: number
}

/** 一条模型行的思考形态；取值与 host 目录里的 MinimaxCodeThinkingMode 一致。 */
export type MinimaxCodeThinkingModeDto = 'always-on' | 'toggle' | 'forced-effort'

/**
 * 设置卡片的一行模型：目录描述模型是什么，这里描述本安装当前如何启用和限制它。
 */
export interface MinimaxCodeModelOption {
  id: string
  name: string
  /** 是否由 DSH 提供给会话模型选择器。 */
  enabled: boolean
  /** 目录声明的默认上下文窗口。 */
  defaultContextWindow: number
  /** 生效窗口：有覆盖值时用覆盖值，否则等于 `defaultContextWindow`。 */
  contextWindow: number
  /** 调用方不指定时，本线路请求的输出上限。 */
  defaultMaxTokens: number
  /** 本模型接受的思考档位；没有可选档位时缺省。 */
  reasoningEfforts?: string[]
  /** 会话未指定档位时使用的档位。 */
  defaultReasoningEffort?: string
  /** 思考形态：恒定开启 / 开关二态 / 强制带档位。 */
  thinking: MinimaxCodeThinkingModeDto
  description: string | null
}

/**
 * 每日签到偏好；账号自己的 region 决定源站，没有可配置窗口。
 */
export interface MinimaxCodeCheckinSettings {
  /** 是否由进程内调度器自动签到。 */
  enabled: boolean
}

/**
 * 设置卡片渲染的签到聚合。
 *
 * 有意不带账号身份：卡片只显示一行「今日已签 x/y」，不做逐账号明细。
 */
export interface MinimaxCodeCheckinSummary {
  enabled: boolean
  /** 参与签到的账号数（号池中当前可选的账号）。 */
  totalAccounts: number
  /** 今日已确认签到的账号数（本已签过，或由某次运行签成）。 */
  doneToday: number
  /** 今日签到面报告不可签的账号数（当日格非「可领」状态，按小时复查）。 */
  skippedToday: number
  /** 今日重试次数耗尽仍未签成的账号数。 */
  failedToday: number
  /** 调度器上次实际检查账号的时刻（Unix 毫秒），自动或手动；全部跳过时不刷新。 */
  lastRunAt: number | null
  /** 已签到账号当前连续签到天数的最大值；今天还没人签时缺省。 */
  streakDays?: number
  /** 最近一次运行实际领到的积分；本轮没人新签时缺省。 */
  claimedPoints?: number
}

export interface MinimaxCodeWebStatus {
  /** 线路总开关；关闭时适配器不暴露任何模型。 */
  enabled: boolean
  authenticated: boolean
  providerId: typeof MINIMAX_CODE_PROVIDER_ID
  region: MinimaxCodeRegion
  storage: MinimaxCodeCredentialStorage
  account?: MinimaxCodeAccount
  login?: MinimaxCodeWebLogin
  /** 硬编码目录渲染成的模型行（远端 `/v1/models` 不可用）。 */
  models: MinimaxCodeModelOption[]
  /** 每条被覆盖的模型当前保存的上下文窗口；未被覆盖的模型不出现。 */
  contextWindowOverrides: Record<string, number>
  /** 未指定时的全局思考档位；null 表示各模型用自己的默认档位。 */
  defaultReasoningEffort: MinimaxCodeReasoningEffort | null
  /** 是否启用本线路的生图工具。 */
  imageTools: boolean
  /** 无可用用量快照时为 undefined，UI 应优雅降级。 */
  quota?: MinimaxCodeQuota
  /**
   * 用量快照缺失原因：credential-not-accepted、unreachable、token-expired 或 stale。
   * token-expired 表示 token 到期，不等于未登录，UI 不应据此要求重新登录。
   */
  quotaUnavailable?: 'credential-not-accepted' | 'unreachable' | 'token-expired' | 'stale'
  /**
   * 本次应答是否正在刷新用量；true 时客户端应稍后重问以取得新快照。
   */
  quotaRefreshing?: boolean
  /** 本插件是否正在服务该 Provider 路由；被别的适配器占用时为 false。 */
  serving: boolean
  /** 路由被别的适配器占用时的诊断文案。 */
  conflict: string | null
  /**
   * 凭据是否由本插件持有；桌面端凭据只续期不删除，因此登出对它无效。
   */
  ownedByPlugin: boolean
  /**
   * 号池账号的非机密展示条目；桌面端账号标记为不可删除。
   */
  accounts?: PoolAccountSummaryDto[]
  /** 下一个请求会使用的账号。 */
  activeAccountId?: string
  /** 号池调度策略；无号池时缺省为顺序耗尽。 */
  rotationStrategy?: AccountRotationStrategy
  /** 本进程是否装载了号池。false 时卡片按单凭据模式渲染。 */
  poolInstalled?: boolean
  /** 每日签到聚合；未装载签到调度器时为 null。 */
  checkin?: MinimaxCodeCheckinSummary | null
}

/** 一张可用的重置卡。 */
export interface MinimaxCodeResetCardDto {
  cardId: string
  /** 卡的来源，消费时原样回传。 */
  sourceType: string
  /** 到期时刻（Unix 毫秒）。 */
  expiresAtMs: number
  createdAtMs: number
  /** 幂等键：消费时原样回传，服务端据此去重。 */
  outBizNo: string
}

/** 近 30 天重置卡流水的一条记录。 */
export interface MinimaxCodeResetCardFlowDto {
  cardId: string
  eventType: 'GRANT' | 'USE'
  createdAtMs: number
}

/** 重置卡面板：可用卡 + 流水。 */
export interface MinimaxCodeResetCardsDto {
  cards: MinimaxCodeResetCardDto[]
  flows: MinimaxCodeResetCardFlowDto[]
  fetchedAtMs: number
}

/**
 * 消费重置卡的结果；REPLAYED/LOCK_BUSY/RETRYABLE_FAIL 需要用同一张卡重试确认，换卡会多消费。
 */
export type MinimaxCodeResetOutcome =
  | 'SUCCESS'
  | 'REPLAYED'
  | 'EXPIRED'
  | 'NOT_FOUND'
  | 'RETRYABLE_FAIL'
  | 'LOCK_BUSY'

export interface MinimaxCodeResetResultDto {
  outcome: MinimaxCodeResetOutcome
  cards: MinimaxCodeResetCardsDto
}
