
/** 本线路 host 侧静态事实；端点、字段与档位只取自已验证的上游事实。 */

import type {
  StepCodeProfile,
  StepCodeReasoningEffort,
  StepCodeRegion,
} from '../../../shared/step-code-contracts.ts'
import {
  STEP_CODE_PROVIDER_ID,
  STEP_CODE_PROVIDER_NAME,
  STEP_CODE_REASONING_EFFORTS,
  stepCodeRegionOf,
} from '../../../shared/step-code-contracts.ts'

export const PROVIDER_ID = STEP_CODE_PROVIDER_ID
export const PROVIDER_NAME = STEP_CODE_PROVIDER_NAME

export const STEP_CODE_EFFORTS = STEP_CODE_REASONING_EFFORTS

/**
 * 这条线路的凭据是从哪来的。
 *
 * - `browser`：云端轮询的浏览器授权（Step Plan 订阅）。
 * - `apiKey`：用户手动粘贴的开放平台 API Key（按量计费）。
 */
export type StepCodeCredentialSource = 'browser' | 'apiKey'

const PLAN_DESCRIPTION = 'Usage included with Mini, Plus, Pro, and Max plans'

const PLATFORM_DESCRIPTION = 'Pay for what you use.'

export interface StepCodeProfileHosts {
  credentialSource: StepCodeCredentialSource
  /**
   * 模型面 base（**路由前缀**，不带尾部斜杠，也不带版本段）。
   *
   * Step Plan 两条是 `/step_plan`（套餐额度只在这个面生效），平台两条是 `/v1`。
   * 请求路径由 `model-catalog.ts` 的归一化函数在这条 base 上拼出来。
   */
  api: string
  auth: string
  keyPage: string
  title: string
  description: string
}

export const PROFILE_HOSTS: Readonly<Record<StepCodeProfile, StepCodeProfileHosts>> = {
  step_plan: {
    credentialSource: 'browser',
    api: 'https://api.stepfun.com/step_plan',
    auth: 'https://platform.stepfun.com',
    keyPage: 'https://platform.stepfun.com/step-plan',
    title: 'Step Plan（国区订阅）',
    description: PLAN_DESCRIPTION,
  },
  step_plan_oversea: {
    credentialSource: 'browser',
    api: 'https://api.stepfun.ai/step_plan',
    auth: 'https://platform.stepfun.ai',
    keyPage: 'https://platform.stepfun.ai/step-plan',
    title: 'Step Plan（国际区订阅）',
    description: PLAN_DESCRIPTION,
  },
  platform_cn: {
    credentialSource: 'apiKey',
    api: 'https://api.stepfun.com/v1',
    auth: 'https://platform.stepfun.com',
    keyPage: 'https://platform.stepfun.com/interface-key',
    title: 'Step 开放平台（国区 · API Key）',
    description: PLATFORM_DESCRIPTION,
  },
  platform_oversea: {
    credentialSource: 'apiKey',
    api: 'https://api.stepfun.ai/v1',
    auth: 'https://platform.stepfun.ai',
    keyPage: 'https://platform.stepfun.ai/interface-key',
    title: 'Step 开放平台（国际区 · API Key）',
    description: PLATFORM_DESCRIPTION,
  },
}

export const CLI_LOGIN_PATH_PREFIX = '/api/stdhttp/v1/cli-login'

/**
 * 授权页 URL **由客户端自己拼**：`{authBase}/cli-login-remote?flow_id=<flow_id>`。
 */
export const CLI_LOGIN_AUTHORIZE_PATH = '/cli-login-remote'

export const CLI_INIT_PATH = CLI_LOGIN_PATH_PREFIX + '/init'

/** 轮询端点前缀：`GET {auth}{CLI_LOGIN_PATH_PREFIX}/poll/{flow_id}`。 */
export const CLI_POLL_PATH = CLI_LOGIN_PATH_PREFIX + '/poll'

export const POLL_TOKEN_ENTROPY_BYTES = 32

export const POLL_TOKEN_PATTERN = /^[0-9a-f]{64}$/

/**
 * 它会被插进轮询请求的路径里，所以必须收成一个不透明令牌：只允许字母数字、点、下划线、
 * 连字符，长度 1-128。不合法时是 **protocol** 类错误（不重试）——形状不对说明对面不是
 * 我们以为的那个服务端，重发多少次都是一样的错。
 */
export const FLOW_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/

export const CLI_INIT_RESPONSE_FIELDS = {
  flowId: 'flow_id',
  pollIntervalSec: 'poll_interval_sec',
  /** Unix **秒**（不是毫秒）。 */
  expiresAt: 'expires_at',
} as const

export const CLI_READY_FIELDS = {
  state: 'state',
  credential: 'credential',
  apiKey: 'api_key',
  uid: 'uid',
  reason: 'reason',
} as const

export const CLI_POLL_STATE = {
  pending: 'pending',
  ready: 'ready',
  failed: 'failed',
} as const

/**
 * `state=failed` 时**只有字面量 `denied`** 归为「用户在浏览器里拒绝了授权。
 */
export const CLI_FAILURE_DENIED = 'denied'

export const MAX_ERROR_DETAIL_LENGTH = 240

/**
 * 它会被写进本机的凭据存储，所以先在这里收窄再落盘；不合格的**整个丢弃**而不是截断——
 * 截断出来的 uid 有可能与另一个账号撞上，而撞上的后果是号池里两行指向同一个身份。
 */
export const UID_PATTERN = /^[\w.@:-]+$/
export const UID_MAX_LENGTH = 64

/**
 * 官方给的理由是：a stuck request must leave time for retries within the login deadline——
 * 卡住的单次请求必须给登录总时限里的重试留出余量。所以它是 15s 而不是「反正有总超时」。
 */
export const LOGIN_REQUEST_TIMEOUT_MS = 15_000

export const LOGIN_FLOW_TIMEOUT_MS = 10 * 60 * 1000

export const POLL_MIN_INTERVAL_MS = 1_000
export const POLL_MAX_INTERVAL_SEC = 60

/**
 * 本线路凭据的 refresh 哨兵。
 */
export const STATIC_REFRESH_TOKEN = 'step-static-credential'

/**
 * 为什么不是 `Infinity`：JSON 存不下 `Infinity`，而这份凭据要落盘。
 * 读回时**不得**把这个值当成「已过期的怪数据」——它是「永不过期」的写法。
 */
export const STATIC_EXPIRES_AT = Number.MAX_SAFE_INTEGER

/**
 * 四个 profile **全部**走 OpenAI Chat Completions。
 */
export const CHAT_COMPLETIONS_PATH = '/v1/chat/completions'

/**
 * 模型列表路径：`GET {归一化 base}/v1/models`。
 */
export const MODELS_PATH = '/v1/models'

/**
 * 逐模型详情的 base：**域名根的 `/v1`**，不是 `{base}/v1`。
 */
export const MODEL_DETAIL_BASE_PATH = '/v1'

/**
 * 目录里保留的 `model_type`。
 */
export const USABLE_MODEL_TYPES: readonly string[] = ['大语言模型', '路由模型']

/**
 * `cost` 四个键全 0 不是笔误：上游没填过这张表。所以本线路的用量卡片
 * **只展示 token，不展示金额**（见共享契约的 `STEP_CODE_PRICING_STATUS`）。
 */
export const MODEL_DEFAULTS = {
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 256_000,
} as const

export const DEFAULT_CONTEXT_WINDOW = MODEL_DEFAULTS.contextWindow

/**
 * 目录没声明输出上限时的兜底：**等于上下文窗口**。
 */
export function defaultMaxTokens(contextWindow: number = DEFAULT_CONTEXT_WINDOW): number {
  return contextWindow
}

/**
 * 开发者中心 Dashboard 的两个额度接口。
 */
export const QUOTA_PATHS = {
  /** 额度窗口 / Credit 池。 */
  rateLimit: '/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit',
  planStatus: '/api/step.openapi.devcenter.Dashboard/GetStepPlanStatus',
} as const

export const RESET_CARD_PATHS = {
  list: '/api/step.openapi.devcenter.Dashboard/ListStepPlanResetCards',
} as const

/**
 * 额度活动接口。
 *
 * 来源：StepCode Desktop 1.0.2 安装包内 `@step-harness/web/dist/server.js`
 * （SHA256 `e630e85c…36c8`）的 `fetchStepCreditCampaigns` /
 * `claimStepCreditCampaign` / `fetchStepCreditGrants`。
 */
export const CAMPAIGN_PATHS = {
  list: '/api/step.openapi.devcenter.Dashboard/GetCreditCampaigns',
  claim: '/api/step.openapi.devcenter.Dashboard/ClaimCreditCampaign',
  grants: '/api/step.openapi.devcenter.Dashboard/ListMyCreditGrants',
} as const

export const CAMPAIGN_ENVELOPE_STATUS = { ok: 1, rateLimit: 5 } as const

export const CAMPAIGN_ACTIVITY = {
  credit: 1,
  state: { claimable: 1, soldOutWait: 2, claimed: 3, notVerified: 4 },
  pageType: { claim: 1, claimed: 2 },
  waitReason: { notOpen: 2 },
  grantStatus: { granted: 2 },
} as const

export const CAMPAIGN_PAGE_TEMPLATE_ID_PATTERN = /^cpt_[\w-]{1,120}$/

/**
 * 官方桌面身份头。
 */
export const CAMPAIGN_CLIENT = {
  name: 'stepcode-desktop',
  version: '1.0.2',
  headers: {
    name: 'x-step-client',
    version: 'x-step-client-version',
    deviceId: 'x-step-device-id',
  },
} as const

/** 自动调度间隔：5 分钟足以覆盖整点批次，同时避免把查询变成请求循环。 */
export const CAMPAIGN_TICK_MS = 5 * 60 * 1000
export const CAMPAIGN_TIMEOUT_MS = 12_000
/** 单个活动每天最多自动提交 3 次；响应未知不计入，因为它本来就禁止重发。 */
export const CAMPAIGN_MAX_DAILY_ATTEMPTS = 3
/** 活动响应大小上限，防止异常上游把 host 内存当成下载缓冲区。 */
export const CAMPAIGN_MAX_RESPONSE_BYTES = 1024 * 1024

/**
 * 账号密码换 Oasis-Token 的三步。
 */
export const QUOTA_AUTH_PATHS = {
  registerDevice: '/passport/proto.api.passport.v1.PassportService/RegisterDevice',
  signInByPassword: '/passport/proto.api.passport.v1.PassportService/SignInByPassword',
} as const

export const QUOTA_COOKIE_NAMES = {
  token: 'Oasis-Token',
  webid: 'Oasis-Webid',
} as const

export const QUOTA_HEADERS = {
  appid: 'oasis-appid',
  platform: 'oasis-platform',
  webid: 'oasis-webid',
} as const

/**
 * `oasis-appid` 的取值：Oasis 网关注册的应用 id，**不是** `'web'`。
 */
export const OASIS_APP_ID = '10300' as const

/** 少了它 `RegisterDevice` 只返回 500，所以它是额度凭据流程的必需头，不是可选装饰。 */
export const OASIS_PLATFORM = 'web' as const

/**
 * 额度面的两代载荷字段名。
 * - **老式**：`five_hour_usage_left_rate` / `weekly_usage_left_rate` + 对应的 reset 时间。
 */
export const QUOTA_LEGACY_FIELDS = {
  fiveHour: 'five_hour_usage_left_rate',
  weekly: 'weekly_usage_left_rate',
} as const

export const QUOTA_CREDIT_FIELDS = {
  planFamily: 'plan_family',
  creditPlanFamily: 2,
  root: 'plan_credit_rate_limit',
  subscription: 'subscription_credit_left_rate',
  topup: 'topup_credit_left_rate',
  buckets: 'credit_buckets',
} as const

/**
 * 每个额度窗口的名义长度（分钟），键就是线路自己的窗口标识。
 */
export const QUOTA_WINDOW_MINUTES: Readonly<Record<'five-hour' | 'weekly' | 'credit', number>> = {
  'five-hour': 300,
  weekly: 10_080,
  credit: 43_200,
}

export const STEPCODE_CONFIG_DIR = '.stepcode'

export const STEPCODE_AUTH_FILE = 'auth.json'

/**
 * 官方那条注释解释了顺序为什么这样：canonical root 那个文件排在最前，
 * 因为它是「需要就地归一化的旧 StepCode 凭据形状」，剩下的路径覆盖上一个版本
 * 写下的 Pi 形状文件。
 */
export const STEPCODE_ADOPT_PATHS: readonly string[] = [
  `${STEPCODE_CONFIG_DIR}/${STEPCODE_AUTH_FILE}`,
  `${STEPCODE_CONFIG_DIR}/agent/${STEPCODE_AUTH_FILE}`,
  `${STEPCODE_CONFIG_DIR}/legacy-auth.json`,
]

/**
 * adopt 必须认出的两种旧形状。
 *
 * - `legacy-product-shape`：`{ apiKey, profile, uid }`——StepCode 自己写的老文件。
 * - `pi-shaped`：`{ step: { type: 'oauth', access, refresh, expires, profile, uid } }`——
 *   通用 coding-agent 的 auth.json 按 provider id 分条的形状。
 */
export const STEPCODE_ADOPT_SHAPES = ['legacy-product-shape', 'pi-shaped'] as const

export const STEPCODE_AUTH_FILE_MODE = 0o600

/**
 * 单次上游 **非流式** 业务 / 模型请求的超时。
 */
export const CHAT_TIMEOUT_MS = 300_000

/** 模型目录 / 额度发现阶段的超时。 */
export const DISCOVERY_TIMEOUT_MS = 20_000

/** 额度快照的进程内缓存 TTL。 */
export const QUOTA_CACHE_TTL_MS = 2 * 60 * 1000

/** 模型目录的进程内缓存 TTL。 */
export const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000

export const CACHE_MIN_PREFIX_TOKENS = 256

/**
 * 本插件在 `User-Agent` 里报的身份。
 */
export const USER_AGENT =
  'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

/**
 * 两套词汇表的统一排名。
 *
 * DSH 的档位词汇比上游宽（本线路 6 档），而上游的 `reasoning_effort_support_list`
 * 是**逐模型**声明的：未列出的档位映射为「不支持」（含关闭值 `off`）。
 * 所以每个档位都要先落到**模型真实梯子**上再发出去，发一个模型不认的档位是必然失败的一次请求。
 */
const EFFORT_RANKS: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

/** 未识别档位的排名：中档，绝不取两端。 */
const UNKNOWN_EFFORT_RANK = 4

/**
 * 把一个档位收敛到某个模型真实梯子上的最近一档。
 *
 * 平手向上取，与其余各线路的收敛一致（宁可多想一点，也不要少想）。
 * 梯子为空（该模型不接受 `reasoning_effort`）时返回 null，调用方据此**不发**档位字段，
 * 而不是发一个模型不认的值。
 */
export function convergeStepCodeEffort(
  effort: string,
  ladder: readonly string[],
): StepCodeReasoningEffort | null {
  if (ladder.length === 0) return null
  const rank = (value: string): number =>
    EFFORT_RANKS[value.trim().toLowerCase()] ?? UNKNOWN_EFFORT_RANK
  const target = rank(effort)
  let best = ladder[0]!
  for (const candidate of ladder) {
    const distance = Math.abs(rank(candidate) - target)
    const bestDistance = Math.abs(rank(best) - target)
    if (distance < bestDistance || (distance === bestDistance && rank(candidate) > rank(best))) {
      best = candidate
    }
  }
  // 梯子是模型自己声明的，所以命中的一定是能命名的档位；断言只记录调用方数据已经保证的事。
  return best as StepCodeReasoningEffort
}

export const ENV_OVERRIDES = {
  apiBaseUrl: [
    'STEP_PROVIDER_API_URL',
    'STEP_API_URL',
    'STEP_BASE_URL',
    'STEPFUN_MESSAGES_ENDPOINT',
  ],
  authBaseUrl: ['STEP_PROVIDER_AUTH_URL', 'STEP_AUTH_URL'],
  apiKey: 'STEP_API_KEY',
  loginTimeoutMs: 'STEP_OAUTH_TIMEOUT_MS',
} as const

function readFirstEnv(env: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = (env[name] ?? '').trim()
    if (value !== '') return value.replace(/\/+$/, '')
  }
  return undefined
}

function textOverride(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = (env[name] ?? '').trim()
  return value === '' ? undefined : value
}

function positiveIntegerOverride(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const value = textOverride(env, name)
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * 一条 profile 的模型面 base（**已归一化**，不带尾部斜杠、不带版本段）。
 */
export function apiBaseForProfile(
  profile: StepCodeProfile,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = readFirstEnv(env, ENV_OVERRIDES.apiBaseUrl)
  return override ?? PROFILE_HOSTS[profile].api
}

export function authBaseForProfile(
  profile: StepCodeProfile,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = readFirstEnv(env, ENV_OVERRIDES.authBaseUrl)
  return override ?? PROFILE_HOSTS[profile].auth
}

export function keyPageForProfile(
  profile: StepCodeProfile,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return PROFILE_HOSTS[profile].keyPage
}

export function apiKeyOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return textOverride(env, ENV_OVERRIDES.apiKey)
}

/** 登录总超时（`STEP_OAUTH_TIMEOUT_MS`）；未设置或非法时用出厂值。 */
export function loginTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntegerOverride(env, ENV_OVERRIDES.loginTimeoutMs) ?? LOGIN_FLOW_TIMEOUT_MS
}

/**
 * 认不出区域时的默认 profile。
 *
 * 刻意取 `step_plan`（国区）而不是国际区：国内用户占绝大多数，而回落猜错的代价
 * 落在调用方身上——用错的端点会拿到明确的鉴权失败，而不是静默串区。
 */
export const DEFAULT_PROFILE: StepCodeProfile = 'step_plan'

/**
 * 一个 host 属于哪个区域。
 */
export function regionForHost(host: string | undefined): StepCodeRegion {
  const value = (host ?? '').trim().toLowerCase()
  if (value === '') return stepCodeRegionOf(DEFAULT_PROFILE)
  if (value.includes('.ai')) return 'intl'
  if (value.includes('.com')) return 'cn'
  return stepCodeRegionOf(DEFAULT_PROFILE)
}

export function normalizeProfile(value: unknown): StepCodeProfile | undefined {
  if (value === 'step_plan' || value === 'step_plan_oversea') return value
  if (value === 'platform_cn' || value === 'platform_oversea') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase().replace(/[-\s]+/g, '_')
    if (normalized === 'step_plan' || normalized === 'plan') return 'step_plan'
    if (normalized === 'step_plan_oversea' || normalized === 'plan_oversea') return 'step_plan_oversea'
    if (normalized === 'platform_cn') return 'platform_cn'
    if (normalized === 'platform_oversea' || normalized === 'platform_oversea') return 'platform_oversea'
  }
  return undefined
}
