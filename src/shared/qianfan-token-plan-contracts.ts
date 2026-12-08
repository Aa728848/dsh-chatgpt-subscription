/** Public host/client contract for the Baidu Qianfan Token Plan line. The plan key stays host-side. */
import {
  isSingleKeyImageDetail,
  SINGLE_KEY_IMAGE_DETAILS,
  type SingleKeyCacheStatsDto,
  type SingleKeyConnectionDto,
  type SingleKeyImageDetail,
  type SingleKeySettingsUpdateBase,
  type SingleKeyStatusBase,
  type TokenPlanModelOption,
} from './single-key-contracts.ts'

export const QIANFAN_TOKEN_PLAN_PROVIDER_ID = 'qianfan-token-plan'
export const QIANFAN_TOKEN_PLAN_PROVIDER_NAME = '千帆 Token Plan（百度）'
export const QIANFAN_TOKEN_PLAN_ROUTE_PREFIX = '/qianfan-token-plan/api'

/** Each Qianfan plan has isolated endpoints; a key bought for one is refused by the other. */
export type QianfanDeploymentId = 'personal' | 'team'
export const QIANFAN_DEPLOYMENT_IDS: readonly QianfanDeploymentId[] = ['personal', 'team']
export function isQianfanDeploymentId(value: unknown): value is QianfanDeploymentId {
  return value === 'personal' || value === 'team'
}

export type QianfanReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max'
export const QIANFAN_REASONING_EFFORTS: readonly QianfanReasoningEffort[] = ['none', 'low', 'medium', 'high', 'max']
export function isQianfanReasoningEffort(value: unknown): value is QianfanReasoningEffort {
  return value === 'none' || value === 'low' || value === 'medium' || value === 'high' || value === 'max'
}

export type QianfanImageDetail = SingleKeyImageDetail
export const QIANFAN_IMAGE_DETAILS: readonly QianfanImageDetail[] = SINGLE_KEY_IMAGE_DETAILS
export const isQianfanImageDetail = isSingleKeyImageDetail

export interface QianfanModelOption extends TokenPlanModelOption<QianfanReasoningEffort> {}

export interface QianfanSettingsUpdateDto extends SingleKeySettingsUpdateBase<QianfanReasoningEffort> {
  deployment?: QianfanDeploymentId
}

export interface QianfanCacheStatsDto extends SingleKeyCacheStatsDto {}

export interface QianfanStatusDto extends SingleKeyStatusBase<
  typeof QIANFAN_TOKEN_PLAN_PROVIDER_ID,
  QianfanModelOption,
  QianfanReasoningEffort,
  QianfanCacheStatsDto
> {
  deployment: QianfanDeploymentId
  /** Always false: Qianfan exposes plan usage only to console sessions, not plan keys. */
  quotaSupported: false
}

export interface QianfanConnectionDto extends SingleKeyConnectionDto {}
