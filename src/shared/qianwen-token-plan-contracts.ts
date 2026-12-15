/** Public host/client contract for the Qwen Token Plan line. Secrets and encrypted thinking payloads stay host-side. */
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

export const QIANWEN_TOKEN_PLAN_PROVIDER_ID = 'qianwen-token-plan'
export const QIANWEN_TOKEN_PLAN_PROVIDER_NAME = 'Qwen Token Plan（千问）'
export const QIANWEN_TOKEN_PLAN_ROUTE_PREFIX = '/qianwen-token-plan/api'
export const QIANWEN_IMAGE_TOOL_NAME = 'qwen_generate_image'
export const QIANWEN_VIDEO_TOOL_NAME = 'qwen_generate_video'

export type QianwenReasoningEffort = FullReasoningEffort
export const QIANWEN_REASONING_EFFORTS: readonly QianwenReasoningEffort[] = FULL_REASONING_EFFORTS
export const isQianwenReasoningEffort = isFullReasoningEffort

export type QianwenCacheTtl = SingleKeyCacheTtl
export const QIANWEN_CACHE_TTLS: readonly QianwenCacheTtl[] = SINGLE_KEY_CACHE_TTLS
export const isQianwenCacheTtl = isSingleKeyCacheTtl

export type QianwenImageDetail = SingleKeyImageDetail
export const QIANWEN_IMAGE_DETAILS: readonly QianwenImageDetail[] = SINGLE_KEY_IMAGE_DETAILS
export const isQianwenImageDetail = isSingleKeyImageDetail

export interface QianwenModelOption extends RichTokenPlanModelOption<QianwenReasoningEffort> {
  availability: 'personal-and-team' | 'team-only'
  automaticRouting: boolean
}

export interface QianwenSettingsUpdateDto extends RichCacheSettingsUpdateBase<QianwenReasoningEffort> {
  imageTools?: boolean
}
export interface QianwenCacheStatsDto extends ExtendedCacheStatsDto {}

export interface QianwenStatusDto extends RichCacheStatusBase<
  typeof QIANWEN_TOKEN_PLAN_PROVIDER_ID,
  QianwenModelOption,
  QianwenReasoningEffort
> {
  imageTools: boolean
}

export interface QianwenConnectionDto extends SingleKeyConnectionDto {}
