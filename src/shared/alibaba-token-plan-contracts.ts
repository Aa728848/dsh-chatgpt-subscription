/**
 * Public host/client contract for the Alibaba Token Plan line (阿里云百炼 / 阿里云 /
 * Qwen Cloud 的 Token Plan 订阅).
 *
 * Nothing secret crosses this boundary: the plan inference key and the account AccessKey
 * pair stay host-side, and so does every signed control-plane payload. Every upstream
 * constant used here is sourced in docs/alibaba-token-plan-line-plan.md.
 */

export const ALIBABA_TOKEN_PLAN_PROVIDER_ID = 'alibaba-token-plan'
export const ALIBABA_TOKEN_PLAN_PROVIDER_NAME = '阿里云百炼（Token Plan）'
export const ALIBABA_TOKEN_PLAN_ROUTE_PREFIX = '/alibaba-token-plan/api'

/**
 * One line, three deployments of the same product. Each deployment is a different host
 * serving the same plan family, and a key bought on one is refused at the other two:
 *
 *   bailian   Alibaba Cloud Bailian (China),  token-plan.cn-beijing.maas.aliyuncs.com
 *   alibaba   Alibaba Cloud Model Studio (international), token-plan.ap-southeast-1.…
 *   qwencloud Qwen Cloud (international),     token-plan.maas.qwencloudapi.com
 *
 * See docs/alibaba-token-plan-line-plan.md for the source of each host.
 */
export type AtpDeploymentId = 'bailian' | 'alibaba' | 'qwencloud'
export const ATP_DEPLOYMENT_IDS: readonly AtpDeploymentId[] = ['bailian', 'alibaba', 'qwencloud']
export function isAtpDeploymentId(value: unknown): value is AtpDeploymentId {
  return value === 'bailian' || value === 'alibaba' || value === 'qwencloud'
}

/**
 * The plan endpoints take a thinking *switch* (`enable_thinking`), not a graded effort:
 * the only two states we can send without inventing a field are off and on (upstream
 * default strength). See the plan document's left-unverified list.
 */
export type AtpReasoningEffort = 'none' | 'high'
export const ATP_REASONING_EFFORTS: readonly AtpReasoningEffort[] = ['none', 'high']
export function isAtpReasoningEffort(value: unknown): value is AtpReasoningEffort {
  return value === 'none' || value === 'high'
}

export type AtpImageDetail = 'low' | 'auto' | 'high'
export const ATP_IMAGE_DETAILS: readonly AtpImageDetail[] = ['low', 'auto', 'high']
export function isAtpImageDetail(value: unknown): value is AtpImageDetail {
  return value === 'low' || value === 'auto' || value === 'high'
}

export interface AtpModelOption {
  id: string
  name: string
  /** `auto` lets the plan pick a model upstream, so its window is a local budget. */
  automaticRouting: boolean
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly AtpReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
}

export interface AtpSettingsUpdateDto {
  enabled?: boolean
  /** A stored empty array is an explicit all-off selection. */
  enabledModelIds?: string[]
  /** Null removes one override and restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  /** Null sends no thinking field and leaves the choice to the upstream default. */
  defaultReasoningEffort?: AtpReasoningEffort | null
  imageDetail?: AtpImageDetail
  /** Explicit prefix-cache markers: off unless the user turns them on (see the plan document). */
  explicitCache?: boolean
  deployment?: AtpDeploymentId
}

export interface AtpCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface AtpQuotaWindowDto {
  level: 'session' | 'weekly' | 'monthly'
  label: string
  /** Share of the window already spent, 0-100. */
  usedPercent: number
  /** Absolute allowance when the control plane published one. */
  amount: number | null
  limit: number | null
  /** Epoch milliseconds; null when the reply carried no reset. */
  resetsAt: number | null
}

export interface AtpQuotaDto {
  deployment: AtpDeploymentId
  deploymentLabel: string
  tier: string | null
  windows: AtpQuotaWindowDto[]
  checkedAt: number
  error?: string
}

export interface AtpStatusDto {
  providerId: typeof ALIBABA_TOKEN_PLAN_PROVIDER_ID
  enabled: boolean
  /** A plan inference key is stored. */
  authenticated: boolean
  hasCredentials: boolean
  /** An AccessKey pair is stored, so the plan's windows can be read. */
  accessKeyConfigured: boolean
  /** This deployment's windows are readable at all (Qwen Cloud's are not). */
  quotaReadable: boolean
  storagePath: string
  deployment: AtpDeploymentId
  models: AtpModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: AtpReasoningEffort | null
  imageDetail: AtpImageDetail
  explicitCache: boolean
  cacheStats?: AtpCacheStatsDto
  cacheHint?: { idleMs: number; totalTokens: number }
  serving: boolean
  conflict: string | null
}

export interface AtpConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}
