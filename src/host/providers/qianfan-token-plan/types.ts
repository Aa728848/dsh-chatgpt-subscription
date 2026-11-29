/** Host-only constants for the Baidu Qianfan Token Plan line. */
import {
  QIANFAN_TOKEN_PLAN_PROVIDER_ID,
  QIANFAN_TOKEN_PLAN_PROVIDER_NAME,
  type QianfanDeploymentId,
} from '../../../shared/qianfan-token-plan-contracts.ts'

export const PROVIDER_ID = QIANFAN_TOKEN_PLAN_PROVIDER_ID
export const PROVIDER_NAME = QIANFAN_TOKEN_PLAN_PROVIDER_NAME

/**
 * Qianfan's Token Plan endpoints (yetone/magpie internal/provider/presets.go, the
 * `baidu-qianfan` preset, and Baidu's cloud doc Dmrabu8b6). The versioned path is
 * used as written: no /v1 is appended. Pay-as-you-go (/v2) is deliberately not a
 * line here.
 */
export const QIANFAN_HOST = 'https://qianfan.baidubce.com'
export const QIANFAN_PLAN_CHAT_BASE: Record<QianfanDeploymentId, string> = {
  personal: QIANFAN_HOST + '/v2/tokenplan/personal',
  team: QIANFAN_HOST + '/v2/tokenplan/team',
}
/**
 * The plan also answers Anthropic Messages (…/anthropic/tokenplan/<deployment>).
 * This line speaks Chat Completions only, so the base is recorded here and not
 * wired; see docs/qianfan-token-plan-line-plan.md.
 */
export const QIANFAN_PLAN_ANTHROPIC_BASE: Record<QianfanDeploymentId, string> = {
  personal: QIANFAN_HOST + '/anthropic/tokenplan/personal',
  team: QIANFAN_HOST + '/anthropic/tokenplan/team',
}
export function qianfanChatCompletionsUrl(deployment: QianfanDeploymentId): string {
  return QIANFAN_PLAN_CHAT_BASE[deployment] + '/chat/completions'
}

export const QIANFAN_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

export function qianfanHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: 'Bearer ' + apiKey,
    'content-type': 'application/json',
    'user-agent': QIANFAN_USER_AGENT,
  }
}
