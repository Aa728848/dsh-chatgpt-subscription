/** Public host/client contract for the Xiaomi MiMo Token Plan line. No API key or request body crosses this boundary. */
import {
  FULL_REASONING_EFFORTS,
  isFullReasoningEffort,
  isSingleKeyCacheTtl,
  isSingleKeyImageDetail,
  SINGLE_KEY_CACHE_TTLS,
  SINGLE_KEY_IMAGE_DETAILS,
  type ExtendedCacheStatsDto,
  type FullReasoningEffort,
  type RichCacheSettingsUpdateBase,
  type RichCacheStatusBase,
  type RichTokenPlanModelOption,
  type SingleKeyCacheTtl,
  type SingleKeyConnectionDto,
  type SingleKeyImageDetail,
} from './single-key-contracts.ts'

export const XIAOMI_MIMO_PROVIDER_ID = 'xiaomi-mimo'
export const XIAOMI_MIMO_PROVIDER_NAME = 'Xiaomi MiMo Token Plan（小米）'
export const XIAOMI_MIMO_ROUTE_PREFIX = '/xiaomi-mimo/api'

/** Stored setting because each region has its own host and rejects keys bought for other regions. */
export type XiaomiMimoRegion = 'cn' | 'sgp' | 'ams'
export const XIAOMI_MIMO_REGIONS: readonly XiaomiMimoRegion[] = ['cn', 'sgp', 'ams']
export function isXiaomiMimoRegion(value: unknown): value is XiaomiMimoRegion {
  return value === 'cn' || value === 'sgp' || value === 'ams'
}

export type XiaomiMimoReasoningEffort = FullReasoningEffort
export const XIAOMI_MIMO_REASONING_EFFORTS: readonly XiaomiMimoReasoningEffort[] = FULL_REASONING_EFFORTS
export const isXiaomiMimoReasoningEffort = isFullReasoningEffort

export type XiaomiMimoCacheTtl = SingleKeyCacheTtl
export const XIAOMI_MIMO_CACHE_TTLS: readonly XiaomiMimoCacheTtl[] = SINGLE_KEY_CACHE_TTLS
export const isXiaomiMimoCacheTtl = isSingleKeyCacheTtl

export type XiaomiMimoImageDetail = SingleKeyImageDetail
export const XIAOMI_MIMO_IMAGE_DETAILS: readonly XiaomiMimoImageDetail[] = SINGLE_KEY_IMAGE_DETAILS
export const isXiaomiMimoImageDetail = isSingleKeyImageDetail

export interface XiaomiMimoModelOption extends RichTokenPlanModelOption<XiaomiMimoReasoningEffort> {}

export interface XiaomiMimoSettingsUpdateDto extends RichCacheSettingsUpdateBase<XiaomiMimoReasoningEffort> {
  region?: XiaomiMimoRegion
}

export interface XiaomiMimoCacheStatsDto extends ExtendedCacheStatsDto {}

export interface XiaomiMimoStatusDto extends RichCacheStatusBase<
  typeof XIAOMI_MIMO_PROVIDER_ID,
  XiaomiMimoModelOption,
  XiaomiMimoReasoningEffort
> {
  region: XiaomiMimoRegion
  baseUrl: string
  /** Always false: upstream publishes no readable quota interface for this plan. */
  quotaSupported: false
}

export interface XiaomiMimoConnectionDto extends SingleKeyConnectionDto {}
