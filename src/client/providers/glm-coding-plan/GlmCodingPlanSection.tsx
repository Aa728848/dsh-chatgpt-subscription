/** Settings card for GLM (ZCode accounts); all state, effects and requests live in `useGlmCodingPlanSection.ts`. */
import React from 'react'
import type { GlmAccountSummaryDto, GlmModelOption, GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import { formatDate } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { OAuthPoolLineSection } from '../../common/OAuthPoolLineSection.tsx'
import { adoptReasonText, allowanceKindText, NS_GLM_CODING_PLAN, zh } from './locales.ts'
import { useGlmCodingPlanSection, type GlmCodingPlanSectionProps } from './useGlmCodingPlanSection.ts'

function regionLabel(region: GlmRegion, t: typeof zh): string {
  return region === 'cn' ? t.regionCn : t.regionIntl
}

export function GlmCodingPlanSection({ onModelChange }: GlmCodingPlanSectionProps = {}): React.JSX.Element {
  const view = useGlmCodingPlanSection({ onModelChange })
  const { status, region } = view.state
  const { quota, authenticated } = view.derived
  const t = useLineDict(NS_GLM_CODING_PLAN, zh)

  return (
    <OAuthPoolLineSection
      provider="glm-coding-plan"
      prefix="dshglm"
      labels={t}
      view={view}
      // Manual fallback accepts OAuth callback URLs or authorization codes rather than long-lived secrets.
      pasteInputType="text"
      selector={{
        label: t.region,
        hint: t.regionHint,
        value: region,
        activeLabel: regionLabel(region, t),
        options: [
          { value: 'cn', label: t.regionCn },
          { value: 'intl', label: t.regionIntl },
        ],
        onChange: (value) => view.actions.setRegion(value as GlmRegion),
      }}
      renderAccountDetails={(account: GlmAccountSummaryDto) => (
        <>
          <span>{t.region}: {regionLabel(account.region, t)}</span>
          {account.accountName ? <span>{account.accountName}</span> : null}
          {account.organizationId ? (
            <span className="dshglm-mono" title={account.organizationId}>{account.organizationId}</span>
          ) : null}
        </>
      )}
      formatAdoptResult={(result) => (result.adopted
        ? t.adoptAdopted.replace('{region}', regionLabel(result.region ?? region, t))
        : (result.reason === undefined
          ? t.adoptNoAttempt
          : `${adoptReasonText(result.reason, t)} ${t.adoptFallback}`))}
      modelsSlot={{
        mapItem: (model: GlmModelOption) => ({
          id: model.id,
          name: model.name,
          // Keep host-generated capability hints verbatim without client-side rewriting.
          hint: model.hint === '' ? undefined : model.hint,
          enabled: model.enabled,
        }),
      }}
      quotaSlot={{
        beforeScope: <p className="dsha-muted">{t.quotaDesc}</p>,
        // Render allowance outside the snapshot branch so free-trial accounts still show their source when no snapshot loads.
        beforeBody: authenticated ? (
          <>
            <div className="dsha-row">
              <span className="dsha-label">{t.quotaAllowance}</span>
              <span className="dsha-value">
                {allowanceKindText(status?.allowance ?? quota?.allowance, t)}
              </span>
            </div>
            <p className="dsha-muted">{t.quotaAllowanceHint}</p>
          </>
        ) : null,
        renderCard: (snap) => (
          <div className="dsha-quota-card">
            {/* Only show plan tier rows when upstream confirms a paid plan level so free trials are not mislabeled. */}
            {snap.planLevel !== null && snap.planLevel !== undefined && (
              <div className="dsha-quota-title">
                <strong>{snap.planName ?? t.quotaPlan}</strong>
                <span>{t.quotaPlanLevel}: {snap.planLevel}</span>
              </div>
            )}
            <div className="dsha-row">
              <span className="dsha-label">{t.quotaRenews}</span>
              <span className="dsha-value">{formatDate(snap.renewsAt)}</span>
            </div>
            <div className="dsha-row">
              <span className="dsha-label">{t.quotaReadAt}</span>
              <span className="dsha-value">{formatDate(snap.fetchedAt)}</span>
            </div>
            {snap.sources.length > 0 && (
              <div className="dsha-row">
                <span className="dsha-label">{t.quotaSources}</span>
                <span className="dsha-value dshglm-mono">{snap.sources.join(' · ')}</span>
              </div>
            )}
            {snap.windows.length === 0 && <div className="dsha-empty">{t.quotaEmpty}</div>}
          </div>
        ),
      }}
    />
  )
}
