/**
 * Public host/client contract for the LongCat line (美团 LongCat 开放平台).
 *
 * Nothing secret crosses this boundary: the API key never leaves the host, and every
 * upstream constant used here is sourced in docs/longcat-line-plan.md.
 */

export const LONGCAT_PROVIDER_ID = 'longcat'
export const LONGCAT_PROVIDER_NAME = 'LongCat'
export const LONGCAT_ROUTE_PREFIX = '/longcat/api'

/**
 * LongCat's OpenAI-compatible endpoint takes a thinking *switch* (`thinking.type`).
 * The field name is not documented for this vendor (see the plan doc's
 * left-unverified list), so it is only sent when the user picks a state explicitly;
 * the default sends nothing and lets the upstream decide.
 */
export type LongcatReasoningEffort = 'none' | 'high'
export const LONGCAT_REASONING_EFFORTS: readonly LongcatReasoningEffort[] = ['none', 'high']
export function isLongcatReasoningEffort(value: unknown): value is LongcatReasoningEffort {
  return value === 'none' || value === 'high'
}

export type LongcatImageDetail = 'low' | 'auto' | 'high'
export const LONGCAT_IMAGE_DETAILS: readonly LongcatImageDetail[] = ['low', 'auto', 'high']
export function isLongcatImageDetail(value: unknown): value is LongcatImageDetail {
  return value === 'low' || value === 'auto' || value === 'high'
}

/** Where a model row's capabilities came from: the live listing or the bundled table. */
export type LongcatCatalogSource = 'live' | 'bundled'

export interface LongcatModelOption {
  id: string
  name: string
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly LongcatReasoningEffort[]
  supportsImages: boolean
  supportsTools: boolean
  /** False for a model the bundled table does not describe. */
  described: boolean
  description: string | null
}

export interface LongcatSettingsUpdateDto {
  enabled?: boolean
  /** A stored empty array is an explicit all-off selection. */
  enabledModelIds?: string[]
  /** Null removes one override and restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  /** Null sends no thinking field and leaves the choice to the upstream default. */
  defaultReasoningEffort?: LongcatReasoningEffort | null
  imageDetail?: LongcatImageDetail
}

export interface LongcatCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface LongcatCatalogDto {
  source: LongcatCatalogSource
  /** Epoch milliseconds of the last live listing; null before the first one. */
  fetchedAt: number | null
  count: number
}

export interface LongcatStatusDto {
  providerId: typeof LONGCAT_PROVIDER_ID
  enabled: boolean
  /** An API key is stored. */
  authenticated: boolean
  hasCredentials: boolean
  storagePath: string
  models: LongcatModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: LongcatReasoningEffort | null
  imageDetail: LongcatImageDetail
  catalog: LongcatCatalogDto
  /**
   * LongCat publishes no usage endpoint for its plan; the card says so instead of
   * drawing a bar it cannot fill (a fabricated zero is worse than an empty cell).
   */
  quotaSupported: false
  cacheStats?: LongcatCacheStatsDto
  cacheHint?: { idleMs: number; totalTokens: number }
  serving: boolean
  conflict: string | null
}

export interface LongcatConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}

export interface LongcatCatalogRefreshDto {
  catalog: LongcatCatalogDto
  /** True when the live listing changed the model ids the picker sees. */
  changed: boolean
}

