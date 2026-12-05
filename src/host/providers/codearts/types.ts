/** Host-only constants for the Huawei Cloud CodeArts line. */
import {
  CODEARTS_PROVIDER_ID,
  CODEARTS_PROVIDER_NAME,
} from '../../../shared/codearts-contracts.ts'

export const PROVIDER_ID = CODEARTS_PROVIDER_ID
export const PROVIDER_NAME = CODEARTS_PROVIDER_NAME

/* Endpoints verified against dsh-codearts 1.4.18 (MIT) and CodeArts2API; see the line plan. */
export const CODEARTS_SNAP_HOST = 'https://snap-access.cn-north-4.myhuaweicloud.com'
export const CODEARTS_STS_HOST = 'https://sts.cn-north-4.myhuaweicloud.com'
export const CODEARTS_PORTAL = 'https://codearts.huaweicloud.com/portal'
export const CODEARTS_BENEFIT_HOST = 'https://opengw.developer.huaweicloud.com'
export const CODEARTS_CLIENT_ID = 'codearts-agent'
export const CODEARTS_PLUGIN_NAME = 'snap_AIIDE'
export const CODEARTS_PLUGIN_VERSION = '5.2.0'
export const CODEARTS_REDIRECT_PATH = '/oauth/callback'
export const CODEARTS_TOKEN_PATH = '/v1/oauth2/tokens'
export const CODEARTS_CHAT_PATH = '/api/v2/chat/completions'
export const CODEARTS_MODEL_BUILTIN_PATH = '/v1/model/builtin'
export const CODEARTS_AGENT_LIST_PATH = '/v1/agent-center/agents/useragents'
export const CODEARTS_AGENT_DETAIL_PATH = '/v1/agent-center/agents/detail'
export const CODEARTS_BENEFIT_CONFIG_PATH = '/api/v1/gateway/config'
export const CODEARTS_THINKING_VARIANTS_PATH = '/v1/model/thinking-variants'
export const CODEARTS_STATISTICS_PATH = '/snap-manager/v1/statistics/plugin'
export const CODEARTS_TOKEN_BALANCE_PATH = '/api/v1/user/tokens/balance'

export const CODEARTS_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'
export const CODEARTS_STREAM_IDLE_TIMEOUT_MS = 90_000
export const CODEARTS_MAX_ACCOUNTS = 20
export const CODEARTS_LOGIN_TTL_MS = 5 * 60_000
export const CODEARTS_REFRESH_SKEW_MS = 5 * 60_000
/** Conservative request-level ceiling; upstream can lower it per model in the catalog. */
export const CODEARTS_MAX_OUTPUT_TOKENS = 65_536

export function codeartsChatUrl(): string { return CODEARTS_SNAP_HOST + CODEARTS_CHAT_PATH }
export function codeartsTokenUrl(): string { return CODEARTS_STS_HOST + CODEARTS_TOKEN_PATH }
export function codeartsRedirectUri(port: number): string {
  return 'http://127.0.0.1:' + port + CODEARTS_REDIRECT_PATH
}

