/** Host-only constants for the Alibaba Token Plan line. */
import {
  ALIBABA_TOKEN_PLAN_PROVIDER_ID,
  ALIBABA_TOKEN_PLAN_PROVIDER_NAME,
  type AtpDeploymentId,
} from '../../../shared/alibaba-token-plan-contracts.ts'

export const PROVIDER_ID = ALIBABA_TOKEN_PLAN_PROVIDER_ID
export const PROVIDER_NAME = ALIBABA_TOKEN_PLAN_PROVIDER_NAME

/**
 * Where one plan's windows are read: the host that mints a console token
 * (ACS3-signed with the account's AccessKey), the console gateway that answers the usage
 * query, and the gateway action name that deployment uses.
 *
 * Both hosts and the action come from magpie internal/provider/alibaba_usage.go (its
 * `aliSites` table), which cites Alibaba's own console client (modelstudioai/cli,
 * `bl usage token-plan`). Qwen Cloud's plan has no such console route in that source, so
 * its quota is reported as unavailable rather than guessed.
 */
export interface AtpQuotaSite {
  region: string
  mint: string
  gateway: string
  action: string
}

export interface AtpDeployment {
  label: string
  /** OpenAI-compatible Chat Completions base; `/chat/completions` is appended. */
  chatBase: string
  /** Anthropic Messages base; `/v1/messages` is appended. */
  anthropicBase: string
  quota: AtpQuotaSite | null
}

/**
 * All three hosts and their paths: magpie internal/provider/presets.go, the presets
 * `bailian-token-plan`, `alibaba-token-plan` and `qwencloud-token-plan`. The paths are
 * used exactly as written there (no /v1 is appended to /compatible-mode/v1).
 */
export const ATP_DEPLOYMENTS: Record<AtpDeploymentId, AtpDeployment> = {
  bailian: {
    label: '百炼（中国站）',
    chatBase: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    anthropicBase: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
    quota: {
      region: 'cn-beijing',
      mint: 'modelstudio.cn-beijing.aliyuncs.com',
      gateway: 'bailian-cs.console.aliyun.com',
      action: 'BroadScopeAspnGateway',
    },
  },
  alibaba: {
    label: '阿里云（国际站）',
    chatBase: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    anthropicBase: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic',
    quota: {
      region: 'ap-southeast-1',
      mint: 'modelstudio.ap-southeast-1.aliyuncs.com',
      gateway: 'bailian-singapore-cs.alibabacloud.com',
      action: 'IntlBroadScopeAspnGateway',
    },
  },
  qwencloud: {
    label: 'Qwen Cloud',
    chatBase: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    anthropicBase: 'https://token-plan.maas.qwencloudapi.com/apps/anthropic',
    quota: null,
  },
}

export function atpChatCompletionsUrl(deployment: AtpDeploymentId): string {
  return ATP_DEPLOYMENTS[deployment].chatBase + '/chat/completions'
}
export function atpAnthropicMessagesUrl(deployment: AtpDeploymentId): string {
  return ATP_DEPLOYMENTS[deployment].anthropicBase + '/v1/messages'
}

/** Console-token minting and usage gateway, both signed/minted with the account AccessKey. */
export const ATP_ACS_ACTION = 'GenerateCLIAccessToken'
export const ATP_ACS_VERSION = '2026-02-10'
export const ATP_ACS_PATH = '/modelstudio/cli/generateAccessToken'
/** The console gateway's resource name for the personal plan's usage. */
export const ATP_USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage'
export const ATP_PRODUCT = 'sfm_bailian'

export const ATP_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

export function atpHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: 'Bearer ' + apiKey,
    'content-type': 'application/json',
    'user-agent': ATP_USER_AGENT,
  }
}
