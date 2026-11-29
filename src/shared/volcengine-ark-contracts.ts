/**
 * Public host/client contract for the Volcengine Ark line (火山方舟 Ark 套餐).
 *
 * Nothing secret crosses this boundary: the plan inference key, the account AccessKey
 * pair and every signed control-plane payload stay host-side. Every upstream constant
 * used here is sourced in docs/volcengine-ark-line-plan.md.
 */

export const VOLCENGINE_ARK_PROVIDER_ID = 'volcengine-ark'
export const VOLCENGINE_ARK_PROVIDER_NAME = '火山方舟（Ark 套餐）'
export const VOLCENGINE_ARK_ROUTE_PREFIX = '/volcengine-ark/api'

/**
 * The two plans Ark sells. Each has its own endpoints and its own quota action; a
 * key bought for one is refused at the other, and pay-as-you-go (/api/v3) is not a
 * plan at all.
 */
export type ArkPlanId = 'coding' | 'agent'
export const ARK_PLAN_IDS: readonly ArkPlanId[] = ['coding', 'agent']
export function isArkPlanId(value: unknown): value is ArkPlanId {
  return value === 'coding' || value === 'agent'
}

/**
 * Ark's plan endpoints take a thinking *switch*, not a graded effort: the only two
 * states we can send without inventing a field are off and on (upstream default
 * strength). See the plan doc's left-unverified list.
 */
export type ArkReasoningEffort = 'none' | 'high'
export const ARK_REASONING_EFFORTS: readonly ArkReasoningEffort[] = ['none', 'high']
export function isArkReasoningEffort(value: unknown): value is ArkReasoningEffort {
  return value === 'none' || value === 'high'
}

export type ArkImageDetail = 'low' | 'auto' | 'high'
export const ARK_IMAGE_DETAILS: readonly ArkImageDetail[] = ['low', 'auto', 'high']
export function isArkImageDetail(value: unknown): value is ArkImageDetail {
  return value === 'low' || value === 'auto' || value === 'high'
}

export interface ArkModelOption {
  id: string
  name: string
  /** `ark-code-latest` picks a model upstream, so its window is a local budget. */
  automaticRouting: boolean
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly ArkReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
}

export interface ArkSettingsUpdateDto {
  enabled?: boolean
  /** A stored empty array is an explicit all-off selection. */
  enabledModelIds?: string[]
  /** Null removes one override and restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  /** Null sends no thinking field and leaves the choice to the upstream default. */
  defaultReasoningEffort?: ArkReasoningEffort | null
  imageDetail?: ArkImageDetail
  plan?: ArkPlanId
}

export interface ArkCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface ArkQuotaWindowDto {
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

export interface ArkQuotaDto {
  plan: ArkPlanId
  planLabel: string
  tier: string | null
  windows: ArkQuotaWindowDto[]
  checkedAt: number
  error?: string
}

export interface ArkStatusDto {
  providerId: typeof VOLCENGINE_ARK_PROVIDER_ID
  enabled: boolean
  /** A plan inference key is stored. */
  authenticated: boolean
  hasCredentials: boolean
  /** An AccessKey pair is stored, so the plan's windows can be read. */
  accessKeyConfigured: boolean
  storagePath: string
  plan: ArkPlanId
  models: ArkModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: ArkReasoningEffort | null
  imageDetail: ArkImageDetail
  cacheStats?: ArkCacheStatsDto
  cacheHint?: { idleMs: number; totalTokens: number }
  serving: boolean
  conflict: string | null
}

export interface ArkConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}
