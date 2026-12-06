
/** 本线路 host 侧静态事实；端点、字段与档位只取自已验证的上游事实。 */

import type { GlmQuotaWindowKey, GlmReasoningEffort, GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import {
  GLM_CODING_PLAN_PROVIDER_ID,
  GLM_CODING_PLAN_PROVIDER_NAME,
  GLM_REASONING_EFFORTS,
} from '../../../shared/glm-coding-plan-contracts.ts'

export const PROVIDER_ID = GLM_CODING_PLAN_PROVIDER_ID
export const PROVIDER_NAME = GLM_CODING_PLAN_PROVIDER_NAME

export const GLM_CODING_EFFORTS = GLM_REASONING_EFFORTS

export interface GlmRegionHosts {
  /**
   * 控制台 / 业务面。兑换链（`/api/auth/z/login`、`/api/biz/*`）与配额接口都打这里。
   */
  business: string
  api: string
  authorize: string
  /**
   * 授权入口带什么参数。
   */
  authorizeParamName: 'appId' | 'client_id'
  authorizeParamValue: string
}

/**
 * `intl` 的 business 与 api 同为 `https://api.z.ai` 不是笔误：国际区把控制台业务面
 * 和模型面放在同一个源站上；国区则分属 bigmodel.cn 与 open.bigmodel.cn。
 */
export const REGION_HOSTS: Record<GlmRegion, GlmRegionHosts> = {
  cn: {
    business: 'https://bigmodel.cn',
    api: 'https://open.bigmodel.cn',
    authorize: 'https://bigmodel.cn/login',
    authorizeParamName: 'appId',
    authorizeParamValue: 'zcode',
  },
  intl: {
    business: 'https://api.z.ai',
    api: 'https://api.z.ai',
    authorize: 'https://chat.z.ai/api/oauth/authorize',
    authorizeParamName: 'client_id',
    authorizeParamValue: 'client_P8X5CMWmlaRO9gyO-KSqtg',
  },
}

/**
 * ZCode 控制面与授权中转页的共同源站。
 */
export const ZCODE_WEB_BASE = 'https://zcode.z.ai'

export const ZCODE_API_BASE = 'https://zcode.z.ai/api/v1'

export const CLI_INIT_PATH = '/oauth/cli/init'

/** 轮询端点前缀：`GET {ZCODE_API_BASE}/oauth/cli/poll/{flow_id}`。 */
export const CLI_POLL_PATH = '/oauth/cli/poll'

/**
 * 开流体里的 `provider` 取值：国际区 `zai`、国区 `bigmodel`。
 */
export const CLI_PROVIDER_BY_REGION: Record<GlmRegion, 'zai' | 'bigmodel'> = {
  cn: 'bigmodel',
  intl: 'zai',
}

export const DESKTOP_CALLBACK_REDIRECT_URI = 'zcode://oauth/callback'

export const DESKTOP_LOGIN_RELAY_PATH = '/app/oauth/login'

export const DESKTOP_LOGIN_RELAY_PARAMS = {
  redirect: 'redirect',
  appVersion: 'app_version',
} as const

/**
 * 两个 provider adapter 的授权参数里**没有 PKCE**。
 */
export const PKCE_SUPPORTED = false

export const POLL_TOKEN_ENTROPY_BYTES = 32

export const CLI_INIT_RESPONSE_FIELDS = {
  flowId: 'flow_id',
  authorizeUrl: 'authorize_url',
  expiresAt: 'expires_at',
  pollIntervalSec: 'poll_interval_sec',
} as const

export const CLI_READY_FIELDS = {
  status: 'status',
  token: 'token',
  user: 'user',
  bigmodel: 'bigmodel',
  zai: 'zai',
  accessToken: 'access_token',
  refreshToken: 'refresh_token',
} as const

export const CLI_READY_STATUS = 'ready'

/**
 * 请求打 `{api}{CHAT_PATH_ANTHROPIC}/v1/messages`。
 */
export const CHAT_PATH_ANTHROPIC = '/api/anthropic'

/**
 * 请求打 `{api}{CHAT_PATH_OPENAI}/chat/completions`。
 */
export const CHAT_PATH_OPENAI = '/api/coding/paas/v4'

/**
 * 三个独立项目（TriDefender/zcode-api、Sakuralaaa/z-code-2api、CLIProxyAPI 插件生态）
 */
export const EXCHANGE_PATHS = {
  login: '/api/auth/z/login',
  customerInfo: '/api/biz/customer/getCustomerInfo',
  apiKeys: '/api/biz/v1/organization/{orgId}/projects/{projectId}/api_keys',
  apiKeyCopy: '/api/biz/v1/organization/{orgId}/projects/{projectId}/api_keys/copy/{apiKeyId}',
} as const

/**
 * 本线路在账号上创建的 Key 名。
 */
export const GLM_KEY_NAME = 'dsh-glm-coding-plan'

export const QUOTA_PATH = '/api/monitor/usage/quota/limit'

export const SUBSCRIPTION_PATH = '/api/biz/subscription/list'

export const QUOTA_UNIT_WINDOW: Readonly<Record<number, 'five-hour' | 'weekly' | 'monthly'>> = {
  3: 'five-hour',
  5: 'monthly',
  6: 'weekly',
}

/**
 * - `TOKENS_LIMIT` token 套餐窗口
 * - `CREDIT_LIMIT` 额度套餐窗口，比例 = `currentValue` / `usage`
 * - `TIME_LIMIT` MCP 请求上限，**不是套餐窗口**，不得画成配额条
 */
export const QUOTA_ROW_TYPE = {
  tokens: 'TOKENS_LIMIT',
  credit: 'CREDIT_LIMIT',
  time: 'TIME_LIMIT',
} as const

export const QUOTA_PLAN_LEVELS = ['lite', 'pro', 'max'] as const

/**
 * 每个窗口的名义长度（分钟），键就是线路自己的窗口标识。
 */
export const QUOTA_WINDOW_MINUTES: Readonly<Record<GlmQuotaWindowKey, number>> = {
  'five-hour': 300,
  weekly: 10_080,
  monthly: 43_200,
}

/**
 * OAuth 总超时上界：`min(now + 5min, expires_at * 1000)`。
 */
export const OAUTH_FLOW_TIMEOUT_MS = 5 * 60 * 1000

/**
 * 1 秒这个下限来自上游自己只校验「不小于 1 秒」，它同时也是防打爆上游的底线。
 */
export const POLL_MIN_INTERVAL_MS = 1_000

/** 单次 OAuth HTTP 请求的超时（沿用 `9ad8a53` 的 `ZAI_OAUTH_REQUEST_TIMEOUT_MS`）。 */
export const OAUTH_REQUEST_TIMEOUT_MS = 30_000

/**
 * 单次上游 **非流式** 业务/模型请求的超时（沿用 `9ad8a53` 的 `CHAT_TIMEOUT_MS`）。
 */
export const CHAT_TIMEOUT_MS = 300_000

/** 模型目录 / 配额发现阶段的超时（沿用 `9ad8a53` 的 `DISCOVERY_TIMEOUT_MS`）。 */
export const DISCOVERY_TIMEOUT_MS = 20_000

export const BIZ_TOKEN_REFRESH_MARGIN_SECONDS = 120

/**
 * 重取业务 JWT 时的随机抖动上限：0~60 秒（同上）。
 *
 * 没有抖动时，同一时刻登录的多个账号会在同一秒一起重取，把上游打成尖峰。
 */
export const BIZ_TOKEN_REFRESH_JITTER_SECONDS = 60

/** 配额缓存 TTL（沿用 `9ad8a53` 的 `QUOTA_CACHE_TTL_MS`）。 */
export const QUOTA_CACHE_TTL_MS = 2 * 60 * 1000

/** 模型目录缓存 TTL（沿用 `9ad8a53` 的 `CATALOG_CACHE_TTL_MS`）。 */
export const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000

/**
 * Idle ceiling for one streaming response before it is declared stalled.
 *
 * Strictly inside the transport's own 300 s stream timeout; see
 * `host/common/idle-watchdog.ts` for the measured basis.
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000
export const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

/**
 * 调用方不指定输出上限时本线路请求的 token 数（沿用 `9ad8a53`）。
 */
export const DEFAULT_MAX_TOKENS = 32_768

/**
 * 目录没声明上下文窗口时的兜底值（沿用 `9ad8a53`）。
 *
 * **未验证**：同上，缺 GLM-5.x 各模型的官方上下文窗口表。
 * 它只用于「目录尚未落地 / 未知模型」，不能当作任何模型的真实窗口。
 */
export const DEFAULT_CONTEXT_WINDOW = 128_000

/**
 * 本插件在 `User-Agent` 里报的身份。
 */
export const USER_AGENT =
  'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

export const ERROR_CODE = {
  /** 401 — 凭据没出现在头部里。不可重试。 */
  AUTH_MISSING: 1001,
  /** 401 — 令牌过期或不对，重新登录才修得好。不可重试。 */
  AUTH_INVALID: 1000,
  /**
   * 401 — 令牌过期。
   *
   * 不可重试，但处置分两层：业务 JWT 可以提前 120 秒自己重取，
   * access_token 过期只能重新登录（上游没有 refresh 交换接口）。
   */
  AUTH_EXPIRED: 1003,
  /** 401 — 需要二次验证。不可重试（处置是换一把已过二验的 Key）。 */
  TWO_FACTOR_REQUIRED: 1005,
  /** 429 — 没有余额也没有可用的资源包。不可重试。 */
  NO_BALANCE: 1113,
  /** 500 — API 调用错误。**可重试**（500 类按服务端故障兜底，与 1230 同族）。 */
  API_CALL_FAILED: 1200,
  /** 400 — API 参数非法。不可重试。 */
  INVALID_API_PARAM: 1210,
  /** 400 — 未知模型 id。不可重试（本地目录不该发出这种 id，出现即目录错了）。 */
  UNKNOWN_MODEL: 1211,
  /** 400 — 该模型不提供这个调用方式。不可重试——正是逐模型声明协议的用处。 */
  WRONG_METHOD: 1212,
  /** 400 — 缺必填参数。不可重试。 */
  MISSING_PARAM: 1213,
  /** 400 — 参数取值被拒，例如不支持的思考档位。不可重试。 */
  INVALID_PARAM: 1214,
  /** 400 — 两个参数不能同时出现。不可重试。 */
  CONFLICTING_PARAMS: 1215,
  /** 403 — 账号的套餐不包含这个 API。不可重试。 */
  NO_PERMISSION: 1220,
  /** 400 — 该 API 已下线。不可重试。 */
  API_OFFLINE: 1221,
  /** 400 — 该 API 不存在。不可重试。 */
  API_NOT_FOUND: 1222,
  API_CALL_ERROR: 1230,
  NETWORK_ERROR: 1234,
  /** 400 — 提示词超出模型窗口。不可重试，本地应先压缩。 */
  PROMPT_TOO_LONG: 1261,
  /** 400 — 上游自己的内容过滤拒绝了这个输入。不可重试。 */
  CONTENT_FILTERED: 1301,
  /** 429 — 请求频率限制。**可重试**：退避后重试，号池可换一个账号。 */
  RATE_LIMITED: 1302,
  /**
   * 限流类，**瞬时可重试**。
   *
   * 只出现在官方开源客户端的业务码表（`failure-provider-business-codes.ts`）里，
   * 官方公开错误码表**未列**这一条，所以 HTTP 状态未公开——本表照实写「未公开」，
   * 不猜一个（分类靠业务码，状态行只在本面没给业务码时兜底）。
   */
  RATE_LIMIT_TRANSIENT: 1303,
  /**
   * 限流类，**终局不重试**。
   */
  RATE_LIMIT_BLOCKED: 1304,
  /** 429 — 瞬时服务过载。**可重试**。 */
  OVERLOADED: 1305,
  /** 429 — 某个具名用量窗口已用尽，正文带重置时刻。不可重试。 */
  USAGE_LIMIT: 1308,
  /** 429 — Coding Plan 套餐已失效。不可重试。 */
  PLAN_EXPIRED: 1309,
  /** 429 — 周度/月度额度用尽，正文带重置时刻。不可重试。 */
  PLAN_LIMIT: 1310,
  /** 429 — 当前套餐不包含这个模型。不可重试。 */
  MODEL_NOT_IN_PLAN: 1311,
    /**
   * 429 — 业务过载。**可重试**。
   *
   * 只出现在官方开源客户端的业务码表里（它把这条判成 `ProviderOverloaded` +
   * `retryable=true`），官方公开错误码表未列，HTTP 状态未公开。
   */
  OVERLOADED_BUSINESS: 1312,
  /**
   * 429 — 公平使用策略限制了请求频率。**终局不重试**。
   */
  FAIR_USE_LIMITED: 1313,
  /** 429 — 企业套餐已过期（需联系企业管理员）。终局不重试。 */
  ENTERPRISE_PLAN_EXPIRED: 1314,
  /** 429 — 这把 Key 只限企业套餐场景。终局不重试。 */
  KEY_RESTRICTED_TO_ENTERPRISE: 1315,
  /** 429 — 近 5 小时用量上限（余额不足无法额外用量），正文带重置时刻。终局不重试。 */
  USAGE_LIMIT_5H: 1316,
  /** 429 — 近 7 天用量上限（余额不足无法额外用量），正文带重置时刻。终局不重试。 */
  USAGE_LIMIT_7D: 1317,
  /** 429 — 近 5 小时用量上限且月度消费上限不允许额外用量。终局不重试。 */
  USAGE_LIMIT_5H_SPEND_LIMIT: 1318,
  /** 429 — 近 7 天用量上限且月度消费上限不允许额外用量。终局不重试。 */
  USAGE_LIMIT_7D_SPEND_LIMIT: 1319,
  /** 429 — 近 5 小时额外用量不可用（月度消费上限）。终局不重试。 */
  EXTRA_USAGE_UNAVAILABLE_5H: 1320,
  EXTRA_USAGE_UNAVAILABLE_7D: 1321,
} as const

/**
 * 两套词汇表的统一排名。
 *
 * DSH 的档位词汇比上游宽：`minimal` / `medium` / `xhigh` 在别的线路上都存在。
 * 上游收到不认识的档位会直接报错，所以每个档位都要先落到**模型真实梯子**上再发出去。
 */
const EFFORT_RANKS: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

/** 未识别档位的排名：中档，绝不取两端。 */
const UNKNOWN_EFFORT_RANK = EFFORT_RANKS.high!

/**
 * 把一个档位收敛到某个模型真实梯子上的最近一档。
 *
 * 平手向上取，与其余各线路的收敛一致（宁可多想一点，也不要少想）。
 * 梯子为空（该模型不接受 `reasoning_effort`）时返回 null，
 * 调用方据此**不发**档位字段，而不是发一个模型不认的值。
 */
export function convergeGlmEffort(
  effort: string,
  ladder: readonly string[],
): GlmReasoningEffort | null {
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
  return best as GlmReasoningEffort
}

export function isGlmReasoningEffort(value: unknown): value is GlmReasoningEffort {
  return value === 'low' || value === 'high' || value === 'max'
}

/**
 * 读取一律发生在**调用时**（不是模块加载时），这样改环境变量立即生效、也便于测试注入。
 */
function hostOverride(env: NodeJS.ProcessEnv, name: string): string {
  const value = (env[name] ?? '').trim()
  return value === '' ? '' : value.replace(/\/+$/, '')
}

function textOverride(env: NodeJS.ProcessEnv, name: string): string {
  const value = (env[name] ?? '').trim()
  return value === '' ? '' : value
}

export function businessHost(region: GlmRegion, env: NodeJS.ProcessEnv = process.env): string {
  const override = hostOverride(env, region === 'cn' ? 'DSH_GLM_CN_BUSINESS_HOST' : 'DSH_GLM_INTL_BUSINESS_HOST')
  return override !== '' ? override : REGION_HOSTS[region].business
}

/**
 * 一个区域的模型面 base（不带尾部斜杠）。
 *
 * 覆盖值原样接受，所以指向反代根的部署可以直接写反代地址。
 */
export function apiBaseForRegion(region: GlmRegion, env: NodeJS.ProcessEnv = process.env): string {
  const override = hostOverride(env, region === 'cn' ? 'DSH_GLM_CN_API_HOST' : 'DSH_GLM_INTL_API_HOST')
  return override !== '' ? override : REGION_HOSTS[region].api
}

export function authorizeUrl(region: GlmRegion, env: NodeJS.ProcessEnv = process.env): string {
  const override = hostOverride(
    env,
    region === 'cn' ? 'DSH_GLM_CN_AUTHORIZE_URL' : 'DSH_GLM_INTL_AUTHORIZE_URL',
  )
  const base = override !== '' ? override : REGION_HOSTS[region].authorize
  const paramName = textOverride(
    env,
    region === 'cn' ? 'DSH_GLM_CN_APP_ID' : 'DSH_GLM_CLIENT_ID',
  ) || REGION_HOSTS[region].authorizeParamValue
  const separator = base.includes('?') ? '&' : '?'
  return `${base}${separator}${encodeURIComponent(REGION_HOSTS[region].authorizeParamName)}=${encodeURIComponent(paramName)}`
}

export function oauthApiBase(env: NodeJS.ProcessEnv = process.env): string {
  return hostOverride(env, 'DSH_GLM_OAUTH_API_BASE') || ZCODE_API_BASE
}

export function oauthWebBase(env: NodeJS.ProcessEnv = process.env): string {
  return hostOverride(env, 'DSH_GLM_OAUTH_WEB_BASE') || ZCODE_WEB_BASE
}

export function cliInitUrl(env: NodeJS.ProcessEnv = process.env): string {
  return oauthApiBase(env) + CLI_INIT_PATH
}

/** 轮询端点完整 URL。 */
export function cliPollUrl(flowId: string, env: NodeJS.ProcessEnv = process.env): string {
  return oauthApiBase(env) + CLI_POLL_PATH + '/' + encodeURIComponent(flowId)
}

/**
 * 桌面回调中转 URL：`{web}/app/oauth/login?redirect=zcode:
 *
 * `app_version` 传本插件自己的版本号。
 */
export function desktopLoginRelayUrl(appVersion: string, env: NodeJS.ProcessEnv = process.env): string {
  const query = new URLSearchParams({
    [DESKTOP_LOGIN_RELAY_PARAMS.redirect]: DESKTOP_CALLBACK_REDIRECT_URI,
    [DESKTOP_LOGIN_RELAY_PARAMS.appVersion]: appVersion,
  })
  return oauthWebBase(env) + DESKTOP_LOGIN_RELAY_PATH + '?' + query.toString()
}

export function keyName(env: NodeJS.ProcessEnv = process.env): string {
  return textOverride(env, 'DSH_GLM_KEY_NAME') || GLM_KEY_NAME
}

export const DEFAULT_REGION: GlmRegion = 'intl'

/**
 * 一个 host 属于哪个部署。
 */
export function regionForHost(host: string | undefined, env: NodeJS.ProcessEnv = process.env): GlmRegion {
  const value = (host ?? '').trim().toLowerCase()
  if (value === '') return DEFAULT_REGION
  const overrides: ReadonlyArray<readonly [string, GlmRegion]> = [
    [hostOverride(env, 'DSH_GLM_CN_BUSINESS_HOST'), 'cn'],
    [hostOverride(env, 'DSH_GLM_CN_API_HOST'), 'cn'],
    [hostOverride(env, 'DSH_GLM_CN_AUTHORIZE_URL'), 'cn'],
    [hostOverride(env, 'DSH_GLM_INTL_BUSINESS_HOST'), 'intl'],
    [hostOverride(env, 'DSH_GLM_INTL_API_HOST'), 'intl'],
    [hostOverride(env, 'DSH_GLM_INTL_AUTHORIZE_URL'), 'intl'],
  ]
  for (const [candidate, region] of overrides) {
    if (candidate === '') continue
    const lower = candidate.toLowerCase()
    if (value === lower || value.startsWith(lower + '/')) return region
  }
  if (value.includes('bigmodel.cn')) return 'cn'
  if (value.includes('z.ai')) return 'intl'
  return DEFAULT_REGION
}

export function normalizeRegion(value: unknown): GlmRegion | undefined {
  if (value === 'cn' || value === 'intl') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'cn' || normalized === 'china' || normalized === 'bigmodel') return 'cn'
    if (normalized === 'intl' || normalized === 'global' || normalized === 'international') return 'intl'
  }
  return undefined
}
