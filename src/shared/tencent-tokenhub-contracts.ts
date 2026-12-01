/**
 * Public host/client contract for the 腾讯 TokenHub（Token Plan）线路.
 *
 * Nothing secret crosses this boundary: the plan inference key, the account SecretId /
 * SecretKey and every signed control-plane payload stay host-side. Every upstream
 * constant used here is sourced in docs/tencent-tokenhub-line-plan.md.
 */

export const TENCENT_TOKENHUB_PROVIDER_ID = 'tencent-tokenhub'
export const TENCENT_TOKENHUB_PROVIDER_NAME = '腾讯 TokenHub（Token Plan）'
export const TENCENT_TOKENHUB_ROUTE_PREFIX = '/tencent-tokenhub/api'

/**
 * The two deployments TokenHub sells plans in. China serves 个人版 and 企业版 on one
 * host; the Global host sells 企业版 alone. The model table differs between them, so
 * the deployment is a setting rather than something inferred from the key.
 */
export type TokenHubDeployment = 'cn' | 'intl'
export const TOKENHUB_DEPLOYMENTS: readonly TokenHubDeployment[] = ['cn', 'intl']
export function isTokenHubDeployment(value: unknown): value is TokenHubDeployment {
  return value === 'cn' || value === 'intl'
}

/**
 * The plan endpoints take a thinking *switch*, not a graded effort. Sending the field
 * is the unverified half of this line (see the plan doc): `high` means "enabled, the
 * upstream's own strength", and no default means the field is never sent at all.
 */
export type TokenHubReasoningEffort = 'none' | 'high'
export const TOKENHUB_REASONING_EFFORTS: readonly TokenHubReasoningEffort[] = ['none', 'high']
export function isTokenHubReasoningEffort(value: unknown): value is TokenHubReasoningEffort {
  return value === 'none' || value === 'high'
}

export type TokenHubImageDetail = 'low' | 'auto' | 'high'
export const TOKENHUB_IMAGE_DETAILS: readonly TokenHubImageDetail[] = ['low', 'auto', 'high']
export function isTokenHubImageDetail(value: unknown): value is TokenHubImageDetail {
  return value === 'low' || value === 'auto' || value === 'high'
}

export interface TokenHubModelOption {
  id: string
  name: string
  /** `auto` and `tc-code-latest` pick a model upstream, so their window is a local budget. */
  automaticRouting: boolean
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly TokenHubReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  description: string | null
}

export interface TokenHubSettingsUpdateDto {
  enabled?: boolean
  /** A stored empty array is an explicit all-off selection. */
  enabledModelIds?: string[]
  /** Null removes one override and restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  /** Null sends no thinking field and leaves the choice to the upstream default. */
  defaultReasoningEffort?: TokenHubReasoningEffort | null
  imageDetail?: TokenHubImageDetail
  deployment?: TokenHubDeployment
}

export interface TokenHubCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface TokenHubQuotaWindowDto {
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

export interface TokenHubQuotaDto {
  deployment: TokenHubDeployment
  deploymentLabel: string
  tier: string | null
  windows: TokenHubQuotaWindowDto[]
  checkedAt: number
  error?: string
}

export interface TokenHubStatusDto {
  providerId: typeof TENCENT_TOKENHUB_PROVIDER_ID
  enabled: boolean
  authenticated: boolean
  hasCredentials: boolean
  /** A SecretId / SecretKey pair is stored, so the plan's windows can be read. */
  secretKeyConfigured: boolean
  storagePath: string
  deployment: TokenHubDeployment
  models: TokenHubModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: TokenHubReasoningEffort | null
  imageDetail: TokenHubImageDetail
  cacheStats?: TokenHubCacheStatsDto
  cacheHint?: { idleMs: number; totalTokens: number }
  serving: boolean
  conflict: string | null
}

export interface TokenHubConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}