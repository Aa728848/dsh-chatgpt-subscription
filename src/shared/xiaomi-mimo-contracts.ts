/**
 * Public host/client contract for the Xiaomi MiMo Token Plan line.
 *
 * No API key or request body crosses this boundary. Upstream facts are recorded
 * in docs/xiaomi-mimo-line-plan.md with their source, and anything unverified
 * there is left out of this DTO instead of being guessed.
 */

export const XIAOMI_MIMO_PROVIDER_ID = 'xiaomi-mimo'
export const XIAOMI_MIMO_PROVIDER_NAME = 'Xiaomi MiMo Token Plan（小米）'
export const XIAOMI_MIMO_ROUTE_PREFIX = '/xiaomi-mimo/api'

/**
 * The Token Plan is sold per region and each region has its own host
 * (token-plan-<region>.xiaomimimo.com); a key is only valid on its own region's
 * host, so the region is a stored setting rather than a guess from the key.
 */
export type XiaomiMimoRegion = 'cn' | 'sgp' | 'ams'
export const XIAOMI_MIMO_REGIONS: readonly XiaomiMimoRegion[] = ['cn', 'sgp', 'ams']
export function isXiaomiMimoRegion(value: unknown): value is XiaomiMimoRegion {
  return value === 'cn' || value === 'sgp' || value === 'ams'
}

export type XiaomiMimoReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const XIAOMI_MIMO_REASONING_EFFORTS: readonly XiaomiMimoReasoningEffort[] = [
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
]
export function isXiaomiMimoReasoningEffort(value: unknown): value is XiaomiMimoReasoningEffort {
  return typeof value === 'string' && (XIAOMI_MIMO_REASONING_EFFORTS as readonly string[]).includes(value)
}

export type XiaomiMimoCacheTtl = '5m' | '1h'
export const XIAOMI_MIMO_CACHE_TTLS: readonly XiaomiMimoCacheTtl[] = ['5m', '1h']
export function isXiaomiMimoCacheTtl(value: unknown): value is XiaomiMimoCacheTtl {
  return value === '5m' || value === '1h'
}

export type XiaomiMimoImageDetail = 'low' | 'auto' | 'high'
export const XIAOMI_MIMO_IMAGE_DETAILS: readonly XiaomiMimoImageDetail[] = ['low', 'auto', 'high']
export function isXiaomiMimoImageDetail(value: unknown): value is XiaomiMimoImageDetail {
  return value === 'low' || value === 'auto' || value === 'high'
}

export interface XiaomiMimoModelOption {
  id: string
  name: string
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly XiaomiMimoReasoningEffort[]
  thinkingDisableable: boolean
  supportsImages: boolean
  supportsVideo: boolean
  supportsExplicitCache: boolean
  supportsCoTSummary: boolean
  description: string | null
}

export interface XiaomiMimoSettingsUpdateDto {
  enabled?: boolean
  /** A stored empty array is an explicit all-off selection. */
  enabledModelIds?: string[]
  /** Null removes one override and restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  region?: XiaomiMimoRegion
  /** Null omits the wire field and uses the upstream default. */
  defaultReasoningEffort?: XiaomiMimoReasoningEffort | null
  /** Client-side prefix stability only; no cache-control field is sent upstream (unverified). */
  cacheEnabled?: boolean
  cacheTtl?: XiaomiMimoCacheTtl
  thinkingSummary?: boolean
  imageDetail?: XiaomiMimoImageDetail
  maxPixels?: number | null
}

export interface XiaomiMimoCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  outputTokens: number
  reasoningTokens: number
  encryptedReplays: number
  missingEncryptedContent: number
}

export interface XiaomiMimoStatusDto {
  providerId: typeof XIAOMI_MIMO_PROVIDER_ID
  enabled: boolean
  authenticated: boolean
  hasCredentials: boolean
  storagePath: string
  region: XiaomiMimoRegion
  baseUrl: string
  models: XiaomiMimoModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: XiaomiMimoReasoningEffort | null
  cacheEnabled: boolean
  cacheTtl: XiaomiMimoCacheTtl
  thinkingSummary: boolean
  imageDetail: XiaomiMimoImageDetail
  maxPixels: number | null
  /** True when the upstream publishes no quota interface we can read; the card says so instead of showing a number. */
  quotaSupported: false
  cacheStats?: XiaomiMimoCacheStatsDto
  cacheHint?: { idleMs: number; totalTokens: number }
  serving: boolean
  conflict: string | null
}

export interface XiaomiMimoConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}
