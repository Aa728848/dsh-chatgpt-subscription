/** Public host/client contract for the LongCat line. The API key never leaves the host. */
import {
  isSingleKeyImageDetail,
  isSwitchReasoningEffort,
  SINGLE_KEY_IMAGE_DETAILS,
  SWITCH_REASONING_EFFORTS,
  type SingleKeyCacheStatsDto,
  type SingleKeyConnectionDto,
  type SingleKeyImageDetail,
  type SingleKeyModelOptionBase,
  type SingleKeySettingsUpdateBase,
  type SingleKeyStatusBase,
  type SwitchReasoningEffort,
} from './single-key-contracts.ts'

export const LONGCAT_PROVIDER_ID = 'longcat'
export const LONGCAT_PROVIDER_NAME = 'LongCat'
export const LONGCAT_ROUTE_PREFIX = '/longcat/api'

export type LongcatReasoningEffort = SwitchReasoningEffort
export const LONGCAT_REASONING_EFFORTS: readonly LongcatReasoningEffort[] = SWITCH_REASONING_EFFORTS
export const isLongcatReasoningEffort = isSwitchReasoningEffort

export type LongcatImageDetail = SingleKeyImageDetail
export const LONGCAT_IMAGE_DETAILS: readonly LongcatImageDetail[] = SINGLE_KEY_IMAGE_DETAILS
export const isLongcatImageDetail = isSingleKeyImageDetail

/** Where a model row's capabilities came from: the live listing or the bundled table. */
export type LongcatCatalogSource = 'live' | 'bundled'

export interface LongcatModelOption extends SingleKeyModelOptionBase<LongcatReasoningEffort> {
  supportsTools: boolean
  /** False for a model the bundled table does not describe. */
  described: boolean
}

export interface LongcatSettingsUpdateDto extends SingleKeySettingsUpdateBase<LongcatReasoningEffort> {}
export interface LongcatCacheStatsDto extends SingleKeyCacheStatsDto {}

export interface LongcatCatalogDto {
  source: LongcatCatalogSource
  /** Epoch milliseconds of the last live listing; null before the first one. */
  fetchedAt: number | null
  count: number
}

export interface LongcatStatusDto extends SingleKeyStatusBase<
  typeof LONGCAT_PROVIDER_ID,
  LongcatModelOption,
  LongcatReasoningEffort,
  LongcatCacheStatsDto
> {
  catalog: LongcatCatalogDto
  /** LongCat publishes no usage endpoint for its plan; report unsupported instead of fabricating zero. */
  quotaSupported: false
}

export interface LongcatConnectionDto extends SingleKeyConnectionDto {}

export interface LongcatCatalogRefreshDto {
  catalog: LongcatCatalogDto
  /** True when the live listing changed the model ids the picker sees. */
  changed: boolean
}
