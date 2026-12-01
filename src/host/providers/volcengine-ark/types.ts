/** Host-only constants for the Volcengine Ark line. */
import { VOLCENGINE_ARK_PROVIDER_ID, VOLCENGINE_ARK_PROVIDER_NAME, type ArkPlanId } from '../../../shared/volcengine-ark-contracts.ts'

export const PROVIDER_ID = VOLCENGINE_ARK_PROVIDER_ID
export const PROVIDER_NAME = VOLCENGINE_ARK_PROVIDER_NAME

/**
 * Ark's plan endpoints (magpie internal/provider/presets.go, `volcengine` preset;
 * volcengine docs/82379/1925114 and 2366394). The versioned path is used as written:
 * no /v1 is appended. Pay-as-you-go (/api/v3) is deliberately not a line here.
 */
export const ARK_HOST = 'https://ark.cn-beijing.volces.com'
export const ARK_PLAN_CHAT_BASE: Record<ArkPlanId, string> = {
  coding: ARK_HOST + '/api/coding/v3',
  agent: ARK_HOST + '/api/plan/v3',
}
export const ARK_PLAN_ANTHROPIC_BASE: Record<ArkPlanId, string> = {
  coding: ARK_HOST + '/api/coding',
  agent: ARK_HOST + '/api/plan',
}
export function arkChatCompletionsUrl(plan: ArkPlanId): string {
  return ARK_PLAN_CHAT_BASE[plan] + '/chat/completions'
}

/** Control plane for the plan's 5-hour / weekly / monthly windows. */
export const ARK_OPENAPI_HOST = 'open.volcengineapi.com'
export const ARK_OPENAPI_VERSION = '2024-01-01'
export const ARK_OPENAPI_SERVICE = 'ark'
export const ARK_OPENAPI_REGION = 'cn-beijing'

export const ARK_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

export function arkHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: 'Bearer ' + apiKey,
    'content-type': 'application/json',
    'user-agent': ARK_USER_AGENT,
  }
}
