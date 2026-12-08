/** Public host/client contract for the Volcengine Ark line. Secrets and signed control-plane payloads stay host-side. */
import {
  isSingleKeyImageDetail,
  isSwitchReasoningEffort,
  SINGLE_KEY_IMAGE_DETAILS,
  SWITCH_REASONING_EFFORTS,
  type SingleKeyCacheStatsDto,
  type SingleKeyConnectionDto,
  type SingleKeyImageDetail,
  type SingleKeyQuotaBaseDto,
  type SingleKeyQuotaWindowDto,
  type SingleKeySettingsUpdateBase,
  type SingleKeyStatusBase,
  type SwitchReasoningEffort,
  type TokenPlanModelOption,
} from './single-key-contracts.ts'

export const VOLCENGINE_ARK_PROVIDER_ID = 'volcengine-ark'
export const VOLCENGINE_ARK_PROVIDER_NAME = '火山方舟（Ark 套餐）'
export const VOLCENGINE_ARK_ROUTE_PREFIX = '/volcengine-ark/api'

/** Each Ark plan uses separate endpoints and quota actions; keys are not interchangeable. */
export type ArkPlanId = 'coding' | 'agent'
export const ARK_PLAN_IDS: readonly ArkPlanId[] = ['coding', 'agent']
export function isArkPlanId(value: unknown): value is ArkPlanId {
  return value === 'coding' || value === 'agent'
}

export type ArkReasoningEffort = SwitchReasoningEffort
export const ARK_REASONING_EFFORTS: readonly ArkReasoningEffort[] = SWITCH_REASONING_EFFORTS
export const isArkReasoningEffort = isSwitchReasoningEffort

export type ArkImageDetail = SingleKeyImageDetail
export const ARK_IMAGE_DETAILS: readonly ArkImageDetail[] = SINGLE_KEY_IMAGE_DETAILS
export const isArkImageDetail = isSingleKeyImageDetail

export interface ArkModelOption extends TokenPlanModelOption<ArkReasoningEffort> {}

export interface ArkSettingsUpdateDto extends SingleKeySettingsUpdateBase<ArkReasoningEffort> {
  plan?: ArkPlanId
}

export interface ArkCacheStatsDto extends SingleKeyCacheStatsDto {}
export interface ArkQuotaWindowDto extends SingleKeyQuotaWindowDto {}

export interface ArkQuotaDto extends SingleKeyQuotaBaseDto {
  plan: ArkPlanId
  planLabel: string
}

export interface ArkStatusDto extends SingleKeyStatusBase<
  typeof VOLCENGINE_ARK_PROVIDER_ID,
  ArkModelOption,
  ArkReasoningEffort,
  ArkCacheStatsDto
> {
  /** Whether an AccessKey pair is stored for reading control-plane quota windows. */
  accessKeyConfigured: boolean
  plan: ArkPlanId
}

export interface ArkConnectionDto extends SingleKeyConnectionDto {}
