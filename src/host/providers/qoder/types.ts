
/** 本线路 host 侧静态事实；端点、字段与档位只取自已验证的上游事实。 */

import type { QoderReasoningEffort, QoderRegion } from '../../../shared/qoder-contracts.ts'
import { QODER_PROVIDER_ID, QODER_PROVIDER_NAME, QODER_REASONING_EFFORTS } from '../../../shared/qoder-contracts.ts'

export const PROVIDER_ID = QODER_PROVIDER_ID
export const PROVIDER_NAME = QODER_PROVIDER_NAME

export const QODER_EFFORTS = QODER_REASONING_EFFORTS

export interface QoderRegionHosts {
  inference: string
  openapi: string
  center: string
  manage: string
  patPage: string
  deviceAuthorizePage: string | null
  title: string
}

/**
 * 区域表。
 */
export const REGION_HOSTS: Readonly<Record<QoderRegion, QoderRegionHosts>> = {
  global: {
    inference: 'https://api3.qoder.sh',
    openapi: 'https://openapi.qoder.sh',
    center: 'https://center.qoder.sh',
    manage: 'https://qoder.com',
    patPage: 'https://qoder.com/account/integrations',
    deviceAuthorizePage: 'https://qoder.com/device/selectAccounts',
    title: 'Qoder 全球区（qoder.com）',
  },
  cn: {
    inference: 'https://gateway.qoder.com.cn',
    openapi: 'https://openapi.qoder.com.cn',
    center: 'https://gateway.qoder.com.cn',
    manage: 'https://qoder.com.cn',
    patPage: 'https://qoder.com.cn/account/integrations',
    deviceAuthorizePage: null,
    title: 'Qoder 中国站（qoder.com.cn）',
  },
}

export function regionSupportsDeviceLogin(region: QoderRegion): boolean {
  return REGION_HOSTS[region].deviceAuthorizePage !== null
}

/**
 * 对话请求路径：`POST {inference}/algo{CHAT_PATH}?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1`。
 */
export const CHAT_PATH = '/api/v2/service/pro/sse/agent_chat_generation'

export const CHAT_QUERY = 'FetchKeys=llm_model_result&AgentId=agent_common&Encode=1'

export const COSY_SIGNED_PATH = '/api/v2/service/pro/sse/agent_chat_generation'

export const MODEL_LIST_PATH = '/algo/api/v2/model/list'

export const MODEL_LIST_QUERY = 'Encode=1'

export const JOB_TOKEN_EXCHANGE_PATH = '/api/v1/jobToken/exchange'

export const USERINFO_PATH = '/api/v1/userinfo'

/**
 * 额度路径（Bearer job token）。
 */
export const QUOTA_USAGE_PATH = '/api/v2/quota/usage'

export const REFRESH_TOKEN_PATH = '/algo/api/v3/user/refresh_token'

/**
 * 推理面 COSY 身份的随包回落版本。
 */
export const QODER_BUNDLED_COSY_VERSION = '1.1.72'

export const QODER_OPENAPI_COSY_VERSION = '1.0.1'

/**
 * `Cosy-ClientType` / `Cosy-MachineType` 的取值。
 */
export const COSY_CLIENT_TYPE = '10'
/** 旧协议族：目录更少，但确认可用。运行时的取舍见 `client-type.ts`（本进程记住一次判定）。 */
export const COSY_CLIENT_TYPE_LEGACY = '5'

export const COSY_SCENE = {
  businessProduct: 'cli',
  businessType: 'agent',
  clientType: COSY_CLIENT_TYPE,
  scene: 'assistant',
} as const

export const COSY_LOGIN_VERSION = 'v2'

export const COSY_PAYLOAD_KEYS = ['version', 'requestId', 'info', 'cosyVersion', 'ideVersion'] as const

export const QODER_BODY_ALPHABET = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!'

export const QODER_STD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export const QODER_BODY_PADDING_CHAR = '$'

export const COSY_SIGNATURE_SEGMENTS = 5

export const QODER_DEVICE_CLIENT_ID = 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb'

/** 设备轮询路径：`GET {openapi}/api/v1/deviceToken/poll?nonce=…&verifier=…&challenge_method=S256`。 */
export const DEVICE_TOKEN_POLL_PATH = '/api/v1/deviceToken/poll'

export const DEVICE_VERIFIER_BYTES = 32

export const DEVICE_POLL_INTERVAL_MS = 2_000

/** 单次登录 HTTP 请求的超时（与 step-code 同值：卡住的请求必须给重试留余量）。 */
export const LOGIN_REQUEST_TIMEOUT_MS = 15_000

export const LOGIN_FLOW_TIMEOUT_MS = 10 * 60 * 1000

export const QODER_REFRESH_AHEAD_MS = 3_600_000

export const QODER_DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000

export const QODER_EXPIRY_SAFETY_MS = 5 * 60 * 1000

export const QODER_CONFIG_DIR = '.qoder'

/** qodercli 凭据文件名（`~/.qoder/.auth/user`；多 profile 是 `user.{name}`，本线路只读 canonical）。 */
export const QODER_AUTH_FILE = 'user'

export const QODER_MACHINE_ID_FILE = 'machine_id'

/**
 * - 明文：UserInfo 的 UTF-8 JSON。
 * - key：`machine_id` 前 16 个字符，作为 **raw 16-byte UTF-8 key**（不是 hex/base64 解码值）。
 * - cipher：AES-128-CBC，IV 与 key 完全相同的 16 bytes，PKCS#7 严格校验。
 */
export const QODER_ADOPT_KEY_LENGTH = 16

/**
 * 输出预算兜底：官方客户端在服务端没有下发模型覆盖时使用 32000。
 *
 * 逐模型预算由 QCS 的 `model_max_output_tokens` 特性开关给出；目录若明确声明
 * 输出上限则优先采用。这里只保留无配置、离线或配置服务不可用时的保守值。
 */
export const QODER_DEFAULT_MAX_OUTPUT_TOKENS = 32_000

/**
 * 上下文窗口兜底（目录缺 `context_config` 时）。
 */
export const QODER_DEFAULT_CONTEXT_WINDOW: Readonly<Record<QoderRegion, number>> = {
  global: 1_000_000,
  cn: 200_000,
}

/**
 * 单次上游 **非流式** 业务 / 模型请求的超时。
 */
export const CHAT_TIMEOUT_MS = 300_000

/** 模型目录 / 额度 / userinfo 等发现阶段请求的超时。 */
export const DISCOVERY_TIMEOUT_MS = 20_000

/** 额度快照的进程内缓存 TTL。 */
export const QUOTA_CACHE_TTL_MS = 2 * 60 * 1000

export const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000

export const COSY_VERSION_REFRESH_MS = 24 * 60 * 60 * 1000

export const QODER_CLI_RELEASES_URL = 'https://repo.qoder.com/repos/QoderAI/changelog-CLI/releases?per_page=5&page=1'

/**
 * 本插件在 `User-Agent` 里报的身份。
 */
export const USER_AGENT =
  'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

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
 * 平手向上取（宁可多想一点，也不要少想）。梯子为空（该模型不接受 `reasoning_effort`）
 * 时返回 null，调用方据此**不发**档位字段，而不是发一个模型不认的值。
 * 梯子里的 `none` 是关闭值：收敛到它时调用方发 `enable_thinking:false`。
 */
export function convergeQoderEffort(
  effort: string,
  ladder: readonly string[],
): QoderReasoningEffort | 'none' | null {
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
  return best as QoderReasoningEffort | 'none'
}

export const ENV_OVERRIDES = {
  inferenceBaseUrl: { global: 'QODER_API_BASE_URL', cn: 'QODER_CN_API_BASE_URL' },
  openapiBaseUrl: { global: 'QODER_OPENAPI_BASE_URL', cn: 'QODER_CN_OPENAPI_BASE_URL' },
  /** 登录总超时。 */
  loginTimeoutMs: 'QODER_LOGIN_TIMEOUT_MS',
} as const

function textOverride(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = (env[name] ?? '').trim()
  return value === '' ? undefined : value.replace(/\/+$/u, '')
}

/** 一个区域的推理面 base（调用时读环境变量；覆盖值剥掉尾部斜杠）。 */
export function inferenceBaseForRegion(region: QoderRegion, env: NodeJS.ProcessEnv = process.env): string {
  return textOverride(env, ENV_OVERRIDES.inferenceBaseUrl[region]) ?? REGION_HOSTS[region].inference
}

/** 一个区域的 OpenAPI 源站（调用时读环境变量）。 */
export function openapiBaseForRegion(region: QoderRegion, env: NodeJS.ProcessEnv = process.env): string {
  return textOverride(env, ENV_OVERRIDES.openapiBaseUrl[region]) ?? REGION_HOSTS[region].openapi
}

/** 一个区域的 center 源站（刷新端点打这里；随 OpenAPI 覆盖走，因为两者同区共生）。 */
export function centerBaseForRegion(region: QoderRegion, env: NodeJS.ProcessEnv = process.env): string {
  return textOverride(env, ENV_OVERRIDES.openapiBaseUrl[region]) ?? REGION_HOSTS[region].center
}

/** 登录总超时（`QODER_LOGIN_TIMEOUT_MS`）；未设置或非法时用出厂值。 */
export function loginTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = textOverride(env, ENV_OVERRIDES.loginTimeoutMs)
  if (value === undefined) return LOGIN_FLOW_TIMEOUT_MS
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : LOGIN_FLOW_TIMEOUT_MS
}
