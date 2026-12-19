/** Public host/client contract for the Alibaba Token Plan line. Secrets and signed control-plane payloads stay host-side. */
import {
  FULL_REASONING_EFFORTS,
  isFullReasoningEffort,
  isSingleKeyImageDetail,
  SINGLE_KEY_IMAGE_DETAILS,
  type FullReasoningEffort,
  type SingleKeyCacheStatsDto,
  type SingleKeyConnectionDto,
  type SingleKeyImageDetail,
  type SingleKeyQuotaBaseDto,
  type SingleKeyQuotaWindowDto,
  type SingleKeySettingsUpdateBase,
  type SingleKeyStatusBase,
  type TokenPlanModelOption,
} from './single-key-contracts.ts'

export const ALIBABA_TOKEN_PLAN_PROVIDER_ID = 'alibaba-token-plan'
export const ALIBABA_TOKEN_PLAN_PROVIDER_NAME = '阿里云百炼（Token Plan）'
export const ALIBABA_TOKEN_PLAN_ROUTE_PREFIX = '/alibaba-token-plan/api'

/** Keys are bound to one regional deployment host and rejected by the other two. */
export type AtpDeploymentId = 'bailian' | 'alibaba' | 'qwencloud'
export const ATP_DEPLOYMENT_IDS: readonly AtpDeploymentId[] = ['bailian', 'alibaba', 'qwencloud']
export function isAtpDeploymentId(value: unknown): value is AtpDeploymentId {
  return value === 'bailian' || value === 'alibaba' || value === 'qwencloud'
}

export type AtpReasoningEffort = FullReasoningEffort
/** Picker choices: `minimal` is accepted by the API but only aliases a depth already listed. */
export const ATP_REASONING_EFFORTS: readonly AtpReasoningEffort[] = FULL_REASONING_EFFORTS.filter(effort => effort !== 'minimal')
export const isAtpReasoningEffort = isFullReasoningEffort

/** One API key is automatically matched to its plan; team-only rows are labelled, not filtered locally. */
export type AtpPlanAvailability = 'personal-and-team' | 'team-only'

export type AtpImageDetail = SingleKeyImageDetail
export const ATP_IMAGE_DETAILS: readonly AtpImageDetail[] = SINGLE_KEY_IMAGE_DETAILS
export const isAtpImageDetail = isSingleKeyImageDetail

export interface AtpModelOption extends TokenPlanModelOption<AtpReasoningEffort> {
  availability: AtpPlanAvailability
  /** Retained for old conversations and saved selections, excluded from a fresh default selection. */
  deprecated: boolean
}

export interface AtpSettingsUpdateDto extends SingleKeySettingsUpdateBase<AtpReasoningEffort> {
  /** Explicit prefix-cache markers; off unless enabled by the user. */
  explicitCache?: boolean
  deployment?: AtpDeploymentId
}

export interface AtpCacheStatsDto extends SingleKeyCacheStatsDto {}
export interface AtpQuotaWindowDto extends SingleKeyQuotaWindowDto {}

export interface AtpQuotaDto extends SingleKeyQuotaBaseDto {
  deployment: AtpDeploymentId
  deploymentLabel: string
}

export interface AtpStatusDto extends SingleKeyStatusBase<
  typeof ALIBABA_TOKEN_PLAN_PROVIDER_ID,
  AtpModelOption,
  AtpReasoningEffort,
  AtpCacheStatsDto
> {
  /** Whether an AccessKey pair is stored for reading control-plane quota windows. */
  accessKeyConfigured: boolean
  /** Whether this deployment exposes readable quota windows (Qwen Cloud does not). */
  quotaReadable: boolean
  deployment: AtpDeploymentId
  explicitCache: boolean
}

export interface AtpConnectionDto extends SingleKeyConnectionDto {}
