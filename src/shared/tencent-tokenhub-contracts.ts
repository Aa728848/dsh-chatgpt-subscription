/** Public host/client contract for the Tencent TokenHub line. Secrets and signed control-plane payloads stay host-side. */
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

export const TENCENT_TOKENHUB_PROVIDER_ID = 'tencent-tokenhub'
export const TENCENT_TOKENHUB_PROVIDER_NAME = '腾讯 TokenHub（Token Plan）'
export const TENCENT_TOKENHUB_ROUTE_PREFIX = '/tencent-tokenhub/api'

/** Stored setting because CN and Global deployments serve distinct model tables and hosts. */
export type TokenHubDeployment = 'cn' | 'intl'
export const TOKENHUB_DEPLOYMENTS: readonly TokenHubDeployment[] = ['cn', 'intl']
export function isTokenHubDeployment(value: unknown): value is TokenHubDeployment {
  return value === 'cn' || value === 'intl'
}

export type TokenHubReasoningEffort = SwitchReasoningEffort
export const TOKENHUB_REASONING_EFFORTS: readonly TokenHubReasoningEffort[] = SWITCH_REASONING_EFFORTS
export const isTokenHubReasoningEffort = isSwitchReasoningEffort

export type TokenHubImageDetail = SingleKeyImageDetail
export const TOKENHUB_IMAGE_DETAILS: readonly TokenHubImageDetail[] = SINGLE_KEY_IMAGE_DETAILS
export const isTokenHubImageDetail = isSingleKeyImageDetail

export interface TokenHubModelOption extends TokenPlanModelOption<TokenHubReasoningEffort> {}

export interface TokenHubSettingsUpdateDto extends SingleKeySettingsUpdateBase<TokenHubReasoningEffort> {
  deployment?: TokenHubDeployment
}

export interface TokenHubCacheStatsDto extends SingleKeyCacheStatsDto {}
export interface TokenHubQuotaWindowDto extends SingleKeyQuotaWindowDto {}

export interface TokenHubQuotaDto extends SingleKeyQuotaBaseDto {
  deployment: TokenHubDeployment
  deploymentLabel: string
}

export interface TokenHubStatusDto extends SingleKeyStatusBase<
  typeof TENCENT_TOKENHUB_PROVIDER_ID,
  TokenHubModelOption,
  TokenHubReasoningEffort,
  TokenHubCacheStatsDto
> {
  /** Whether a SecretId/SecretKey pair is stored for reading control-plane quota windows. */
  secretKeyConfigured: boolean
  deployment: TokenHubDeployment
}

export interface TokenHubConnectionDto extends SingleKeyConnectionDto {}
