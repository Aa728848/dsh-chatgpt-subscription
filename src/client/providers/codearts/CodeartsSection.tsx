import React from 'react'
import type { CodeartsAccountSummaryDto, CodeartsModelOption } from '../../../shared/codearts-contracts.ts'
import { AccountPoolSection } from '../../common/AccountPoolSection.tsx'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { formatCapacity, formatDate } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_CODEARTS, zh } from './locales.ts'
import { useCodeartsSection, type CodeartsSectionProps } from './useCodeartsSection.ts'

function modelMeta(model: CodeartsModelOption, benefitLabel: string): string | undefined {
  if (model.ratio !== null && model.ratio !== '') return model.ratio
  return model.benefit ? benefitLabel : undefined
}

export function CodeartsSection({ onModelChange }: CodeartsSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_CODEARTS, zh)
  const { state, derived, actions } = useCodeartsSection({ onModelChange })
  const { status, loading, busy, error, connection, callbackUrl, contextDrafts, savingModel } = state
  const { accounts, models, contextModels, overrideCount, login, authenticated, poolLabels } = derived
  const {
    login: startLogin, cancelLogin, setCallbackUrl, submitCallback, accountAction, setStrategy,
    toggleModel, setAllModels, setModelGroup, saveContextWindow, resetContextWindow, resetAllContextWindows,
    updateContextDraft, refreshQuota, refreshCatalog, testConnection,
  } = actions

  if (loading) return <div className="dsha-page"><div className="dsha-empty">{t.loading}</div></div>

  const diagnostics = [
    status?.quotaError !== undefined && status.quotaError !== '' ? `${t.quotaErrorLabel}: ${status.quotaError}` : null,
    status?.catalogError !== undefined && status.catalogError !== '' ? `${t.catalogErrorLabel}: ${status.catalogError}` : null,
  ].filter((line): line is string => line !== null)

  return <div className="dsha-page">
    <p className="dsha-muted">{t.pageDesc}</p>

    <AccountPoolSection<CodeartsAccountSummaryDto>
      accounts={accounts}
      activeAccountId={status?.activeAccountId}
      rotationStrategy={status?.rotationStrategy ?? 'sequential'}
      labels={poolLabels}
      busy={busy}
      showQuota
      onLogin={() => void startLogin()}
      onSetPrimary={(accountId) => void accountAction('set-primary', accountId)}
      onDelete={(accountId) => void accountAction('delete', accountId)}
      onClearCooldown={(accountId) => void accountAction('clear-cooldown', accountId)}
      onRelogin={(accountId) => void accountAction('relogin', accountId)}
      onSetStrategy={(strategy) => void setStrategy(strategy)}
      renderLoginActions={() => (
        <button className="dsha-btn dsha-btn-primary" disabled={busy !== null} onClick={() => void startLogin()}>
          {busy === 'login:start' ? t.signingIn : t.addAccount}
        </button>
      )}
      renderDetails={(account) => <>
        {account.userName !== undefined && account.userName !== '' ? <span>{account.userName}</span> : null}
        {account.domainId !== undefined && account.domainId !== '' ? <span className="dshcodearts-mono">{account.domainId}</span> : null}
        {account.planName !== undefined && account.planName !== '' ? <span>{account.planName}</span> : null}
      </>}
    >
      {login !== null && login.status !== 'idle' && <div className="dshcodearts-flow">
        {login.status === 'pending' && <>
          <p className="dsha-muted">{t.loginPending}</p>
          {login.authorizeUrl !== undefined && login.authorizeUrl !== '' && <>
            <span className="dsha-label">{t.authorizeUrl}</span>
            <code className="dshcodearts-flow-url">{login.authorizeUrl}</code>
            <div className="dsha-actions">
              <a className="dsha-btn" href={login.authorizeUrl} target="_blank" rel="noreferrer noopener">{t.openAuthorizeUrl}</a>
            </div>
          </>}
          {login.expiresAt !== undefined && <p className="dsha-muted">{t.loginExpiresAt.replace('{time}', formatDate(login.expiresAt))}</p>}
          <div className="dsha-actions">
            <button className="dsha-btn" disabled={busy !== null} onClick={() => void cancelLogin()}>
              {busy === 'login:cancel' ? t.cancelLoginBusy : t.cancelLogin}
            </button>
          </div>
          <details className="dshcodearts-callback">
            <summary>{t.manualCallback}</summary>
            <p className="dsha-muted">{t.manualCallbackHint}</p>
            <div className="dshcodearts-callback-row">
              <input
                type="text"
                aria-label={t.manualCallback}
                placeholder={t.manualCallbackPlaceholder}
                value={callbackUrl}
                disabled={busy !== null}
                onChange={(event) => setCallbackUrl(event.currentTarget.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') void submitCallback() }}
              />
              <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || callbackUrl.trim() === ''} onClick={() => void submitCallback()}>
                {busy === 'login:callback' ? t.manualCallbackSubmitting : t.manualCallbackSubmit}
              </button>
            </div>
          </details>
        </>}

        {login.status === 'complete' && (authenticated
          ? <>
              <p className="dsha-notice">{t.loginComplete}{login.userName !== undefined && login.userName !== '' ? ` ${login.userName}` : ''}</p>
              {login.completedAt !== undefined && <p className="dsha-muted">{t.loginCompletedAt.replace('{time}', formatDate(login.completedAt))}</p>}
            </>
          : <p className="dsha-muted">{t.loginCompleteNoAccount}</p>)}

        {login.status === 'error' && <div className="dsha-error">
          <div>{login.error !== undefined && login.error !== '' ? `${t.loginError} ${login.error}` : t.loginError}</div>
          <div>{login.retryable === true ? t.loginRetryable : t.loginNotRetryable}</div>
        </div>}
      </div>}
      <div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || !authenticated} onClick={() => void refreshQuota()}>
          {busy === 'quota' ? t.quotaRefreshing : t.quotaRefresh}
        </button>
      </div>
    </AccountPoolSection>

    {diagnostics.length > 0 && <p className="dsha-muted dshcodearts-diagnostics">{t.diagnostics}: {diagnostics.join(' · ')}</p>}

    <section className="dsha-group">
      <div className="dsha-grouphead">
        <h3>{t.modelsSection}</h3>
        <button className="dsha-btn" disabled={busy !== null} onClick={() => void refreshCatalog()}>
          {busy === 'catalog' ? t.refreshingCatalog : t.refreshCatalog}
        </button>
      </div>
      <p className="dsha-muted">{t.modelsHint}</p>
      {models.length === 0
        ? <div className="dsha-empty">{t.modelsUnavailable}</div>
        : <ModelChecklist
            items={models.map((model) => ({
              id: model.id,
              name: model.name,
              hint: model.hint === '' ? undefined : model.hint,
              meta: modelMeta(model, t.benefitModel),
              enabled: model.enabled,
            }))}
            busy={busy !== null}
            onToggle={toggleModel}
            onToggleAll={setAllModels}
            onToggleGroup={setModelGroup}
            groupByVendor
            labels={{ selectAll: t.selectAll, clearAll: t.unselectAll, countTemplate: t.modelChecklistCount, list: t.modelsSection }}
          />}
    </section>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.contextWindowSection}</h3></div>
      <p className="dsha-muted">{t.contextWindowHint}</p>
      <ContextWindowEditor
        rows={contextModels.map((model) => ({
          id: model.id,
          name: model.name,
          draft: contextDrafts[model.id] ?? '',
          meta: model.defaultContextWindow < model.contextWindow ? formatCapacity(model.contextWindow) : undefined,
          inputLabel: `${model.name} ${t.contextWindowSection}`,
          hasOverride: status?.contextWindowOverrides[model.id] !== undefined,
          saving: savingModel === model.id,
        }))}
        labels={{
          tokens: t.tokens, save: t.save, saving: t.saving, reset: t.contextWindowReset,
          resetAll: t.contextWindowResetAll, empty: t.contextWindowNoneEnabled,
        }}
        busy={busy !== null}
        overrideCount={overrideCount}
        metaClassName="dshcodearts-model-meta"
        onDraftChange={updateContextDraft}
        onCommit={(id) => void saveContextWindow(id)}
        onReset={(id) => void resetContextWindow(id)}
        onResetAll={() => void resetAllContextWindows()}
      />
    </section>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.connection}</h3></div>
      <p className="dsha-notice">
        {status?.serving === false && status.conflict !== null ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}
      </p>
      {connection !== null && <p className={connection.connected ? 'dsha-muted' : 'dsha-notice'}>
        {connection.connected
          ? [t.connectionOk, t.connectionLatency.replace('{ms}', String(connection.latencyMs)), connection.model]
              .filter((part): part is string => part !== null && part !== '').join(' · ')
          : t.connectionFailed.replace('{detail}', connection.error ?? '—')}
      </p>}
      <div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || !authenticated} onClick={() => void testConnection()}>
          {busy === 'connection' ? t.testingConnection : t.testConnection}
        </button>
      </div>
    </section>

    <LineProxySection line="codearts" />

    {error !== null && <div className="dsha-error"><div>{error}</div></div>}
  </div>
}
