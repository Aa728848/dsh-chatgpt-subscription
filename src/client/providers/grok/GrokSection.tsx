import React, { useState } from 'react'
import { GROK_REASONING_EFFORTS, isGrokReasoningEffort, type GrokReasoningEffort } from '../../../shared/grok-contracts.ts'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { formatCapacity } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { AccountPoolSection } from '../../common/AccountPoolSection.tsx'
import { NS_GROK, zh, type GrokLocaleKey } from './locales.ts'
import { grokCacheHitRatio, selectGrokActiveAccount, useGrokSection, type GrokSectionProps } from './useGrokSection.ts'

const EFFORT_KEYS: Record<GrokReasoningEffort, GrokLocaleKey> = { low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', xhigh: 'effortXhigh' }
function more(title: string, lines: string[]): React.JSX.Element {
  return <details className="dshg-details"><summary>{title}</summary>{lines.map(line => <p key={line}>{line}</p>)}</details>
}

export function GrokSection(props: GrokSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_GROK, zh)
  const view = useGrokSection(props)
  const [keyOpen, setKeyOpen] = useState(false)
  const { status, busy } = view
  if (view.loading && status === null) return <div className="dsha-empty">{t.loading}</div>
  const models = status?.models ?? []
  const enabledModels = models.filter(model => model.enabled)
  const hitRatio = grokCacheHitRatio(status?.cacheStats ?? null)
  const catalog = status?.catalog
  const login = status?.login
  const activeAccount = selectGrokActiveAccount(status)
  return <div className="dsha-page dshg-page" data-provider="grok">
    <AccountPoolSection
      accounts={status?.accounts ?? []}
      activeAccountId={status?.activeAccountId}
      rotationStrategy={status?.rotationStrategy ?? 'sequential'}
      labels={t}
      description={t.pageDesc}
      busy={busy}
      loginBusyLabel={login?.state === 'pending' ? t.loginPending : t.loginStart}
      onLogin={() => void view.startLogin()}
      onSetPrimary={id => void view.accountAction('set-primary', id)}
      onDelete={id => void view.accountAction('delete', id)}
      onClearCooldown={id => void view.accountAction('clear-cooldown', id)}
      onSetStrategy={strategy => void view.accountAction('strategy', undefined, strategy)}
      showQuota={false}
      renderLoginActions={() => <div className="dsha-actions">
        <button className="dsha-btn dsha-btn-primary" disabled={busy !== null} onClick={() => void view.startLogin()}>{busy === 'login' ? t.loginStarting : t.loginStart}</button>
        <button className="dsha-btn" disabled={busy !== null} onClick={() => setKeyOpen(value => !value)}>{t.apiKeySection}</button>
      </div>}
      renderDetails={account => <span>{account.authMode === 'subscription' ? t.subscription : t.apiKeyMode}{account.teamName === undefined ? '' : ' · ' + account.teamName}</span>}
    >
      {login?.state === 'pending' && login.verificationUri !== null && <div className="dshg-login">
        <p className="dsha-muted">{t.loginPending}</p>
        <div className="dshg-login-code"><span className="dsha-label">{t.loginCode}</span><strong>{login.userCode}</strong><a href={login.verificationUri} target="_blank" rel="noreferrer">{t.loginOpen}</a></div>
        <div className="dsha-actions"><button className="dsha-btn dsha-btn-primary" disabled={busy !== null} onClick={() => void view.pollLogin()}>{t.loginCheck}</button></div>
      </div>}
      {login?.state === 'error' && login.error !== null && <p className="dsha-notice">{t.loginError + ': ' + login.error}</p>}
      {keyOpen && <details className="dshg-details" open><summary>{t.apiKeySection}</summary>
        <p>{t.apiKeyHint}</p>
        <div className="dshg-key-row">
          <input className="dsha-select" type="password" autoComplete="off" aria-label={t.apiKeyMode} placeholder={t.keyPlaceholder} value={view.keyValue} disabled={busy !== null} onChange={event => view.setKeyValue(event.currentTarget.value)} onKeyDown={event => { if (event.key === 'Enter') void view.saveKey() }} />
          <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || view.keyValue.trim() === ''} onClick={() => void view.saveKey()}>{busy === 'key' ? t.savingKey : t.saveKey}</button>
        </div>
      </details>}
      <div className="dshg-account-tools">
        <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.importLogin()}>{busy === 'import' ? t.loading : t.loginImport}</button>
        <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.testConnection()}>{busy === 'connection' ? t.testingConnection : t.testConnection}</button>
      </div>
      {more(t.moreNotes, [t.loginImportHint, t.apiKeyHint])}
      <div className="dsha-row"><span className="dsha-label">{t.storagePath}</span><span className="dsha-value">{status?.storagePath ?? '—'}</span></div>
      <p className="dsha-muted">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
      {view.connection !== null && <p className={view.connection.connected ? 'dsha-muted' : 'dsha-notice'}>{view.connection.connected ? t.connectionOk + ' · ' + t.latency.replace('{ms}', String(view.connection.latencyMs)) : t.connectionFailed + ': ' + (view.connection.error ?? '—')}</p>}
    </AccountPoolSection>

    <section className="dsha-group dshg-catalog">
      <div className="dsha-grouphead"><h3>{t.catalogSection}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.refreshCatalog()}>{busy === 'catalog' ? t.catalogRefreshing : t.catalogRefresh}</button>
      </div></div>
      <p className="dsha-muted">{t.catalogDesc}</p>
      {!status?.authenticated && <p className="dsha-notice">{t.catalogNoAuth}</p>}
      {status?.authenticated && status.enabled === false && <p className="dsha-notice">{t.catalogDisabled}</p>}
      <div className="dsha-row"><span className="dsha-label">{t.catalogSection}</span><span className="dsha-value">{(catalog?.source === 'live' ? t.catalogLive : t.catalogBundled) + ' · ' + t.catalogCount.replace('{count}', String(catalog?.count ?? models.length))}</span></div>
      {catalog?.fetchedAt != null && <div className="dsha-row"><span className="dsha-label">{t.catalogFetchedAt.replace('{time}', '')}</span><span className="dsha-value">{new Date(catalog.fetchedAt).toLocaleString()}</span></div>}
      <div className="dshg-notes-row">
        {more(t.moreNotes, [t.catalogRefreshHint])}
        <div className="dshg-doc-links">
          <a href="https://console.x.ai" target="_blank" rel="noreferrer">{t.dashboard}</a>
          <span aria-hidden="true">·</span>
          <a href="https://docs.x.ai/developers" target="_blank" rel="noreferrer">{t.docsLink}</a>
          <span aria-hidden="true">·</span>
          <a href="https://x.ai/cli" target="_blank" rel="noreferrer">{t.buildDocs}</a>
        </div>
      </div>
    </section>

    <section className="dsha-group dshg-thinking">
      <div className="dsha-grouphead"><h3>{t.thinkingSection}</h3></div>
      <div className="dsha-pref-row"><div><strong>{t.defaultEffort}</strong><p className="dsha-muted">{t.effortHint}</p></div><select className="dsha-select" aria-label={t.defaultEffort} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; void view.setDefaultEffort(isGrokReasoningEffort(value) ? value : null).catch(() => undefined) }}>
        <option value="">{t.effortDefault}</option>{GROK_REASONING_EFFORTS.map(effort => <option key={effort} value={effort}>{t[EFFORT_KEYS[effort]]}</option>)}
      </select></div>
    </section>

    <section className="dsha-group dshg-models">
      <div className="dsha-grouphead"><h3>{t.modelsSection}</h3></div>
      <p className="dsha-muted">{t.modelsHint}</p>
      <ModelChecklist items={models.map(model => ({ id: model.id, name: model.name, hint: model.hint, enabled: model.enabled }))} busy={busy !== null} onToggle={view.toggleModel} onToggleAll={view.setAllModels} onToggleGroup={view.setModelGroup} groupByVendor labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.modelsSection }} />
      <p className="dsha-muted">{t.selectionHint}</p>
    </section>

    <section className="dsha-group dshg-media">
      <div className="dsha-grouphead"><h3>{t.mediaSection}</h3></div>
      <p className="dsha-muted">{t.mediaHint}</p>
      <div className="dsha-pref-row"><div><strong>{t.imageTools}</strong><p className="dsha-muted">{t.imageToolsHint}</p></div><input type="checkbox" role="switch" className="dsha-switch" aria-label={t.imageTools} checked={status?.imageTools === true} disabled={busy !== null || status?.enabled === false} onChange={event => void view.setImageTools(event.currentTarget.checked)} /></div>
    </section>

    <section className="dsha-group dshg-context">
      <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div><p className="dsha-muted">{t.contextHint}</p>
      <ContextWindowEditor rows={enabledModels.map(model => ({ id: model.id, name: model.name, draft: view.contextDrafts[model.id] ?? '', meta: model.contextWindow !== model.defaultContextWindow ? formatCapacity(model.contextWindow) : undefined, inputLabel: model.name + ' ' + t.contextSection, hasOverride: status?.contextWindowOverrides[model.id] !== undefined, saving: view.savingModel === model.id }))} labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }} busy={busy !== null} overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length} metaClassName="dshg-model-meta" onDraftChange={view.setContextDraft} onCommit={id => void view.saveContextWindow(id)} onReset={id => void view.resetContextWindow(id)} onResetAll={() => void view.resetAllContextWindows().catch(() => undefined)} />
    </section>

    <section className="dsha-group dshg-cache">
      <div className="dsha-grouphead"><h3>{t.cacheSection}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || status?.cacheStats === undefined} onClick={() => void view.resetCache()}>{t.cacheReset}</button>
      </div></div>
      <p className="dsha-muted">{t.cacheDesc}</p>
      <div className="dsha-row"><span className="dsha-label">{t.cacheHitRatio}</span><span className="dsha-value">{hitRatio === null ? t.cacheNoData : Math.round(hitRatio * 100) + '%'}</span></div>
    </section>

    <section className="dsha-group dshg-quota">
      <div className="dsha-grouphead"><h3>{t.quotaSection}</h3>{status?.authMode === 'subscription' && <div className="dsha-actions"><button className="dsha-btn" disabled={busy !== null} onClick={() => void view.refreshQuota()}>{busy === 'quota' ? t.quotaRefreshing : t.quotaRefresh}</button></div>}</div>
      {status?.quota !== undefined ? <React.Fragment>
        <div className="dsha-row"><span className="dsha-label">{t.quotaUsed}</span><span className="dsha-value">{status.quota.usedPercent}%</span></div>
        {status.quota.resetsAt !== null && <div className="dsha-row"><span className="dsha-label">{t.quotaResets}</span><span className="dsha-value">{new Date(status.quota.resetsAt).toLocaleString()}</span></div>}
        {status.quota.plan !== null && <div className="dsha-row"><span className="dsha-label">{t.quotaPlan}</span><span className="dsha-value">{status.quota.plan}</span></div>}
      </React.Fragment> : status?.authMode === 'api-key' ? <div className="dsha-empty">{t.quotaApiKey}</div> : <div className="dsha-empty">{activeAccount?.teamName === undefined ? t.quotaUnknown : t.quotaTeamUnavailable}</div>}
      {status?.authMode === 'subscription' && <details className="dshg-details"><summary>{t.cookieSection}</summary>
        <p>{t.cookieHint}</p>
        <div className="dshg-key-row">
          <input className="dsha-select" type="password" autoComplete="off" aria-label={t.cookieSection} placeholder={t.cookiePlaceholder} value={view.cookieValue} disabled={busy !== null} onChange={event => view.setCookieValue(event.currentTarget.value)} onKeyDown={event => { if (event.key === 'Enter') void view.saveCookie() }} />
          <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || view.cookieValue.trim() === ''} onClick={() => void view.saveCookie()}>{busy === 'cookie' ? t.cookieSaving : t.cookieSave}</button>
        </div>
        {status.hasWebCookie && <div className="dsha-actions"><span className="dsha-muted">{t.cookieSaved}</span><button className="dsha-btn" disabled={busy !== null} onClick={() => void view.clearCookie()}>{t.cookieClear}</button></div>}
      </details>}
      {more(t.moreNotes, [t.quotaUnavailableHint])}
    </section>
    <LineProxySection line="grok" />
    {view.error !== null && <div className="dsha-error">{view.error}</div>}
  </div>
}
