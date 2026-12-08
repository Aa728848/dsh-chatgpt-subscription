/** Side-effect-free base DTOs and value guards shared across single-key Token Plan / API lines. */

export type SingleKeyImageDetail = 'low' | 'auto' | 'high'
export const SINGLE_KEY_IMAGE_DETAILS: readonly SingleKeyImageDetail[] = ['low', 'auto', 'high']
export function isSingleKeyImageDetail(value: unknown): value is SingleKeyImageDetail {
  return value === 'low' || value === 'auto' || value === 'high'
}

/** Two-state thinking switch for endpoints that accept only off/on rather than a graded ladder. */
export type SwitchReasoningEffort = 'none' | 'high'
export const SWITCH_REASONING_EFFORTS: readonly SwitchReasoningEffort[] = ['none', 'high']
export function isSwitchReasoningEffort(value: unknown): value is SwitchReasoningEffort {
  return value === 'none' || value === 'high'
}

export type FullReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const FULL_REASONING_EFFORTS: readonly FullReasoningEffort[] = [
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
]
export function isFullReasoningEffort(value: unknown): value is FullReasoningEffort {
  return typeof value === 'string' && (FULL_REASONING_EFFORTS as readonly string[]).includes(value)
}

export type SingleKeyCacheTtl = '5m' | '1h'
export const SINGLE_KEY_CACHE_TTLS: readonly SingleKeyCacheTtl[] = ['5m', '1h']
export function isSingleKeyCacheTtl(value: unknown): value is SingleKeyCacheTtl {
  return value === '5m' || value === '1h'
}

export interface SingleKeyModelOptionBase<TEffort extends string> {
  id: string
  name: string
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  maxOutputTokens: number
  reasoningEfforts: readonly TEffort[]
  supportsImages: boolean
  description: string | null
}

export interface TokenPlanModelOption<TEffort extends string> extends SingleKeyModelOptionBase<TEffort> {
  /** Auto-routed models pick an upstream target dynamically, so their window is a local budget. */
  automaticRouting: boolean
  thinkingDisableable: boolean
}

export interface RichTokenPlanModelOption<TEffort extends string> extends SingleKeyModelOptionBase<TEffort> {
  thinkingDisableable: boolean
  supportsVideo: boolean
  supportsExplicitCache: boolean
  supportsCoTSummary: boolean
}

export interface SingleKeySettingsUpdateBase<TEffort extends string> {
  enabled?: boolean
  /** A stored empty array is an explicit all-off selection. */
  enabledModelIds?: string[]
  /** Null removes one override and restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  /** Null omits the thinking/reasoning field and leaves the choice to the upstream default. */
  defaultReasoningEffort?: TEffort | null
  imageDetail?: SingleKeyImageDetail
}

export interface RichCacheSettingsUpdateBase<TEffort extends string> extends SingleKeySettingsUpdateBase<TEffort> {
  cacheEnabled?: boolean
  cacheTtl?: SingleKeyCacheTtl
  thinkingSummary?: boolean
  maxPixels?: number | null
}

export interface SingleKeyCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface ExtendedCacheStatsDto extends SingleKeyCacheStatsDto {
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  encryptedReplays: number
  missingEncryptedContent: number
}

export interface SingleKeyCacheHintDto {
  idleMs: number
  totalTokens: number
}

export interface SingleKeyQuotaWindowDto {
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

export interface SingleKeyQuotaBaseDto {
  tier: string | null
  windows: SingleKeyQuotaWindowDto[]
  checkedAt: number
  error?: string
}

export interface SingleKeyStatusBase<
  TProviderId extends string,
  TModel,
  TEffort extends string,
  TCacheStats = SingleKeyCacheStatsDto,
> {
  providerId: TProviderId
  enabled: boolean
  authenticated: boolean
  hasCredentials: boolean
  storagePath: string
  models: TModel[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: TEffort | null
  imageDetail: SingleKeyImageDetail
  cacheStats?: TCacheStats
  cacheHint?: SingleKeyCacheHintDto
  serving: boolean
  conflict: string | null
}

export interface RichCacheStatusBase<
  TProviderId extends string,
  TModel,
  TEffort extends string,
> extends SingleKeyStatusBase<TProviderId, TModel, TEffort, ExtendedCacheStatsDto> {
  cacheEnabled: boolean
  cacheTtl: SingleKeyCacheTtl
  thinkingSummary: boolean
  maxPixels: number | null
}

export interface SingleKeyConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}
