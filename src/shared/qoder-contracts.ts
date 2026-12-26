
/** host/client 共享契约；类型名冻结，任何凭据都不得越过这条边界。 */

import type {
  AccountPoolStatusDto,
  PoolAccountSummaryDto,
} from './account-pool-contracts.ts'

export const QODER_PROVIDER_ID = 'qoder'

export const QODER_PROVIDER_NAME = 'Qoder（订阅）'

/**
 * 路由前缀（host 暴露、client 消费）。
 *
 * 与其余各订阅线路一致：每条线路把自己的设置面挂在 `/<line>/api` 下，
 * 不挂到 Codex 那条线路的 `/api/dsh-chatgpt-subscription` 前缀下面。
 */
export const QODER_ROUTE_PREFIX = '/qoder/api'

/**
 * 账号所属区域。
 */
export type QoderRegion = 'global' | 'cn'

/** 全部区域，声明顺序即设置页的默认顺序（全球区在前：它是唯一支持浏览器设备流的）。 */
export const QODER_REGIONS: readonly QoderRegion[] = ['global', 'cn']

export function isQoderRegion(value: unknown): value is QoderRegion {
  return value === 'global' || value === 'cn'
}

/**
 * 本线路能命名的思考档位。
 *
 * 取值就是 DSH 的完整档位词汇，而不是上游那几档：上游不认识的档位一律被
 * `convergeQoderEffort`（host 侧 `types.ts`）收敛到**模型真实梯子**上再发出去，
 * 两份词汇表是分开的——详见 `QODER_REASONING_EFFORTS` 的注释。
 */
export type QoderReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * 线路级档位词汇表，从低到高。
 */
export const QODER_REASONING_EFFORTS: readonly QoderReasoningEffort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

export function isQoderReasoningEffort(value: unknown): value is QoderReasoningEffort {
  return typeof value === 'string' && (QODER_REASONING_EFFORTS as readonly string[]).includes(value)
}

/**
 * 一只额度桶的稳定标识。
 * - `personal`：`userQuota`，账号自带的周期额度。
 * - `sota`：`dedicatedResourcePackages` 里标题为 `sota model series` 的专属积分包。
 */
export type QoderQuotaBucketKind = 'personal' | 'add-on' | 'org' | 'sota'

/**
 * 一只额度桶。
 */
export interface QoderQuotaBucketDto {
  kind: QoderQuotaBucketKind
  total: number | null
  used: number | null
  remaining: number | null
  unit: string | null
  /** 专属积分包的到期时间；普通桶没有这个字段。 */
  expiresAt?: number | null
  /** 上游明确报告该专属包当前可用；缺失时不当作可用。 */
  available?: boolean
}

/**
 * 某一时刻的整份额度快照。
 *
 * `buckets` 只装上游真的报了的桶；一只桶都不认识时快照本身不下发（卡片显示
 * 「读不出来」而不是一张全空的卡）。
 */
export interface QoderQuotaSnapshotDto {
  buckets: QoderQuotaBucketDto[]
  expiresAt: number | null
  /**
   * 上游明说「额度已用尽」。
   *
   * 它是**账号层面的事实**，不是某只桶的数字：三只桶全是 0 时上游也会这么报，
   * 而卡片此前只看得见 0/0，于是「额度看着还在」与「请求被拒」同时成立。
   * 上游没报这个字段时为 false（快照里的桶仍然是事实）。
   */
  quotaExceeded: boolean
  upgradeUrl: string | null
  fetchedAt: number
  region: QoderRegion
}

/** 单次输出上限的解析来源；`'default'` 表示 QCS 未下发配置或读取失败时的兜底预算。 */
export type QoderOutputTokensSource = 'override' | 'env' | 'catalog' | 'qcs' | 'default'

/** 逐模型覆盖与环境变量允许的单次输出上限硬顶（防止配置误填超大值）。 */
export const QODER_MAX_OUTPUT_TOKENS_CEILING = 1_048_576

/**
 * 设置卡片渲染的一行模型（图标 + 名称 + 行尾勾）。
 */
export interface QoderModelOption {
  id: string
  name: string
  hint: string
  enabled: boolean
  defaultContextWindow: number
  /** 生效窗口：有覆盖值时用覆盖值，否则等于 `defaultContextWindow`。 */
  contextWindow: number
  /** 当前生效的单次输出上限；按「逐模型覆盖 → 环境变量 → 目录声明 → QCS → 默认 32,000」解析。 */
  defaultMaxTokens: number
  /** 未应用用户逐模型覆盖前的基线输出上限（用于设置页重置回显）。 */
  baseMaxTokens?: number
  /** 当前生效输出上限的解析来源。 */
  maxTokensSource?: QoderOutputTokensSource
  reasoningEfforts: readonly QoderReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  regions: readonly QoderRegion[]
  description: string | null
  /**
   * 目录 `price_factor`：该模型的消耗倍率。`0` 是免费而不是缺失；
   * 缺省表示上游没有声明，客户端不画倍率（不能默认成 1×）。
   */
  priceFactor?: number
}

/**
 * 一个池内账号的展示行。
 *
 * 扩展共享的 `PoolAccountSummaryDto`，因此同样只带非机密信息：
 * 这里没有任何字段派生自 job token、PAT 或刷新令牌，连 token 的片段也不给。
 */
export interface QoderAccountSummaryDto extends PoolAccountSummaryDto {
  region: QoderRegion
  origin: 'device' | 'pat' | 'adopt'
  email?: string
  accountName?: string
}

/**
 * 设备流登录流程的实时状态，卡片轮询它。
 *
 * 这条线路**不开本地回调端口**：流程跑在 host 上，卡片只跟随这里
 * （与其余各线路的登录面同构）。用户在浏览器里人工确认，host 轮询取回凭据。
 */
export interface QoderLoginFlowStatus {
  status: 'idle' | 'pending' | 'complete' | 'error'
  region?: QoderRegion
  /** 浏览器必须打开的授权页（`https://qoder.com/device/selectAccounts?…`，由 host 拼）。 */
  authorizeUrl?: string
  startedAt?: number
  completedAt?: number
  expiresAt?: number
  pollIntervalSec?: number
  progress?: string
  uid?: string
  /** 失败原因（面向用户，不是堆栈）。 */
  error?: string
  /** 本次失败是否值得自动重试（传输类失败为 true，协议类与用户取消为 false）。 */
  retryable?: boolean
}

export interface QoderSettingsUpdateDto {
  enabled?: boolean
    /**
   * 模型勾选，**三态**（与 host 的 `QoderModelSettings` 同源）：
   *
   * - `null` = 不过滤，目录里的每一个模型都可用（出厂状态）。
   * - `[]` = 用户明确把每一个模型都关掉。
   * - 非空 = 白名单，只有列出的那些可用。
   */
  enabledModelIds?: string[] | null
  contextWindowOverrides?: Record<string, number | null>
  /** 逐模型单次输出上限覆盖；`null` 删除单个覆盖并恢复基线预算。 */
  maxTokensOverrides?: Record<string, number | null>
  defaultReasoningEffort?: QoderReasoningEffort | null
  selectedAccountId?: string | null
  checkinEnabled?: boolean
  /** 是否由后台调度器自动领取当前账号的可用奖励；缺省关闭。 */
  checkinAutoClaim?: boolean
  /** SOTA 模型是否只允许使用仍有有效 SOTA 专属积分的账号；缺省关闭。 */
  sotaModelsRequireCredits?: boolean
}

export interface QoderCheckinCampaignDto {
  id: string
  title: string
  claimed: boolean
  /**
   * 上游明说这一轮现在还能不能领；上游没说时缺省。
   *
   * 与 `claimed` 分开是因为两者不是同一件事：`claimable: false` 既可能是已领取，也可能是
   * 这一轮还没开始——把它一律读成「已领取」会让卡片对着一轮未开放的活动说谎。
   */
  claimable?: boolean
  rewardCredits?: number
}

export interface QoderCheckinListDto {
  enabled: boolean
  campaigns: QoderCheckinCampaignDto[]
}

export interface QoderConnectionDto {
  connected: boolean
  latencyMs: number
  account: QoderAccountSummaryDto | null
  model: string | null
  checkedAt: number
  error?: string
}

/**
 * adopt（本机已登录的 qodercli 客户端登录态）的一次尝试结果。
 *
 * adopt 只是省一次登录的快捷路径，**失败永不阻断**：每个 `reason` 对应一种
 * 「换一条路登录」的说明，卡片据此给出不同的下一步。
 */
export interface QoderAdoptResultDto {
  attempted: boolean
  adopted: boolean
  /**
   * 失败原因。
   *
   * `unsupported-shape` 是「读懂了但没有认出的字段组合」；`not-a-qoder-login` 是
   * 「文件在、能解密，但里面没有 access_token」；`region-unresolved` 是「解密成功但
   * 两个区域的 userinfo 都不认这把 token」——三者的下一步不同，所以分开。
   */
  reason?: 'no-credentials-file' | 'invalid-credentials' | 'unsupported-shape' | 'not-a-qoder-login' | 'region-unresolved'
  region?: QoderRegion
}

/** 一条逐请求缓存观察；账号/会话只以哈希出现，不能反推凭据。 */
export interface QoderCacheObservationDto {
  at: number
  model: string
  account: string
  session: string
  system: string
  tools: string
  messages: number
  bodyChars: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** 本进程累计的缓存用量（只读展示，不含金额）。 */
export interface QoderCacheStatsDto {
  cacheReadTokens: number
  missedInputTokens: number
  cacheWriteTokens: number
  requests: number | null
  replay?: QoderReplayDiagnosticsDto
  recent?: QoderCacheObservationDto[]
}

/**
 * 被跳过的推理回放。
 *
 * 跳过是正确行为（跨模型回放本来就不该发生），所以它不是错误；但它必须是可观测的：
 * 「回放正常工作」与「判定过严把同模型的思考也拦掉了」在表现上一模一样，
 * 只有这三个数字能把两者分开。
 */
export interface QoderReplayDiagnosticsDto {
  skippedForeignReasoning: number
  skippedUnmarkedReasoning: number
  skippedEmptyReasoning: number
}

/**
 * 设置卡片与 composer 徽标渲染所需的全部状态。
 *
 * 继承共享的号池切片，因此每条元素只带非机密展示信息；令牌永远不过这条边界。
 */
export interface QoderQueueStatusDto {
  position: number
  /** `queueCount=0` 但上游把请求放进队列：胶囊显示「排队中」而不是空白。 */
  waiting?: boolean
  /** 上游建议的重试秒数；上游没给就不出现。 */
  retryAfterSeconds?: number
  observedAt: number
}

export interface QoderStatusDto extends Partial<AccountPoolStatusDto> {
  enabled?: boolean
  checkinEnabled?: boolean
  /** 自动领取开关；只有签到与本项都开启时后台才会领取。 */
  checkinAutoClaim?: boolean
  /** SOTA 模型仅在账号有有效 SOTA 专属积分时启用。 */
  sotaModelsRequireCredits?: boolean
  authenticated: boolean
  hasCredentials: boolean
  providerId: typeof QODER_PROVIDER_ID
  storagePath: string
  /** 下一次登录要用的区域（设备流只在全球区开放）。 */
  region: QoderRegion
  account: QoderAccountSummaryDto | null
  quota: QoderQuotaSnapshotDto | null
  lastFetchedAt: number | null
  quotaRefreshing?: boolean
  /** 额度读取失败的原因；与快照并列给出，而不是互相取代。 */
  quotaError?: string | null
  /**
   * 最近一次观察到的上游排队位置（本进程内有效，几分钟后自动过期）。
   *
   * 排队只在失败报文里出现一次，而 `/status` 不经过对话请求——不在这里带出来，用户就只在
   * 报错里见过一次「排在第 N 位」。位置为 0 或没有排队时为 null（0 不是位置）。
   */
  queue?: QoderQueueStatusDto | null
    /**
   * 本次应答背后是否正在刷新**模型目录**。
   *
   * 形状与 {@link quotaRefreshing} 同一条约定：host 先拿缓存（或随包兜底表）把
   * 应答发出去，源头上那次刷新跑在应答背后。客户端据此知道「选择器里的兜底行
   * 马上会被真实目录顶掉」，从而排一次补读——60 秒轮询太慢，用户等不到。
   */
  catalogRefreshing?: boolean
  models: QoderModelOption[]
    /**
   * 用户存下来的模型勾选，**三态**：`null` = 不过滤（全部可用）、
   * `[]` = 全关、非空 = 白名单。
   *
   * 如实下发（`null` 也是一个要下发的值）：客户端要靠它区分「没挑过」与
   * 「挑完又全清」，两者在 `models[].enabled` 上看起来是一样的。
   */
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  /** 已保存的逐模型单次输出上限覆盖（正安全整数，不超过 `QODER_MAX_OUTPUT_TOKENS_CEILING`）。 */
  maxTokensOverrides?: Record<string, number>
  defaultReasoningEffort: QoderReasoningEffort | null
  login?: QoderLoginFlowStatus | null
  /**
   * 本进程累计的缓存用量；尚无样本时为 undefined。
   *
   * 客户端把「未下发」与「下发了一个 0」分开渲染（占位符 vs 真实的 0%），
   * 所以这里刻意是可选的：缺失表达的是「还不知道」，不是「没有命中」。
   */
  cacheStats?: QoderCacheStatsDto
  serving: boolean
  conflict: string | null
}
