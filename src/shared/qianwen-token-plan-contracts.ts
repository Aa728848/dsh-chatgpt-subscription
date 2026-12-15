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

/** Models available to the plan-native media tools. Also the settings-page choices. */
export const QIANWEN_IMAGE_MODELS = [
  'qwen-image-3.0-pro',
  'qwen-image-2.0-pro',
  'qwen-image-2.0',
  'wan2.7-image',
  'wan2.7-image-pro',
] as const
export type QianwenImageModel = typeof QIANWEN_IMAGE_MODELS[number]
export const QIANWEN_DEFAULT_IMAGE_MODEL: QianwenImageModel = 'qwen-image-3.0-pro'
export function isQianwenImageModel(value: unknown): value is QianwenImageModel {
  return typeof value === 'string' && (QIANWEN_IMAGE_MODELS as readonly string[]).includes(value)
}

export const QIANWEN_VIDEO_MODELS = [
  'happyhorse-1.1-t2v',
  'happyhorse-1.1-i2v',
  'happyhorse-1.1-r2v',
  'wan3.0-video',
  'happywan',
] as const
export type QianwenVideoModel = typeof QIANWEN_VIDEO_MODELS[number]
export const QIANWEN_DEFAULT_VIDEO_MODEL: QianwenVideoModel = 'happyhorse-1.1-t2v'
export function isQianwenVideoModel(value: unknown): value is QianwenVideoModel {
  return typeof value === 'string' && (QIANWEN_VIDEO_MODELS as readonly string[]).includes(value)
}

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
  imageModel?: QianwenImageModel | null
  videoModel?: QianwenVideoModel | null
}
export interface QianwenCacheStatsDto extends ExtendedCacheStatsDto {}

export interface QianwenStatusDto extends RichCacheStatusBase<
  typeof QIANWEN_TOKEN_PLAN_PROVIDER_ID,
  QianwenModelOption,
  QianwenReasoningEffort
> {
  imageTools: boolean
  imageModel: QianwenImageModel | null
  videoModel: QianwenVideoModel | null
}

export interface QianwenConnectionDto extends SingleKeyConnectionDto {}
