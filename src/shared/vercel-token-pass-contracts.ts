/** Public host/client contract for Vercel Token Pass. API keys never cross this boundary. */
import {
  isSingleKeyImageDetail,
  SINGLE_KEY_IMAGE_DETAILS,
  type SingleKeyCacheStatsDto,
  type SingleKeyConnectionDto,
  type SingleKeyImageDetail,
  type SingleKeyModelOptionBase,
  type SingleKeySettingsUpdateBase,
  type SingleKeyStatusBase,
} from './single-key-contracts.ts'

export const VERCEL_TOKEN_PASS_PROVIDER_ID = 'vercel-token-pass'
export const VERCEL_TOKEN_PASS_PROVIDER_NAME = 'Vercel Token Pass'
export const VERCEL_TOKEN_PASS_ROUTE_PREFIX = '/vercel-token-pass/api'
export const VERCEL_TOKEN_PASS_DASHBOARD_URL = 'https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Ftoken-pass&title=Go+to+Token+Pass'
export const VERCEL_TOKEN_PASS_DOCS_URL = 'https://vercel.com/docs/ai-gateway/token-pass/getting-started'

export const VERCEL_TOKEN_PASS_FEATURED_MODEL_IDS = [
  'moonshotai/kimi-k3',
  'moonshotai/kimi-k3.1-pro',
  'zai/glm-5.3',
  'zai/glm-5.3-flash',
  'deepseek/deepseek-v4.1-flash',
  'deepseek/deepseek-v4.1-flash-1017',
  'deepseek/deepseek-v4.1-flash-1214',
  'amazon/ergo-1.0',
] as const

export type VercelTokenPassReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const VERCEL_TOKEN_PASS_REASONING_EFFORTS: readonly VercelTokenPassReasoningEffort[] = [
  'none', 'low', 'medium', 'high', 'xhigh', 'max',
]
export function isVercelTokenPassReasoningEffort(value: unknown): value is VercelTokenPassReasoningEffort {
  return typeof value === 'string' && (VERCEL_TOKEN_PASS_REASONING_EFFORTS as readonly string[]).includes(value)
}

export type VercelTokenPassImageDetail = SingleKeyImageDetail
export const VERCEL_TOKEN_PASS_IMAGE_DETAILS: readonly VercelTokenPassImageDetail[] = SINGLE_KEY_IMAGE_DETAILS
export const isVercelTokenPassImageDetail = isSingleKeyImageDetail

export interface VercelTokenPassModelOption extends SingleKeyModelOptionBase<VercelTokenPassReasoningEffort> {
  supportsTools: boolean
  thinkingDisableable: boolean
  supportsExplicitCache: boolean
  described: boolean
}

export interface VercelTokenPassSettingsUpdateDto extends SingleKeySettingsUpdateBase<VercelTokenPassReasoningEffort> {
  /** Controls Gateway's caching:auto markers; implicit upstream caching may still occur when off. */
  cacheEnabled?: boolean
}
export interface VercelTokenPassCacheStatsDto extends SingleKeyCacheStatsDto {}

export type VercelTokenPassCatalogSource = 'live' | 'snapshot' | 'bundled'
export interface VercelTokenPassCatalogDto {
  source: VercelTokenPassCatalogSource
  fetchedAt: number | null
  count: number
}

export interface VercelTokenPassStatusDto extends SingleKeyStatusBase<
  typeof VERCEL_TOKEN_PASS_PROVIDER_ID,
  VercelTokenPassModelOption,
  VercelTokenPassReasoningEffort,
  VercelTokenPassCacheStatsDto
> {
  baseUrl: string
  cacheEnabled: boolean
  catalog: VercelTokenPassCatalogDto
  /** No public inference-key quota API is documented; the dashboard owns the meters. */
  quotaSupported: false
}

export interface VercelTokenPassConnectionDto extends SingleKeyConnectionDto {}
export interface VercelTokenPassCatalogRefreshDto {
  catalog: VercelTokenPassCatalogDto
  changed: boolean
}
