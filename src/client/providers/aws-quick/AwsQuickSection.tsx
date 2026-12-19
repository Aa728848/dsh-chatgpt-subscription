import React, { useCallback, useEffect, useState } from 'react'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import type { AwsQuickAccountStatusDto, AwsQuickSettingsUpdateDto, AwsQuickStatusDto } from '../../../shared/aws-quick-contracts.ts'
import { AwsQuickApi } from './api.ts'
import { NS_AWS_QUICK, zh } from './locales.ts'

interface Props { onModelChange?: () => void; loadModelDirectory?: () => void }

export function AwsQuickSection(props: Props): React.ReactElement {
  const [status, setStatus] = useState<AwsQuickStatusDto | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string> | null>(null)
  const [binaryPath, setBinaryPath] = useState('')
  const [accountName, setAccountName] = useState('')
  const [outpostUrl, setOutpostUrl] = useState('')
  const [outpostToken, setOutpostToken] = useState('')
  const t = useLineDict(NS_AWS_QUICK, zh)
  const apply = useCallback((next: AwsQuickStatusDto) => {
    setStatus(next)
    setSelected(next.enabledModelIds === null ? null : new Set(next.enabledModelIds))
    setBinaryPath(next.agent.path ?? '')
  }, [])
  const reload = useCallback(async () => {
    try { apply(await AwsQuickApi.status()) } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }, [apply])
  useEffect(() => { void reload() }, [reload])
  const run = useCallback(async (label: string, action: () => Promise<AwsQuickStatusDto>) => {
    setBusy(label); setError(null)
    try { apply(await action()); props.onModelChange?.(); props.loadModelDirectory?.() } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(null) }
  }, [apply, props])
  const update = useCallback((label: string, patch: AwsQuickSettingsUpdateDto) => run(label, () => AwsQuickApi.update(patch)), [run])
  const login = useCallback(async () => {
    setBusy('login'); setError(null)
    try { await AwsQuickApi.startLogin(); await reload() } catch (e) { setError(e instanceof Error ? e.message : String(e)); await reload() } finally { setBusy(null) }
  }, [reload])
  const addAccount = useCallback(async () => {
    setBusy('account-add'); setError(null)
    try {
      apply(await AwsQuickApi.addAccount({ name: accountName, outpostUrl, outpostToken }))
      setAccountName(''); setOutpostUrl(''); setOutpostToken('')
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(null) }
  }, [accountName, apply, outpostToken, outpostUrl])
  const models = status?.models ?? []
  const enabled = (id: string) => selected === null || selected.has(id)
  const toggle = (id: string, checked: boolean) => {
    const current = models.filter((model) => enabled(model.id)).map((model) => model.id)
    const next = checked ? [...new Set([...current, id])] : current.filter((value) => value !== id)
    void update('models', { enabledModelIds: next.length === models.length ? null : next })
  }
  const mode = status?.defaultMode ?? 'balanced'
  const effortOptions = mode === 'fast' ? ['off'] : ['off', 'low', 'medium', 'high']
  const accountLabel = status && !status.enabled ? t.disabled : status?.auth.authenticated ? t.signedIn + (status.auth.accountName ? ' · ' + status.auth.accountName : '') + (status.auth.email ? ' · ' + status.auth.email : '') : t.signedOut
  const toolsState = status?.tools?.state ?? 'not_initialized'
  const toolsLabel = toolsState === 'ready' ? t.toolsReady : toolsState === 'pending' ? t.toolsPending : toolsState === 'approval_required' ? t.toolsApprovalRequired : toolsState === 'error' ? t.toolsError : t.toolsNotInitialized
  const stateLabel = (account: AwsQuickAccountStatusDto) => account.state === 'cooldown' ? t.accountCooldown : account.state === 'error' ? t.accountError : t.accountReady
  return <div>
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.title}</h3><button className="dsha-btn" disabled={busy !== null} onClick={() => void run('refresh', () => AwsQuickApi.refresh())}>{busy === 'refresh' ? t.refreshing : t.refresh}</button></div>
      <p className="dsha-notice">{t.pageDesc}</p>
      {status && !status.enabled && <p className="dsha-notice">{t.disabled}</p>}
      {status?.routeConflict && <p className="dsha-notice">{t.routeConflict.replace('{detail}', status.routeConflict)}</p>}
      {error && <p className="dsha-notice" role="alert">{t.error.replace('{detail}', error)}</p>}
      <details className="dshaq-details"><summary>{t.limitations}</summary><p>{t.limitationsText}</p></details>
    </section>
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.install}</h3>{status?.enabled && status.agent.kind === 'missing' && <button className="dsha-btn" onClick={() => window.open('https://aws.amazon.com/quick/download/', '_blank', 'noopener,noreferrer')}>{t.downloadQuick}</button>}</div>
      {status?.agent.error && <p className="dsha-notice">{status.agent.error}</p>}
      <div className="dsha-row"><span className="dsha-label">{t.install}</span><span className="dsha-value">{status && !status.enabled ? t.disabled : status?.enabled && status.agent.kind === 'missing' ? t.missingAgent : status?.agent.kind === 'custom' ? t.customAgent : t.installedAgent}{status?.agent.version ? ' · ' + status.agent.version : ''}</span></div>
      <div className="dsha-pref-row"><span className="dsha-label">{t.agentPath}</span><input className="dsha-input" value={binaryPath} placeholder={t.agentPathHint} disabled={busy !== null} onChange={(event) => setBinaryPath(event.target.value)} /><button className="dsha-btn" disabled={busy !== null} onClick={() => void update('binary', { binaryPath: binaryPath.trim() || null })}>{t.savePath}</button></div>
      {status?.enabled && status.agent.kind === 'missing' && <p className="dsha-muted">{t.downloadHint}</p>}
    </section>
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.account}</h3><div style={{ display: 'flex', gap: 8 }}>{status?.login.state === 'pending' ? <button className="dsha-btn" onClick={() => void run('cancel', () => AwsQuickApi.cancelLogin())}>{t.cancelLogin}</button> : <button className="dsha-btn" disabled={busy !== null || !status?.agent.path} onClick={() => void login()}>{busy === 'login' ? t.signingIn : status?.auth.authenticated ? t.signInAgain : t.signIn}</button>}{status?.auth.authenticated && <button className="dsha-btn" disabled={busy !== null} onClick={() => void run('logout', () => AwsQuickApi.logout())}>{t.logout}</button>}</div></div>
      <div className="dsha-row"><span className="dsha-label">{t.account}</span><span className="dsha-value">{accountLabel}</span></div>
      <div className="dsha-pref-row"><span className="dsha-label">{t.accountType}</span><select className="dsha-select" value={status?.accountProvider ?? 'social'} disabled={busy !== null} onChange={(event) => void update('provider', { accountProvider: event.target.value as 'social' | 'enterprise' })}><option value="social">{t.social}</option><option value="enterprise">{t.enterprise}</option></select></div>
      {status?.accountProvider === 'enterprise' && <div className="dsha-pref-row"><span className="dsha-label">{t.region}</span><input className="dsha-input" value={status.region ?? ''} placeholder={t.regionHint} disabled={busy !== null} onChange={(event) => setStatus({ ...status, region: event.target.value })} /><button className="dsha-btn" disabled={busy !== null} onClick={() => void update('region', { region: status.region?.trim() || null })}>{t.savePath}</button></div>}
      <p className="dsha-muted">{t.loginHint}</p>
      {status?.login.error && <p className="dsha-notice" role="alert">{status.login.error}</p>}
    </section>
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.accountPool}</h3></div>
      <p className="dsha-muted">{t.accountPoolHint}</p>
      {status?.accounts && status.accounts.length > 0 ? <div className="dsha-accounts-list">{status.accounts.map((account) => <div className="dsha-account-card" key={account.id}>
        <div className="dsha-account-header"><span className="dsha-account-title">{account.name}</span><span className={`dsha-badge ${account.state === 'ready' ? 'active' : 'cooldown'}`}>{stateLabel(account)}</span></div>
        <div className="dsha-muted">{account.kind === 'desktop' ? t.desktopAccount : t.externalAccount}{account.accountName ? ' · ' + account.accountName : ''}{' · '}{t.activeTurns} {account.activeTurns ?? 0}/{account.maxConcurrentTurns ?? status?.maxConcurrentTurns ?? 4}{account.lastCheckedAt ? ' · ' + t.laneChecked + ' ' + new Date(account.lastCheckedAt).toLocaleTimeString() : ' · ' + t.laneUnchecked}{account.lastError ? ' · ' + account.lastError : ''}</div>
        {account.kind === 'external' && <div className="dsha-account-actions"><button className="dsha-btn" disabled={busy !== null} onClick={() => void run('account-remove', () => AwsQuickApi.removeAccount(account.id))}>{t.removeAccount}</button></div>}
      </div>)}</div> : <div className="dsha-empty">{t.accountsEmpty}</div>}
      <div className="dsha-pref-row"><span className="dsha-label">{t.accountName}</span><input className="dsha-input" value={accountName} placeholder={t.accountNameHint} disabled={busy !== null} onChange={(event) => setAccountName(event.target.value)} /></div>
      <div className="dsha-pref-row"><span className="dsha-label">{t.outpostUrl}</span><input className="dsha-input" value={outpostUrl} placeholder={t.outpostUrlHint} disabled={busy !== null} onChange={(event) => setOutpostUrl(event.target.value)} /></div>
      <div className="dsha-pref-row"><span className="dsha-label">{t.outpostToken}</span><input className="dsha-input" type="password" autoComplete="off" value={outpostToken} placeholder={t.outpostTokenHint} disabled={busy !== null} onChange={(event) => setOutpostToken(event.target.value)} /></div>
      <div className="dsha-account-actions"><button className="dsha-btn" disabled={busy !== null || !accountName.trim() || !outpostUrl.trim() || !outpostToken.trim()} onClick={() => void addAccount()}>{busy === 'account-add' ? t.addingAccount : t.addAccount}</button></div>
      <p className="dsha-muted">{t.poolTokenHint}</p>
    </section>
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.tools}</h3><button className="dsha-btn" disabled={busy !== null || !status?.agent.path || !status.auth.authenticated} onClick={() => void run('tools', () => AwsQuickApi.prepareTools())}>{busy === 'tools' ? t.preparingTools : t.prepareTools}</button></div>
      <div className="dsha-row"><span className="dsha-label">{t.tools}</span><span className="dsha-value">{toolsLabel}</span></div>
      <p className="dsha-muted">{toolsState === 'approval_required' ? t.toolsApprovalRequired : t.toolsHint}</p>
      {status?.tools?.detail && <p className="dsha-notice" role="alert">{status.tools.detail}</p>}
    </section>
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.preferences}</h3></div>
      <div className="dsha-pref-row"><span className="dsha-label">{t.defaultMode}</span><select className="dsha-select" value={mode} disabled={busy !== null} onChange={(event) => void update('mode', { defaultMode: event.target.value as never })}><option value="fast">{t.modeFast}</option><option value="balanced">{t.modeBalanced}</option><option value="smart">{t.modeSmart}</option></select></div>
      <div className="dsha-pref-row"><span className="dsha-label">{t.cloudAttachments}</span><input type="checkbox" className="dsha-checkbox" checked={status?.cloudAttachments !== false} disabled={busy !== null} onChange={(event) => void update('attachments', { cloudAttachments: event.target.checked })} /></div>
      <p className="dsha-muted">{t.cloudAttachmentsHint}</p>
      <div className="dsha-pref-row"><span className="dsha-label">{t.maxConcurrentTurns}</span><input className="dsha-input" type="number" min={1} max={32} value={status?.maxConcurrentTurns ?? 4} disabled={busy !== null} onChange={(event) => { const value = Number(event.target.value); if (Number.isInteger(value) && value >= 1 && value <= 32) void update('concurrency', { maxConcurrentTurns: value }) }} /></div>
      <p className="dsha-muted">{t.maxConcurrentTurnsHint}</p>
      <div className="dsha-pref-row"><span className="dsha-label">{t.defaultEffort}</span><select className="dsha-select" value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={(event) => void update('effort', { defaultReasoningEffort: (event.target.value || null) as never })}><option value="">{t.effortAuto}</option>{effortOptions.map((value) => <option key={value} value={value}>{value}</option>)}</select></div>
    </section>
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.usageDiagnostics}</h3></div>
      {status?.lastUsage ? <><div className="dsha-row"><span className="dsha-label">Tokens</span><span className="dsha-value">{status.lastUsage.inputTokens} / {status.lastUsage.outputTokens}{status.lastUsage.cacheReadTokens !== undefined ? ' · cache ' + status.lastUsage.cacheReadTokens : ''}</span></div>{status.lastUsage.resolvedModelId && <div className="dsha-row"><span className="dsha-label">{t.resolvedModel}</span><span className="dsha-value">{status.lastUsage.resolvedModelId}{status.lastUsage.model ? ' · ' + status.lastUsage.model : ''}</span></div>}{status.lastUsage.costUsd !== undefined && <div className="dsha-row"><span className="dsha-label">Cost (USD)</span><span className="dsha-value">{status.lastUsage.costUsd}</span></div>}</> : <p className="dsha-muted">{t.noUsage}</p>}
      {status?.lastDelivery && <div className="dsha-row"><span className="dsha-label">{t.lastDelivery}</span><span className="dsha-value">{status.lastDelivery.mode === 'uploaded' ? t.deliveryUploaded : status.lastDelivery.mode === 'trimmed' ? t.deliveryTrimmed : status.lastDelivery.mode === 'rejected' ? t.deliveryRejected : t.deliveryInline}{status.lastDelivery.detail ? ' · ' + status.lastDelivery.detail : ''}</span></div>}
    </section>
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.models}</h3></div><p className="dsha-notice">{t.modelsHint}</p>
      <ModelChecklist items={models.map((model) => ({ id: model.id, name: model.name, enabled: enabled(model.id) }))} busy={busy !== null} onToggle={toggle} onToggleAll={(yes) => void update('models', { enabledModelIds: yes ? null : [] })} groupByVendor labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.models }} />
      {selected?.size === 0 && <p className="dsha-notice">{t.noneSelected}</p>}
    </section>
  </div>
}
