import type { AccountRotationStrategy, PoolAccountSummaryDto } from './account-pool-contracts.ts'
import type { PoolStorageDto } from './contracts.ts'

/** Public host/client contract for the Grok line. No token or API key crosses this boundary. */

export const GROK_PROVIDER_ID = 'grok'
export const GROK_PROVIDER_NAME = 'Grok'
export const GROK_ROUTE_PREFIX = '/grok/api'
export const GROK_IMAGE_TOOL_NAME = 'grok_imagine_image'
export const GROK_VIDEO_TOOL_NAME = 'grok_imagine_video'

export type GrokAuthMode = 'subscription' | 'api-key'
export type GrokLoginState = 'idle' | 'pending' | 'complete' | 'error'
export type GrokReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh'
export const GROK_REASONING_EFFORTS: readonly GrokReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']
export function isGrokReasoningEffort(value: unknown): value is GrokReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh'
}

export type GrokCatalogSource = 'live' | 'bundled'

export interface GrokModelOption {
  id: string
  name: string
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly GrokReasoningEffort[]
  supportsImages: boolean
  supportsTools: boolean
  described: boolean
  description: string | null
}

export interface GrokSettingsUpdateDto {
  enabled?: boolean
  /** Null means unset; an explicit [] means all models off. */
  enabledModelIds?: string[]
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: GrokReasoningEffort | null
  imageTools?: boolean
}

export interface GrokCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface GrokCatalogDto {
  source: GrokCatalogSource
  fetchedAt: number | null
  count: number
}

export interface GrokAccountSummaryDto extends PoolAccountSummaryDto {
  authMode: GrokAuthMode
  teamName?: string
}

export interface GrokQuotaDto {
  /** Measured percentage of the subscription credit window; never synthesized when absent. */
  usedPercent: number
  resetsAt: number | null
  plan: string | null
  fetchedAt: number
}

export interface GrokLoginDto {
  state: GrokLoginState
  verificationUri: string | null
  userCode: string | null
  expiresAt: number | null
  error: string | null
}

export interface GrokStatusDto {
  providerId: typeof GROK_PROVIDER_ID
  enabled: boolean
  authenticated: boolean
  hasCredentials: boolean
  authMode: GrokAuthMode | null
  /** Email or account id shown on the card; never a token. */
  accountLabel: string | null
  expiresAt: number | null
  storagePath: string
  accounts: GrokAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  poolStorage?: PoolStorageDto
  /** A grok.com Cookie header is stored for best-effort usage fallback. */
  hasWebCookie: boolean
  login: GrokLoginDto
  models: GrokModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: GrokReasoningEffort | null
  /** Whether this line's image generation tool is enabled. */
  imageTools: boolean
  catalog: GrokCatalogDto
  /** True when this auth mode has a best-effort usage surface. */
  quotaSupported: boolean
  quota?: GrokQuotaDto
  cacheStats?: GrokCacheStatsDto
  cacheHint?: { idleMs: number; totalTokens: number }
  serving: boolean
  conflict: string | null
}

export interface GrokConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}

export interface GrokCatalogRefreshDto {
  catalog: GrokCatalogDto
  changed: boolean
}
