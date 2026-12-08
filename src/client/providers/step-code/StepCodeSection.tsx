/** Settings card for Step Code; all state, effects and requests live in `useStepCodeSection.ts`. */
import React from 'react'
import {
  STEP_CODE_CACHE_READ_FIELD_ORDER,
  STEP_CODE_PROFILES,
  isStepCodeProfile,
  isStepCodeReasoningEffort,
  stepCodeRegionOf,
  type StepCodeProfile,
  type StepCodeQuotaSnapshotDto,
  type StepCodeQuotaWindow,
} from '../../../shared/step-code-contracts.ts'
import { formatDate } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { OAuthMoreNotes, OAuthPoolLineSection, percentText, tokenText } from '../../common/OAuthPoolLineSection.tsx'
import {
  adoptReasonText,
  campaignStateText,
  NS_STEP_CODE,
  profileText,
  quotaCredentialSourceText,
  quotaKindText,
  quotaWindowKeyText,
  zh,
  type StepCodeLocaleKey,
} from './locales.ts'
import { CACHE_WRITE_NOTE, useStepCodeSection, type StepCodeSectionProps } from './useStepCodeSection.ts'

function regionLabel(profile: StepCodeProfile, t: Record<StepCodeLocaleKey, string>): string {
  return stepCodeRegionOf(profile) === 'cn' ? t.regionCn : t.regionIntl
}

function levelFor(usedPercent: number): 'normal' | 'warning' | 'danger' {
  return usedPercent >= 95 ? 'danger' : usedPercent >= 80 ? 'warning' : 'normal'
}

function quotaMachineFactsText(quota: StepCodeQuotaSnapshotDto | null, t: Record<StepCodeLocaleKey, string>): string | null {
  if (quota === null) return null
  const parts = [
    quota.planFamily !== null ? `${t.quotaPlanFamily}: ${quota.planFamily}` : null,
    quota.sources.length > 0 ? `${t.quotaSources}: ${quota.sources.join(' · ')}` : null,
  ].filter((part): part is string => part !== null)
  return parts.length === 0 ? null : parts.join(' · ')
}

function quotaWindowRow(window: StepCodeQuotaWindow, index: number, t: Record<StepCodeLocaleKey, string>): React.JSX.Element {
  const name = quotaWindowKeyText(window.key, t)
  const measured = window.usedPercent !== null && Number.isFinite(window.usedPercent)
  const used = measured && window.usedPercent !== null ? Math.max(0, Math.min(100, window.usedPercent)) : 0
  return (
    <div className="dshsc-quota-row" key={`${window.key}:${index}`} data-level={measured ? levelFor(used) : 'normal'}>
      <span className="dshsc-quota-name" title={window.key}>{name}</span>
      {measured ? (
        <span className="dshsc-quota-track" role="progressbar" aria-label={`${name}: ${percentText(used / 100)} ${t.quotaUsed}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}>
          <span style={{ width: `${used}%` }} />
        </span>
      ) : (
        <span className="dshsc-quota-value">{t.quotaUsedUnknown}</span>
      )}
      <span className="dshsc-quota-value">{measured ? percentText(used / 100) : t.quotaUsedUnknown}</span>
      <span className="dshsc-quota-meta">
        {window.resetsAt !== null && window.resetsAt > 0 ? `${t.quotaResets} ${formatDate(window.resetsAt)}` : t.quotaNoReset}
      </span>
    </div>
  )
}

export function StepCodeSection({ onModelChange }: StepCodeSectionProps = {}): React.JSX.Element {
  const view = useStepCodeSection({ onModelChange })
  const { status, busy, profile, quotaAccount, quotaPassword, quotaToken } = view.state
  const { quota, cache, quotaCredential, campaign } = view.derived
  const { actions } = view
  const t = useLineDict(NS_STEP_CODE, zh)

  return (
    <OAuthPoolLineSection
      provider="step-code"
      prefix="dshsc"
      labels={t}
      view={view}
      selector={{
        label: t.profile,
        hint: t.profileHint,
        value: profile,
        activeLabel: profileText(profile, t),
        options: STEP_CODE_PROFILES.map((value) => ({ value, label: profileText(value, t) })),
        onChange: (value) => { if (isStepCodeProfile(value)) actions.setProfile(value) },
        extra: (
          <div className="dsha-row">
            <span className="dsha-label">{t.region}</span>
            <span className="dsha-value">{regionLabel(profile, t)}</span>
          </div>
        ),
        notes: [t.profileHintExtra, t.regionHint],
      }}
      renderAccountDetails={(account) => (
        <>
          <span>{t.profile}: {profileText(account.profile, t)}</span>
          <span>{t.region}: {account.region === 'cn' ? t.regionCn : t.regionIntl}</span>
          {account.accountName ? <span>{account.accountName}</span> : null}
        </>
      )}
      formatAdoptResult={(result) => (
        result.adopted
          ? t.adoptAdopted.replace('{profile}', profileText(result.profile ?? profile, t))
          : (result.reason === undefined ? t.adoptNoAttempt : `${adoptReasonText(result.reason, t)} ${t.adoptFallback}`)
      )}
      cacheSlot={{
        inCardExtra: cache === null ? undefined : (
          <>
            <div className="dsha-row">
              <span className="dsha-label">{t.cacheWriteNote}</span>
              <span className="dsha-value">
                {t.cacheWriteNoteValue}: {tokenText(cache.cacheWriteTokens)}{' · '}<span className="dshsc-mono">{CACHE_WRITE_NOTE}</span>
              </span>
            </div>
            <p className="dsha-muted">{t.cacheWriteNoteHint}</p>
          </>
        ),
        afterCardExtra: (
          <>
            {status?.cacheHint !== undefined && (
              <p className="dsha-muted" data-dsh-part="step-cache-hint">
                {t.cacheExpiredHint.replace('{minutes}', String(Math.floor(status.cacheHint.idleMs / 60_000)))}
              </p>
            )}
            <div className="dsha-pref-row">
              <div>
                <strong>{t.cacheRequestParams}</strong>
                <p className="dsha-muted">{status?.cacheRequestParams === true ? t.cacheRequestParamsOnHint : t.cacheRequestParamsHint}</p>
              </div>
              <label className="dsha-label">
                <input type="checkbox" role="switch" className="dsha-switch" aria-label={t.cacheRequestParams} checked={status?.cacheRequestParams === true} disabled={busy !== null} onChange={(e) => void actions.setCacheRequestParams(e.currentTarget.checked)} />
              </label>
            </div>
          </>
        ),
        notes: [t.cacheDesc, `${t.cacheFieldOrder}: ${STEP_CODE_CACHE_READ_FIELD_ORDER.join(' → ')}`, t.cachePricingNote, t.cacheRequestParamsNote],
      }}
      modelsSlot={{
        mapItem: (model) => ({ id: model.id, name: model.name, enabled: model.enabled }),
      }}
      onChangeEffort={(value) => { void actions.setDefaultReasoningEffort(isStepCodeReasoningEffort(value) ? value : null) }}
      quotaSlot={{
        notes: [t.quotaDesc, t.quotaWindowNames, t.quotaKindHint, quotaMachineFactsText(quota, t)],
        renderCard: (snap) => (
          <div className="dsha-quota-card">
            <div className="dsha-quota-title">
              <strong>{snap.planName !== null && snap.planName !== '' ? snap.planName : t.quotaPlan}</strong>
              <span>{quotaKindText(snap.kind, t)}</span>
            </div>
            <div className="dshsc-fact-grid">
              <div className="dshsc-fact"><span>{t.quotaRenews}</span><span>{formatDate(snap.renewsAt)}</span></div>
              <div className="dshsc-fact"><span>{t.quotaReadAt}</span><span>{formatDate(snap.fetchedAt)}</span></div>
              <div className="dshsc-fact"><span>{t.quotaRegion}</span><span>{snap.region === 'cn' ? t.regionCn : t.regionIntl}</span></div>
              {typeof snap.resetCards === 'number' && (
                <div className="dshsc-fact"><span>{t.quotaResetCards}</span><span>{t.quotaResetCardsValue.replace('{count}', String(snap.resetCards))}</span></div>
              )}
            </div>
            {typeof snap.resetCards === 'number' && <p className="dsha-muted">{t.quotaResetCardsNote}</p>}
            {snap.kind === 'windowed' && (snap.windows.length > 0
              ? <div className="dshsc-quota-list">{snap.windows.map((w, i) => quotaWindowRow(w, i, t))}</div>
              : <div className="dsha-empty">{t.quotaEmpty}</div>)}
            {snap.kind === 'credit' && (snap.creditBuckets.length > 0
              ? (
                <div className="dshsc-quota-list">
                  {snap.creditBuckets.map((bucket, index) => (
                    <div className="dshsc-bucket" key={`bucket:${index}`}>
                      <span className="dsha-label">{`${t.quotaWindowCredit} #${index + 1}`}</span>
                      <span className="dsha-value">{t.quotaBucketRemaining}: {tokenText(bucket.remaining)} / {tokenText(bucket.total)}</span>
                      {bucket.expiresAt !== null && <span className="dshsc-quota-meta">{t.quotaBucketExpires}: {formatDate(bucket.expiresAt)}</span>}
                      {bucket.resetsAt !== null && <span className="dshsc-quota-meta">{t.quotaBucketResets}: {formatDate(bucket.resetsAt)}</span>}
                    </div>
                  ))}
                </div>
              )
              : <div className="dsha-empty">{t.quotaEmpty}</div>)}
            {snap.kind === 'unknown' && <div className="dsha-empty">{quotaKindText('unknown', t)}</div>}
          </div>
        ),
      }}
      afterQuota={
        <>
          <section className="dsha-group">
            <div className="dsha-grouphead">
              <h3>{t.campaignSection}</h3>
              <button className="dsha-btn" disabled={busy !== null || campaign === null} onClick={() => void actions.checkCampaign()}>
                {busy === 'campaign-check' ? t.campaignChecking : t.campaignCheck}
              </button>
            </div>
            <p className="dsha-muted">{t.campaignDesc}</p>
            <div className="dsha-pref-row">
              <div>
                <strong>{t.campaignAutoClaim}</strong>
                <p className="dsha-muted">{campaign?.enabled === true ? t.campaignAutoClaimOnHint : t.campaignAutoClaimHint}</p>
              </div>
              <label className="dsha-label">
                <input type="checkbox" role="switch" className="dsha-switch" aria-label={t.campaignAutoClaim} checked={campaign?.enabled === true} disabled={busy !== null || campaign === null} onChange={(e) => void actions.setAutoClaimCampaigns(e.currentTarget.checked)} />
              </label>
            </div>
            <div className="dsha-row"><span className="dsha-label">{t.campaignError}</span><span className="dsha-value">{campaignStateText(campaign?.state ?? 'unavailable', t)}</span></div>
            {campaign?.checkedAt != null && <div className="dsha-row"><span className="dsha-label">{t.campaignCheckedAt}</span><span className="dsha-value">{formatDate(campaign.checkedAt)}</span></div>}
            {campaign?.lastAttemptAt != null && <div className="dsha-row"><span className="dsha-label">{t.campaignLastAttemptAt}</span><span className="dsha-value">{formatDate(campaign.lastAttemptAt)}</span></div>}
            {campaign?.retryAfterSeconds != null && <p className="dsha-notice">{t.campaignRetryAfter.replace('{seconds}', String(campaign.retryAfterSeconds))}</p>}
            {campaign?.error != null && campaign.error !== '' && <p className="dsha-notice">{campaign.error}</p>}
            {campaign?.verifyUrl != null && (
              <div className="dsha-actions">
                <a className="dsha-btn" href={campaign.verifyUrl} target="_blank" rel="noreferrer">{t.campaignVerify}</a>
              </div>
            )}
            <OAuthMoreNotes prefix="dshsc" summary={t.moreNotes} paragraphs={[t.campaignScope]} />
          </section>

          <section className="dsha-group">
            <div className="dsha-grouphead"><h3>{t.quotaCredentialSection}</h3></div>
            {quotaCredential === null || quotaCredential.hasCredential !== true ? (
              <div className="dsha-empty">{t.quotaCredentialNone}</div>
            ) : (
              <>
                <div className="dsha-row"><span className="dsha-label">{t.quotaCredentialSource}</span><span className="dsha-value">{quotaCredentialSourceText(quotaCredential.source, t)}</span></div>
                {quotaCredential.account != null && quotaCredential.account !== '' && (
                  <div className="dsha-row"><span className="dsha-label">{t.quotaCredentialAccount}</span><span className="dsha-value">{quotaCredential.account}</span></div>
                )}
                {quotaCredential.expiresAt != null && (
                  <div className="dsha-row"><span className="dsha-label">{t.quotaCredentialExpires}</span><span className="dsha-value">{formatDate(quotaCredential.expiresAt)}</span></div>
                )}
                {quotaCredential.error != null && quotaCredential.error !== '' && (
                  <div className="dsha-notice">{`${t.quotaCredentialError}: ${quotaCredential.error}`}</div>
                )}
                <div className="dsha-actions">
                  <button className="dsha-btn" disabled={busy !== null} onClick={() => void actions.clearQuotaCredential()}>
                    {busy === 'quota-credential:clear' ? t.quotaCredentialClearing : t.quotaCredentialClear}
                  </button>
                </div>
              </>
            )}

            <div className="dshsc-cred-block">
              <strong className="dshsc-cred-title">{t.quotaCredentialPasswordSection}</strong>
              <div className="dshsc-cred-grid">
                <input type="text" className="dsha-select" aria-label={t.quotaCredentialAccount} placeholder={t.quotaCredentialAccountPlaceholder} value={quotaAccount} disabled={busy !== null} autoComplete="off" onChange={(e) => actions.setQuotaAccount(e.currentTarget.value)} />
                <input type="password" className="dsha-select" aria-label={t.quotaCredentialPasswordPlaceholder} placeholder={t.quotaCredentialPasswordPlaceholder} value={quotaPassword} disabled={busy !== null} autoComplete="new-password" onChange={(e) => actions.setQuotaPassword(e.currentTarget.value)} />
                <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || quotaAccount.trim() === '' || quotaPassword === ''} onClick={() => void actions.submitQuotaPassword()}>
                  {busy === 'quota-credential:password' ? t.quotaCredentialPasswordSubmitting : t.quotaCredentialPasswordSubmit}
                </button>
              </div>
            </div>

            <div className="dshsc-cred-block">
              <strong className="dshsc-cred-title">{t.quotaCredentialManualSection}</strong>
              <div className="dshsc-cred-grid dshsc-cred-grid-narrow">
                <input type="password" className="dsha-select" aria-label={t.quotaCredentialTokenPlaceholder} placeholder={t.quotaCredentialTokenPlaceholder} value={quotaToken} disabled={busy !== null} autoComplete="off" onChange={(e) => actions.setQuotaToken(e.currentTarget.value)} />
                <button className="dsha-btn" disabled={busy !== null || quotaToken === ''} onClick={() => void actions.submitQuotaToken()}>
                  {busy === 'quota-credential:manual' ? t.quotaCredentialTokenSubmitting : t.quotaCredentialTokenSubmit}
                </button>
              </div>
            </div>

            <p className="dsha-muted">{t.quotaCredentialFoot}</p>
          </section>
        </>
      }
    />
  )
}
