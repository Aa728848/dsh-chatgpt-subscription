/** Host-only constants for the 腾讯 TokenHub（Token Plan）线路。 */
import { TENCENT_TOKENHUB_PROVIDER_ID, TENCENT_TOKENHUB_PROVIDER_NAME, type TokenHubDeployment } from '../../../shared/tencent-tokenhub-contracts.ts'

export const PROVIDER_ID = TENCENT_TOKENHUB_PROVIDER_ID
export const PROVIDER_NAME = TENCENT_TOKENHUB_PROVIDER_NAME

/**
 * TokenHub's plan endpoints (magpie internal/provider/presets.go, `tencent-cloud` preset;
 * Tencent docs product/1823/130060 for China and /130659 for the Global enterprise plan).
 * The plan path is `/plan/v3` for OpenAI Chat and Responses, `/plan/anthropic` for
 * Anthropic Messages. Pay-as-you-go (`/v1`) is deliberately not a line here: its key
 * belongs to accounts that never bought a plan, and it carries no windows to show.
 */
export const TOKENHUB_HOST: Record<TokenHubDeployment, string> = {
  cn: 'https://tokenhub.tencentmaas.com',
  intl: 'https://tokenhub-intl.tencentmaas.com',
}
export function tokenhubChatBase(deployment: TokenHubDeployment): string {
  return TOKENHUB_HOST[deployment] + '/plan/v3'
}
export function tokenhubAnthropicBase(deployment: TokenHubDeployment): string {
  return TOKENHUB_HOST[deployment] + '/plan/anthropic'
}
export function tokenhubChatCompletionsUrl(deployment: TokenHubDeployment): string {
  return tokenhubChatBase(deployment) + '/chat/completions'
}

/**
 * Control plane for the enterprise plan's windows. Only 企业版 publishes one: the
 * China host serves 个人版 and 企业版 on the same endpoints, and the plan's `sk-tp-`
 * key is refused there (magpie internal/provider/tencent_usage.go).
 */
export const TOKENHUB_OPENAPI_HOST = 'tokenhub.tencentcloudapi.com'
export const TOKENHUB_OPENAPI_VERSION = '2026-03-22'
export const TOKENHUB_OPENAPI_SERVICE = 'tokenhub'
export const TOKENHUB_OPENAPI_REGION: Record<TokenHubDeployment, string> = {
  cn: 'ap-guangzhou',
  intl: 'ap-singapore',
}

export const TOKENHUB_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

export function tokenhubHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: 'Bearer ' + apiKey,
    'content-type': 'application/json',
    'user-agent': TOKENHUB_USER_AGENT,
  }
}