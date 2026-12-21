import React from 'react'
import { DIA_REASONING_EFFORTS, type DiaQuotaWindow, type DiaReasoningEffort, type DiaStatusDto } from '../../../shared/dia-contracts.ts'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { formatCapacity } from '../../common/format.ts'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { DiaComposerQuota } from './DiaComposerQuota.tsx'
import { NS_DIA, zh, type DiaLocaleKey } from './locales.ts'
import { useDiaSection, type DiaSectionProps } from './useDiaSection.ts'

function safeWebUrl(raw: string): string | null {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

function formatTime(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString()
}

function validWindow(window: DiaQuotaWindow): boolean {
  return Number.isFinite(window.used) && Number.isFinite(window.limit) && window.limit > 0
}

const EFFORT_LABEL: Record<DiaReasoningEffort, DiaLocaleKey> = {
  low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}

function QuotaBlock({ status, labels }: { status: DiaStatusDto; labels: Record<DiaLocaleKey, string> }): React.JSX.Element {
  const quota = status.quota
  if (quota === null) return <div className="dsha-empty" role="status">{labels.quotaEmpty}</div>
  if (quota.error !== undefined && quota.error.trim() !== '') {
    return <div className="dsha-empty" role="status">{labels.quotaError.replace('{message}', quota.error.trim())}</div>
  }
  const windows = quota.windows.filter(validWindow)
  if (windows.length === 0) return <div className="dsha-empty" role="status">{labels.quotaNoWindows}</div>
  const updated = formatTime(quota.fetchedAt)
  return <>
    <div className="dshdia-meter-list">
      {windows.map((window, index) => {
        const usedPercent = window.used / window.limit * 100
        const width = Math.min(100, Math.max(0, usedPercent))
        const value = String(window.used) + ' / ' + String(window.limit)
          + (window.unit ? ' ' + window.unit : '')
          + (window.display ? ' · ' + window.display : '')
        return <div className="dshdia-meter-row" key={window.name + ':' + String(index)}>
          <div className="dshdia-meter-head">
            <span className="dshdia-meter-name">{window.name}</span>
            <span className="dshdia-meter-value">{value}</span>
          </div>
          <div
            className="dshdia-meter-track"
            role="progressbar"
            aria-label={window.name}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(width * 10) / 10}
            aria-valuetext={value}
          >
            <span className="dshdia-meter-fill" style={{ width: width + '%' }} />
          </div>
        </div>
      })}
    </div>
    {updated !== null && <p className="dshdia-meter-meta">{labels.quotaUpdated.replace('{time}', updated)}</p>}
  </>
}

export function DiaSection(props: DiaSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_DIA, zh)
  const view = useDiaSection(props)
  const { status, busy, loading } = view
  const authenticated = status?.authenticated === true
  const feedback = view.errorKey !== null ? t[view.errorKey] : view.error
  const noticeText = view.notice === null
    ? null
    : view.notice.text ?? (view.notice.key === undefined ? null : t[view.notice.key])
  const loginHref = view.loginFlow === null ? null : safeWebUrl(view.loginFlow.redirectUrl)
  const enabledModels = status === null ? [] : status.models.filter(model => model.enabled)
  const effortModels = enabledModels.filter(model => model.reasoning)
  const overrides = status?.contextWindowOverrides ?? {}
  const cooldownUntil = status?.cooldownUntil !== undefined && status.cooldownUntil > Date.now() ? status.cooldownUntil : null

  return <div className="dsha-page dshdia-page">
    <section className="dsha-group dshdia-section">
      <div className="dsha-grouphead">
        <h3>{t.title}</h3>
        <div className="dsha-actions dshdia-head-actions">
          <button type="button" className="dsha-btn" disabled={busy !== null || loading} onClick={() => void view.refreshStatus()}>
            {busy === 'status' ? t.refreshingStatus : t.refreshStatus}
          </button>
          {authenticated && <button type="button" className="dsha-btn" disabled={busy !== null || cooldownUntil !== null} onClick={() => void view.refreshQuota()}>
            {busy === 'quota' ? t.refreshingQuota : t.refreshQuota}
          </button>}
        </div>
      </div>
      <p className="dsha-muted dshdia-lead">{t.pageDesc}</p>

      {feedback !== null && <p className="dsha-notice dshdia-error" role="alert">{feedback}</p>}
      {cooldownUntil !== null && <p className="dsha-notice dshdia-error" role="alert">{t.riskCooldown.replace('{time}', formatTime(cooldownUntil) ?? '—')}</p>}
      {noticeText !== null && noticeText.trim() !== '' && <p className="dsha-notice dshdia-success" role="status">{noticeText}</p>}

      {loading && status === null ? <div className="dsha-empty">{t.loading}</div> : status === null ? <div className="dsha-empty">{t.noStatus}</div> : authenticated ? <>
        <div className="dsha-row">
          <span className="dsha-label">{t.emailLabel}</span>
          <span className="dsha-value">{status.email ?? '—'}</span>
        </div>
        <div className="dsha-row">
          <span className="dsha-label">{t.credentialStatus}</span>
          <span className="dsha-value">{t.maskedCredential}</span>
        </div>
        <div className="dsha-row">
          <span className="dsha-label">{t.serviceStatus}</span>
          <span className="dsha-value">{status.serving ? t.servingOn : t.servingOff}</span>
        </div>
        {status.conflict !== null && status.conflict.trim() !== '' && <p className="dsha-notice dshdia-error" role="note">{t.routeConflict.replace('{detail}', status.conflict)}</p>}
        <div className="dsha-pref-row">
          <div><strong>{t.enabled}</strong></div>
          <input
            type="checkbox"
            role="switch"
            className="dsha-switch"
            aria-label={t.enabled}
            checked={status.enabled}
            disabled={busy !== null}
            onChange={event => { void view.setEnabled(event.currentTarget.checked) }}
          />
        </div>

        <div className="dshdia-block">
          <div className="dshdia-subhead">
            <strong>{t.models}</strong>
            {view.modelsDirty && <span className="dshdia-dirty">{t.modelsDirty}</span>}
          </div>
          <ModelChecklist
            items={status.models.map(model => ({
              id: model.id,
              name: model.name,
              enabled: view.selectedModelIds.includes(model.id),
            }))}
            busy={busy !== null}
            onToggle={view.toggleModel}
            onToggleAll={view.toggleAllModels}
            onToggleGroup={view.toggleGroupModels}
            groupByVendor
            labels={{
              selectAll: t.selectAll,
              clearAll: t.clearAll,
              countTemplate: t.modelCount,
              list: t.modelList,
              allGroups: t.allGroups,
              enabledGroup: t.enabledGroup,
              searchPlaceholder: t.searchPlaceholder,
              noMatches: t.noMatches,
              groupsNav: t.groupsNav,
            }}
          />
          <div className="dsha-actions dshdia-block-actions">
            <button type="button" className="dsha-btn dsha-btn-primary" disabled={busy !== null || !view.modelsDirty} onClick={() => void view.saveModels()}>
              {busy === 'models' ? t.savingModels : t.saveModels}
            </button>
          </div>
        </div>

        {effortModels.length > 0 && <div className="dshdia-block">
          <div className="dshdia-subhead"><strong>{t.defaultEffort}</strong></div>
          <p className="dsha-muted">{t.defaultEffortHint}</p>
          <select
            className="dsha-select"
            aria-label={t.defaultEffort}
            value={status.defaultReasoningEffort ?? ''}
            disabled={busy !== null}
            onChange={event => { void view.setDefaultEffort((event.currentTarget.value || null) as DiaReasoningEffort | null) }}
          >
            <option value="">{t.effortDefault}</option>
            {DIA_REASONING_EFFORTS.map(effort => <option key={effort} value={effort}>{t[EFFORT_LABEL[effort]]}</option>)}
          </select>
        </div>}

        <div className="dshdia-block">
          <div className="dshdia-subhead"><strong>{t.contextSection}</strong></div>
          <p className="dsha-muted">{t.contextHint}</p>
          <ContextWindowEditor
            rows={enabledModels.map(model => ({
              id: model.id,
              name: model.name,
              draft: view.contextDrafts[model.id] ?? formatCapacity(model.contextWindow),
              inputLabel: model.name + ' ' + t.contextInput,
              hasOverride: overrides[model.id] !== undefined,
              saving: busy === 'context',
            }))}
            labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }}
            busy={busy !== null}
            overrideCount={Object.keys(overrides).length}
            onDraftChange={view.setContextDraft}
            onCommit={id => { void view.saveContextWindow(id) }}
            onReset={id => { void view.resetContextWindow(id) }}
            onResetAll={() => { void view.resetAllContextWindows() }}
          />
        </div>

        <div className="dshdia-block">
          <div className="dshdia-subhead">
            <strong>{t.quotaSection}</strong>
            {status.quota?.plan && <span className="dshdia-plan">{t.quotaPlan.replace('{plan}', status.quota.plan)}</span>}
          </div>
          <QuotaBlock status={status} labels={t} />
        </div>

        <div className="dsha-actions dshdia-block-actions">
          <button type="button" className="dsha-btn" disabled={busy !== null || cooldownUntil !== null} onClick={() => void view.testConnection()}>
            {busy === 'connection' ? t.testingConnection : t.testConnection}
          </button>
          <button type="button" className="dsha-btn" disabled={busy !== null} onClick={() => void view.logout()}>
            {busy === 'logout' ? t.loggingOut : t.logout}
          </button>
        </div>
        {view.connection?.ok === true && <p className="dshdia-connection">
          {view.connection.message.trim() !== '' ? view.connection.message : t.connectionOk}
          {view.connection.model ? ' · ' + view.connection.model : ''}
        </p>}
      </> : <div className="dshdia-login">
        <div className="dshdia-field">
          <label htmlFor="dshdia-email">{t.emailLabel}</label>
          <div className="dshdia-key-row">
            <input
              id="dshdia-email"
              className="dshdia-input"
              type="email"
              autoComplete="email"
              spellCheck={false}
              placeholder={t.emailPlaceholder}
              value={view.email}
              disabled={busy !== null}
              onChange={event => view.setEmail(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                if (busy === null) void view.beginLogin()
              }}
            />
            <button type="button" className="dsha-btn dsha-btn-primary" disabled={busy !== null} onClick={() => void view.beginLogin()}>
              {busy === 'login-begin' ? t.beginningLogin : t.beginLogin}
            </button>
          </div>
        </div>
        {view.loginFlow !== null && <div className="dshdia-login-step">
          <div className="dshdia-link-row">
            {loginHref !== null
              ? <a href={loginHref} target="_blank" rel="noopener noreferrer">{t.openAtlassian}</a>
              : <span>{t.loginLinkUnavailable}</span>}
          </div>
          <div className="dshdia-field">
            <label htmlFor="dshdia-callback">{t.callbackLabel}</label>
            <textarea
              id="dshdia-callback"
              className="dshdia-input dshdia-callback"
              rows={3}
              spellCheck={false}
              placeholder={t.callbackPlaceholder}
              value={view.loginInput}
              disabled={busy !== null}
              onChange={event => view.setLoginInput(event.currentTarget.value)}
            />
          </div>
          <div className="dsha-actions dshdia-block-actions">
            <button type="button" className="dsha-btn dsha-btn-primary" disabled={busy !== null} onClick={() => void view.completeLogin()}>
              {busy === 'login-complete' ? t.completingLogin : t.completeLogin}
            </button>
          </div>
        </div>}
      </div>}

      <details className="dshdia-details">
        <summary>{t.riskSummary}</summary>
        <p>{t.riskAccount}</p>
        <p>{t.riskBan}</p>
        <p>{t.riskNoRetry}</p>
        <p>{t.riskToken}</p>
        <p>{t.riskCache}</p>
        <p>{t.riskQuota}</p>
      </details>
    </section>
  </div>
}

export { DiaComposerQuota }
