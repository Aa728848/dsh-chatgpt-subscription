/**
 * Public host/client contract for the Baidu Qianfan Token Plan line (千帆 Token Plan).
 *
 * Nothing secret crosses this boundary: the plan key stays host-side. Every upstream
 * constant used here is sourced in docs/qianfan-token-plan-line-plan.md.
 */

export const QIANFAN_TOKEN_PLAN_PROVIDER_ID = 'qianfan-token-plan'
export const QIANFAN_TOKEN_PLAN_PROVIDER_NAME = '千帆 Token Plan（百度）'
export const QIANFAN_TOKEN_PLAN_ROUTE_PREFIX = '/qianfan-token-plan/api'

/**
 * The two plans Baidu sells on Qianfan. Each has its own endpoints; a key bought for
 * one is refused at the other, and pay-as-you-go (/v2) is not a plan at all.
 */
export type QianfanDeploymentId = 'personal' | 'team'
export const QIANFAN_DEPLOYMENT_IDS: readonly QianfanDeploymentId[] = ['personal', 'team']
export function isQianfanDeploymentId(value: unknown): value is QianfanDeploymentId {
  return value === 'personal' || value === 'team'
}

/**
 * The plans answer an OpenAI-compatible `reasoning_effort`; the plans' own docs do
 * not enumerate the accepted values. Direct probes of the personal plan endpoint
 * accepted all five levels below and `max` produced deeper thinking than `high`.
 * Values outside this table still leave the field off entirely (upstream default).
 */
export type QianfanReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max'
export const QIANFAN_REASONING_EFFORTS: readonly QianfanReasoningEffort[] = ['none', 'low', 'medium', 'high', 'max']
export function isQianfanReasoningEffort(value: unknown): value is QianfanReasoningEffort {
  return value === 'none' || value === 'low' || value === 'medium' || value === 'high' || value === 'max'
}

export type QianfanImageDetail = 'low' | 'auto' | 'high'
export const QIANFAN_IMAGE_DETAILS: readonly QianfanImageDetail[] = ['low', 'auto', 'high']
export function isQianfanImageDetail(value: unknown): value is QianfanImageDetail {
  return value === 'low' || value === 'auto' || value === 'high'
}

export interface QianfanModelOption {
  id: string
  name: string
  /** `qianfan-code-latest` picks a model upstream, so its window is a local budget. */
  automaticRouting: boolean
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly QianfanReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
}

export interface QianfanSettingsUpdateDto {
  enabled?: boolean
  /** A stored empty array is an explicit all-off selection. */
  enabledModelIds?: string[]
  /** Null removes one override and restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  /** Null sends no reasoning field and leaves the choice to the upstream default. */
  defaultReasoningEffort?: QianfanReasoningEffort | null
  imageDetail?: QianfanImageDetail
  deployment?: QianfanDeploymentId
}

export interface QianfanCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface QianfanStatusDto {
  providerId: typeof QIANFAN_TOKEN_PLAN_PROVIDER_ID
  enabled: boolean
  /** A plan key is stored. */
  authenticated: boolean
  hasCredentials: boolean
  storagePath: string
  deployment: QianfanDeploymentId
  models: QianfanModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: QianfanReasoningEffort | null
  imageDetail: QianfanImageDetail
  /**
   * Always false: Qianfan answers a plan's usage only to a Baidu Cloud console
   * session, never to the plan key (magpie internal/provider/qianfan_plan.go).
   * The card renders the reason instead of an empty meter.
   */
  quotaSupported: false
  cacheStats?: QianfanCacheStatsDto
  cacheHint?: { idleMs: number; totalTokens: number }
  serving: boolean
  conflict: string | null
}

export interface QianfanConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}
