/** GLM（ZCode 账号）设置卡片的状态、副作用与动作。 */
import {
  isGlmRegion,
  type GlmAccountSummaryDto,
  type GlmAdoptResultDto,
  type GlmConnectionDto,
  type GlmLoginFlowStatus,
  type GlmModelOption,
  type GlmQuotaSnapshotDto,
  type GlmRegion,
  type GlmStatusDto,
} from '../../../shared/glm-coding-plan-contracts.ts'
import {
  pickAccountPoolLabels,
  useOAuthPoolSection,
  type OAuthPoolAccountAction,
  type OAuthPoolActionsBase,
  type OAuthPoolDerivedBase,
  type OAuthPoolStateBase,
} from '../../common/useOAuthPoolSection.ts'
import * as api from './api.ts'
import { zh } from './locales.ts'

export type Translate = (key: keyof typeof zh) => string
export const fallbackTranslate: Translate = (key) => zh[key]

/** Enriches frozen `PoolAccountSummaryDto` rows with GLM region/org fields, defaulting missing region to active region. */
function glmAccounts(status: GlmStatusDto | null): GlmAccountSummaryDto[] {
  const fallback = status?.region ?? 'cn'
  type Extra = Partial<Pick<GlmAccountSummaryDto, 'region' | 'organizationId' | 'accountName'>>
  return (status?.accounts ?? []).map((account) => {
    const extra = account as typeof account & Extra
    return {
      ...account,
      region: isGlmRegion(extra.region) ? extra.region : fallback,
      ...(extra.organizationId === undefined ? {} : { organizationId: extra.organizationId }),
      ...(extra.accountName === undefined ? {} : { accountName: extra.accountName }),
    }
  })
}

export interface GlmCodingPlanSectionProps { onModelChange?: () => void }
export type GlmAccountAction = OAuthPoolAccountAction

export interface GlmCodingPlanSectionView {
  state: OAuthPoolStateBase<GlmStatusDto, GlmConnectionDto, GlmAdoptResultDto> & { region: GlmRegion }
  derived: OAuthPoolDerivedBase<GlmAccountSummaryDto, GlmModelOption, GlmLoginFlowStatus, GlmQuotaSnapshotDto>
  actions: OAuthPoolActionsBase<GlmRegion> & { setRegion(region: GlmRegion): void }
}

export function useGlmCodingPlanSection({ onModelChange }: GlmCodingPlanSectionProps = {}): GlmCodingPlanSectionView {
  const t: Translate = fallbackTranslate
  const pool = useOAuthPoolSection<
    GlmStatusDto, GlmModelOption, GlmLoginFlowStatus, GlmQuotaSnapshotDto,
    GlmConnectionDto, GlmAdoptResultDto, GlmRegion
  >({
    api,
    initialSelector: 'cn',
    readSelector: (next) => next.region,
    loginBody: (region) => ({ region }),
    cancelBody: (region) => ({ region }),
    pasteBody: (region, code) => ({ region, code }),
    adoptBody: (region) => ({ region }),
    onModelChange,
    messages: { loginError: t('loginError'), manualPasteEmpty: t('manualPasteEmpty'), invalidCapacity: t('invalidCapacity') },
  })

  return {
    state: { ...pool.state, region: pool.selector },
    derived: { ...pool.derived, accounts: glmAccounts(pool.state.status), poolLabels: pickAccountPoolLabels(t) },
    actions: { ...pool.actions, setRegion: pool.setSelector },
  }
}
