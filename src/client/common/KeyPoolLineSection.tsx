/** Shared hook and cards for hybrid OAuth + API-key pool lines (Cline Pass, OpenDesign). */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AccountPoolStatusDto, AccountRotationStrategy, PoolAccountSummaryDto } from '../../shared/account-pool-contracts.ts'
import type { AccountPoolLabels } from './account-pool-labels.ts'
import { AccountPoolSection } from './AccountPoolSection.tsx'
import { ContextWindowEditor } from './ContextWindowEditor.tsx'
import { formatCapacity, parsePositiveCapacity } from './format.ts'
import { ModelChecklist, type ModelChecklistGrouping, type ModelChecklistItem } from './ModelChecklist.tsx'
import { nextGroupSelection } from './model-vendors.ts'
import { createQuotaFollowUp, type QuotaFollowUp } from './quota-follow-up.ts'

const QUOTA_POLL_MS = 60_000

export interface KeyPoolSectionProps {
  onModelChange?: () => void
  loadModelDirectory?: () => void
}

export interface KeyPoolLoginFlowLike {
  id: string
  status: 'idle' | 'pending' | 'complete' | 'failed' | 'cancelled'
  userCode: string
  verificationUri: string
  intervalSeconds: number
  accountAlias: string
  error: string
}

export interface KeyPoolModelLike {
  id: string
  name: string
  hint?: string
  contextWindow: number
  defaultContextWindow: number
  contextWindowOverride?: number
  reasoning: boolean
  input: readonly string[]
  enabled: boolean
}

export interface KeyPoolSettingsLike {
  baseURL: string
  defaultContextWindow: number
  defaultMaxTokens: number
  maxConcurrentRequests: number
  streamIdleTimeoutMs: number
}

export interface KeyPoolStatusLike {
  serving: boolean
  conflict: string | null
  pool: AccountPoolStatusDto
  models: KeyPoolModelLike[]
  catalogSynced: boolean
  login?: KeyPoolLoginFlowLike | null
  settings?: KeyPoolSettingsLike
}

export interface BaseSettingsForm {
  baseURL: string
  defaultContextWindow: string
  defaultMaxTokens: string
  maxConcurrentRequests: string
  streamIdleTimeoutMs: string
}

export interface KeyPoolApiLike<Status extends KeyPoolStatusLike, Login extends KeyPoolLoginFlowLike, AuthResult> {
  status(): Promise<Status>
  updateSettings(patch: Record<string, unknown>): Promise<Status>
  accountAction(
    action: 'add' | 'set-primary' | 'delete' | 'clear-cooldown' | 'strategy',
    body?: { accountId?: string; alias?: string; strategy?: string; apiKey?: string; baseURL?: string },
  ): Promise<Status>
  testKey(body: { apiKey?: string; accountId?: string; baseURL?: string }): Promise<AuthResult>
  startLogin(): Promise<Login>
  loginStatus(id: string): Promise<Login>
  cancelLogin(id: string): Promise<{ cancelled: boolean }>
  readUsage(): Promise<{ usage: { accounts: { ok: boolean }[] }; status: Status }>
  setEnabledModels(enabledModelIds: string[] | null): Promise<Status>
  setContextWindow(model: string, contextWindow: number | null): Promise<Status>
  setVisibility(model: string, visible: boolean): Promise<Status>
  setVisibilityAll(mode: 'all' | 'none' | 'invert'): Promise<Status>
  refreshCatalog(): Promise<{ status: Status }>
}

export type KeyPoolFallbackMessages = Record<
  'loginComplete' | 'loginFailed' | 'error' | 'defaultContextWindow' | 'contextResetAll' | 'usageEmpty' | 'saved',
  string
>

export function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function defaultModelHint(model: KeyPoolModelLike): string {
  return model.hint ?? `${formatCapacity(model.contextWindow)} · ${model.input.join('+')}${model.reasoning ? ' · reasoning' : ''}`
}

export function baseSettingsFormOf(settings: KeyPoolSettingsLike): BaseSettingsForm {
  return {
    baseURL: settings.baseURL,
    defaultContextWindow: String(settings.defaultContextWindow),
    defaultMaxTokens: String(settings.defaultMaxTokens),
    maxConcurrentRequests: String(settings.maxConcurrentRequests),
    streamIdleTimeoutMs: String(settings.streamIdleTimeoutMs),
  }
}

export function useKeyPoolSection<
  Status extends KeyPoolStatusLike,
  Login extends KeyPoolLoginFlowLike,
  Form extends BaseSettingsForm,
  AuthResult,
>(options: {
  api: KeyPoolApiLike<Status, Login, AuthResult>
  props: KeyPoolSectionProps
  defaultAlias: string
  messages: KeyPoolFallbackMessages
  settingsFormOf: (status: Status) => Form
  numericSettingKeys: readonly (Exclude<keyof Form, 'baseURL'> & string)[]
  formatKeyTestNotice: (result: AuthResult) => string
  onCatalogRefreshed?: (status: Status) => string | undefined
  pollQuota?: boolean
  isQuotaRefreshing?: (status: Status) => boolean
}) {
  const { api, defaultAlias, messages, pollQuota = false } = options
  const optsRef = useRef(options)
  optsRef.current = options

  const [status, setStatus] = useState<Status | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [key, setKey] = useState('')
  const [alias, setAlias] = useState('')
  const [keyBaseURL, setKeyBaseURL] = useState('')
  const [showKeyForm, setShowKeyForm] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [settingsForm, setSettingsForm] = useState<Form | null>(null)
  const [loginFlow, setLoginFlow] = useState<Login | null>(null)
  const quotaFollowUp = useRef<QuotaFollowUp | null>(null)

  const loadStatus = useCallback(async (quiet = false) => {
    try {
      const next = await optsRef.current.api.status()
      setStatus(next)
      // Omit-safe: an older host lacking `settings` degrades to read-only instead of crashing.
      setSettingsForm((current) => current ?? (next.settings === undefined ? null : optsRef.current.settingsFormOf(next)))
      if (!quiet) setError(null)
      if (optsRef.current.isQuotaRefreshing !== undefined) {
        quotaFollowUp.current ??= createQuotaFollowUp()
        quotaFollowUp.current.observe(optsRef.current.isQuotaRefreshing(next), () => { void loadStatus(true) })
      }
    } catch (cause) {
      if (!quiet) setError(errorDetail(cause))
    }
  }, [])

  useEffect(() => { void loadStatus() }, [loadStatus])

  useEffect(() => {
    if (!pollQuota) return
    const refreshWhenVisible = () => { if (document.visibilityState === 'visible') void loadStatus(true) }
    document.addEventListener('visibilitychange', refreshWhenVisible)
    const timer = window.setInterval(refreshWhenVisible, QUOTA_POLL_MS)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      quotaFollowUp.current?.cancel()
    }
  }, [loadStatus, pollQuota])

  // Seed one draft per enabled model without clobbering an in-progress user edit.
  useEffect(() => {
    if (status === null) return
    setDrafts((current) => {
      let changed = false
      const next = { ...current }
      for (const model of status.models) {
        if (!model.enabled || next[model.id] !== undefined) continue
        next[model.id] = formatCapacity(model.contextWindow)
        changed = true
      }
      return changed ? next : current
    })
  }, [status])

  // Resume a host-side pending flow while preserving any terminal local state for the same id.
  useEffect(() => {
    const incoming = status?.login as Login | null | undefined
    if (incoming === undefined || incoming === null) return
    setLoginFlow((current) => (
      current !== null && current.id === incoming.id && current.status !== 'pending' ? current : incoming
    ))
  }, [status])

  useEffect(() => {
    const flow = loginFlow
    if (flow === null || flow.status !== 'pending') return
    const timer = window.setInterval(() => {
      void optsRef.current.api.loginStatus(flow.id).then((next) => {
        setLoginFlow(next)
        if (next.status === 'complete') {
          setNotice(messages.loginComplete.replace('{account}', next.accountAlias === '' ? defaultAlias : next.accountAlias))
          setShowKeyForm(false)
          void loadStatus()
        } else if (next.status === 'failed') {
          setError(messages.loginFailed.replace('{detail}', next.error))
        }
      }).catch((cause) => setError(errorDetail(cause)))
    }, Math.max(2, flow.intervalSeconds) * 1000)
    return () => window.clearInterval(timer)
  }, [loginFlow, loadStatus, defaultAlias, messages.loginComplete, messages.loginFailed])

  const startLogin = useCallback(() => {
    setBusy('login')
    setError(null)
    setNotice(null)
    void api.startLogin().then((flow) => {
      setLoginFlow(flow)
      if (flow.verificationUri !== '' && typeof window !== 'undefined' && typeof window.open === 'function') {
        try { window.open(flow.verificationUri, '_blank', 'noopener,noreferrer') }
        catch { /* manual link stays rendered in the pending block */ }
      }
    }).catch((cause) => setError(errorDetail(cause))).finally(() => setBusy(null))
  }, [api])

  const cancelLogin = useCallback(() => {
    if (loginFlow === null) return
    void api.cancelLogin(loginFlow.id)
      .then(() => setLoginFlow({ ...loginFlow, status: 'cancelled' }))
      .catch((cause) => setError(errorDetail(cause)))
  }, [api, loginFlow])

  const applyStatus = useCallback((next: Status) => {
    setStatus(next)
    optsRef.current.props.onModelChange?.()
    optsRef.current.props.loadModelDirectory?.()
  }, [])

  const run = useCallback(async (label: string, action: () => Promise<Status>) => {
    setBusy(label)
    setError(null)
    setNotice(null)
    try { applyStatus(await action()) }
    catch (cause) { setError(errorDetail(cause)) }
    finally { setBusy(null) }
  }, [applyStatus])

  const addKey = useCallback(() => {
    const trimmed = key.trim()
    if (trimmed === '') return
    void run('add', async () => {
      const next = await api.accountAction('add', {
        apiKey: trimmed,
        ...(alias.trim() === '' ? {} : { alias: alias.trim() }),
        ...(keyBaseURL.trim() === '' ? {} : { baseURL: keyBaseURL.trim() }),
      })
      setKey(''); setAlias(''); setKeyBaseURL(''); setShowKeyForm(false)
      return next
    })
  }, [api, key, alias, keyBaseURL, run])

  const runKeyTest = useCallback((label: string, body: { apiKey?: string; accountId?: string; baseURL?: string }) => {
    setBusy(label)
    setError(null)
    setNotice(null)
    void api.testKey(body)
      .then((result) => setNotice(optsRef.current.formatKeyTestNotice(result)))
      .catch((cause) => setError(errorDetail(cause)))
      .finally(() => setBusy(null))
  }, [api])

  const testTypedKey = useCallback(() => {
    const trimmed = key.trim()
    if (trimmed === '') return
    runKeyTest('test-key', { apiKey: trimmed, ...(keyBaseURL.trim() === '' ? {} : { baseURL: keyBaseURL.trim() }) })
  }, [key, keyBaseURL, runKeyTest])

  const testStored = useCallback((accountId: string) => { runKeyTest('test:' + accountId, { accountId }) }, [runKeyTest])

  const setPrimary = useCallback((accountId: string) => { void run('set-primary', () => api.accountAction('set-primary', { accountId })) }, [api, run])
  const deleteAccount = useCallback((accountId: string) => { void run('delete', () => api.accountAction('delete', { accountId })) }, [api, run])
  const clearCooldown = useCallback((accountId: string) => { void run('clear-cooldown', () => api.accountAction('clear-cooldown', { accountId })) }, [api, run])
  const setStrategy = useCallback((strategy: AccountRotationStrategy) => { void run('strategy', () => api.accountAction('strategy', { strategy })) }, [api, run])

  const enabledModels = useMemo(() => (status?.models ?? []).filter((model) => model.enabled) as Status['models'], [status])

  const toggleModel = useCallback((id: string, checked: boolean) => {
    if (status === null) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    const next = checked ? [...new Set([...current, id])] : current.filter((entry) => entry !== id)
    void run('models', async () => {
      // Re-enabling a model clears any visibility hide so the picker matches the checked box.
      if (checked) await api.setVisibility(id, true)
      return await api.setEnabledModels(next.length === status.models.length ? null : next)
    })
  }, [api, status, run])

  const setAllModels = useCallback((selectAll: boolean) => {
    void run('models', async () => {
      if (selectAll) await api.setVisibilityAll('all')
      return await api.setEnabledModels(selectAll ? null : [])
    })
  }, [api, run])

  const setModelGroup = useCallback((ids: string[], checked: boolean) => {
    if (status === null || ids.length === 0) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    const next = nextGroupSelection(current, ids, checked)
    const turnedOn = checked ? ids.filter((id) => !current.includes(id)) : []
    void run('models', async () => {
      for (const id of turnedOn) await api.setVisibility(id, true)
      return await api.setEnabledModels(next.length === status.models.length ? null : next)
    })
  }, [api, status, run])

  const commitContext = useCallback((id: string) => {
    const model = status?.models.find((entry) => entry.id === id)
    if (model === undefined) return
    const parsed = parsePositiveCapacity(drafts[id] ?? formatCapacity(model.contextWindow))
    if (parsed === null) { setError(messages.error.replace('{detail}', messages.defaultContextWindow)); return }
    void run('ctx:' + id, () => api.setContextWindow(id, parsed))
  }, [api, status, drafts, run, messages.defaultContextWindow, messages.error])

  const resetContext = useCallback((id: string) => {
    const fallback = status?.models.find((entry) => entry.id === id)?.defaultContextWindow
    void run('ctx:' + id, async () => {
      const next = await api.setContextWindow(id, null)
      if (fallback !== undefined) setDrafts((current) => ({ ...current, [id]: formatCapacity(fallback) }))
      return next
    })
  }, [api, run, status])

  const resetAllContext = useCallback(() => {
    if (status === null) return
    if (typeof window !== 'undefined' && !window.confirm(messages.contextResetAll)) return
    const overridden = status.models.filter((model) => model.contextWindowOverride !== undefined)
    void run('ctx-all', async () => {
      let next = status
      for (const model of overridden) next = await api.setContextWindow(model.id, null)
      setDrafts((current) => {
        const draftsNext = { ...current }
        for (const model of overridden) draftsNext[model.id] = formatCapacity(model.defaultContextWindow)
        return draftsNext
      })
      return next
    })
  }, [api, status, run, messages.contextResetAll])

  const refreshCatalog = useCallback(() => {
    void run('catalog', async () => {
      const outcome = await api.refreshCatalog()
      const note = optsRef.current.onCatalogRefreshed?.(outcome.status)
      if (note !== undefined) setNotice(note)
      return outcome.status
    })
  }, [api, run])

  const refreshUsage = useCallback(() => {
    void run('usage', async () => {
      const outcome = await api.readUsage()
      setNotice(outcome.usage.accounts.some((account) => account.ok) ? '' : messages.usageEmpty)
      return outcome.status
    })
  }, [api, run, messages.usageEmpty])

  const saveSettings = useCallback(() => {
    if (settingsForm === null) return
    const numbers: Record<string, number> = {}
    for (const fieldKey of optsRef.current.numericSettingKeys) numbers[fieldKey] = Number(settingsForm[fieldKey])
    const invalid = Object.entries(numbers).find(([, value]) => !Number.isSafeInteger(value) || value < 0)
    if (invalid !== undefined) { setError(messages.error.replace('{detail}', invalid[0])); return }
    setBusy('settings')
    setError(null)
    void api.updateSettings({ baseURL: settingsForm.baseURL, ...numbers }).then((next) => {
      applyStatus(next)
      setSettingsForm(optsRef.current.settingsFormOf(next))
      setNotice(messages.saved)
    }).catch((cause) => setError(errorDetail(cause))).finally(() => setBusy(null))
  }, [api, settingsForm, applyStatus, messages.error, messages.saved])

  return {
    status, setStatus, busy, setBusy, error, setError, notice, setNotice,
    key, setKey, alias, setAlias, keyBaseURL, setKeyBaseURL, showKeyForm, setShowKeyForm,
    drafts, setDrafts, settingsForm, setSettingsForm, loginFlow,
    enabledModels, busyAny: busy !== null,
    applyStatus, run, startLogin, cancelLogin, addKey, testTypedKey, testStored,
    setPrimary, deleteAccount, clearCooldown, setStrategy,
    toggleModel, setAllModels, setModelGroup, commitContext, resetContext, resetAllContext,
    refreshCatalog, refreshUsage, saveSettings,
  }
}

export type KeyPoolController = Pick<
  ReturnType<typeof useKeyPoolSection>,
  | 'status' | 'busy' | 'busyAny' | 'error' | 'notice' | 'key' | 'setKey' | 'alias' | 'setAlias'
  | 'keyBaseURL' | 'setKeyBaseURL' | 'showKeyForm' | 'setShowKeyForm' | 'drafts' | 'setDrafts'
  | 'loginFlow' | 'enabledModels' | 'startLogin' | 'cancelLogin' | 'addKey' | 'testTypedKey' | 'testStored'
  | 'setPrimary' | 'deleteAccount' | 'clearCooldown' | 'setStrategy'
  | 'toggleModel' | 'setAllModels' | 'setModelGroup' | 'commitContext' | 'resetContext' | 'resetAllContext'
  | 'refreshCatalog' | 'refreshUsage' | 'saveSettings'
>

export type KeyPoolHeaderLabels = Record<
  'pageDesc' | 'title' | 'routeConflict' | 'routeOwned' | 'error' | 'limitsSection' | 'limitKey' | 'limitGateway' | 'limitRoute' | 'limitQuota',
  string
>

export function KeyPoolHeaderCard({ prefix, labels: t, section }: {
  prefix: string; labels: KeyPoolHeaderLabels; section: KeyPoolController
}): React.ReactElement {
  const { status, error, notice } = section
  const errorPrefix = t.error.split('{detail}')[0] ?? ''
  return (
    <>
      <p className="dsha-muted">{t.pageDesc}</p>
      <section className="dsha-group">
        <div className="dsha-grouphead"><h3>{t.title}</h3></div>
        <p className="dsha-muted" style={{ fontSize: 12 }}>
          {status?.serving === false && status.conflict !== null ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}
        </p>
        {error !== null && <p className="dsha-notice" style={{ color: 'var(--dsha-danger, #c0392b)' }}>{errorPrefix}{error}</p>}
        {notice !== null && notice !== '' && <p className="dsha-notice">{notice}</p>}
        <details className={`${prefix}-details`}>
          <summary>{t.limitsSection}</summary>
          <ul>
            <li>{t.limitKey}</li><li>{t.limitGateway}</li><li>{t.limitRoute}</li><li>{t.limitQuota}</li>
          </ul>
        </details>
      </section>
    </>
  )
}

export type KeyPoolAccountLabels = AccountPoolLabels & Record<
  | 'loggingIn' | 'login' | 'useApiKey' | 'keyTesting' | 'testSavedKey'
  | 'loginHint' | 'loginCode' | 'loginOpen' | 'loginCancel' | 'loginWaiting'
  | 'loginComplete' | 'loginCompleteNoAccount' | 'loginFailed' | 'loginHaveAccounts' | 'loginIdle'
  | 'keySection' | 'keyPlaceholder' | 'keyAliasLabel' | 'keyAliasPlaceholder' | 'keyAliasHint'
  | 'keyBaseUrlLabel' | 'keyBaseUrlPlaceholder' | 'keyHint' | 'keySaving' | 'keySave' | 'keyTest',
  string
> & { cancel?: string }

export function KeyPoolAccountCard<Account extends PoolAccountSummaryDto>({
  prefix, idPrefix, inputClassName, defaultAlias, accounts, labels: t, section, showQuota, keyHintExtra, onRelogin, renderDetails,
}: {
  prefix: string; idPrefix: string; inputClassName: string; defaultAlias: string
  accounts: Account[]; labels: KeyPoolAccountLabels; section: KeyPoolController
  showQuota?: boolean; keyHintExtra?: React.ReactNode
  onRelogin?: (accountId: string) => void; renderDetails(account: Account): React.ReactNode
}): React.ReactElement | null {
  const pool = section.status?.pool
  if (pool === undefined) return null
  const { busy, busyAny, loginFlow, showKeyForm } = section
  return (
    <AccountPoolSection
      accounts={accounts}
      activeAccountId={pool.activeAccountId}
      rotationStrategy={pool.rotationStrategy}
      labels={t}
      busy={busy}
      showQuota={showQuota}
      onLogin={section.startLogin}
      loginBusyLabel={t.loggingIn}
      onRelogin={onRelogin ?? section.startLogin}
      onSetPrimary={section.setPrimary}
      onDelete={section.deleteAccount}
      onClearCooldown={section.clearCooldown}
      onSetStrategy={section.setStrategy}
      renderAccountActions={(account) => (
        <button className="dsha-btn" disabled={busyAny} onClick={() => section.testStored(account.id)}>
          {busy === 'test:' + account.id ? t.keyTesting : t.testSavedKey}
        </button>
      )}
      renderDetails={renderDetails}
      renderLoginActions={() => (
        <div className="dsha-account-add-actions" style={{ display: 'flex', gap: 8 }}>
          <button className="dsha-btn dsha-btn-primary" disabled={busyAny || loginFlow?.status === 'pending'} onClick={section.startLogin}>
            {busy === 'login' || loginFlow?.status === 'pending' ? t.loggingIn : t.login}
          </button>
          <button className="dsha-btn" disabled={busyAny} onClick={() => section.setShowKeyForm((v) => !v)}>{t.useApiKey}</button>
        </div>
      )}
    >
      {loginFlow !== null && loginFlow.status !== 'idle' && loginFlow.status !== 'cancelled' && (
        <div className={`${prefix}-flow`}>
          {loginFlow.status === 'pending' && (
            <>
              <p className="dsha-muted" style={{ fontSize: 12 }}>{t.loginHint}</p>
              <div className={`${prefix}-login-row`}>
                <span className={`${prefix}-login-code`} aria-label={t.loginCode}>{loginFlow.userCode}</span>
                <a className="dsha-btn" href={loginFlow.verificationUri} target="_blank" rel="noreferrer">{t.loginOpen}</a>
                <button className="dsha-btn" disabled={busyAny} onClick={section.cancelLogin}>{t.loginCancel}</button>
              </div>
              <p className="dsha-muted" style={{ fontSize: 12 }}>{t.loginWaiting}</p>
            </>
          )}
          {loginFlow.status === 'complete' && (
            <p className="dsha-muted" style={{ fontSize: 12 }}>
              {accounts.length > 0
                ? t.loginComplete.replace('{account}', loginFlow.accountAlias === '' ? defaultAlias : loginFlow.accountAlias)
                : t.loginCompleteNoAccount}
            </p>
          )}
          {loginFlow.status === 'failed' && <p className={`${prefix}-warning`}>{t.loginFailed.replace('{detail}', loginFlow.error)}</p>}
        </div>
      )}
      {(loginFlow === null || loginFlow.status === 'idle' || loginFlow.status === 'cancelled') && (
        <div className={`${prefix}-paste`}>
          <span className={`dsha-muted ${prefix}-paste-note`}>
            {accounts.length > 0 ? t.loginHaveAccounts.replace('{count}', String(accounts.length)) : t.loginIdle}
          </span>
        </div>
      )}
      {showKeyForm && (
        <div className={`${prefix}-keyform`}>
          <label className="dsha-label" htmlFor={`${idPrefix}-key`}>{t.keySection}</label>
          <input id={`${idPrefix}-key`} className={inputClassName} type="password" value={section.key} placeholder={t.keyPlaceholder} autoComplete="off" onChange={(e) => section.setKey(e.target.value)} />
          <label className="dsha-label" htmlFor={`${idPrefix}-alias`}>{t.keyAliasLabel}</label>
          <input id={`${idPrefix}-alias`} className={inputClassName} value={section.alias} placeholder={t.keyAliasPlaceholder} onChange={(e) => section.setAlias(e.target.value)} />
          <p className="dsha-muted" style={{ fontSize: 12 }}>{t.keyAliasHint}</p>
          <label className="dsha-label" htmlFor={`${idPrefix}-baseurl`}>{t.keyBaseUrlLabel}</label>
          <input id={`${idPrefix}-baseurl`} className={inputClassName} value={section.keyBaseURL} placeholder={t.keyBaseUrlPlaceholder} onChange={(e) => section.setKeyBaseURL(e.target.value)} />
          <p className="dsha-muted" style={{ fontSize: 12 }}>{t.keyHint}{keyHintExtra}</p>
          <div className={`${prefix}-keyrow`}>
            <button className="dsha-btn dsha-btn-primary" disabled={busyAny || section.key.trim() === ''} onClick={section.addKey}>{busy === 'add' ? t.keySaving : t.keySave}</button>
            <button className="dsha-btn" disabled={busyAny || section.key.trim() === ''} onClick={section.testTypedKey}>{busy === 'test-key' ? t.keyTesting : t.keyTest}</button>
            <button className="dsha-btn" disabled={busyAny} onClick={() => section.setShowKeyForm(false)}>{t.cancel ?? 'Cancel'}</button>
          </div>
        </div>
      )}
    </AccountPoolSection>
  )
}

export function KeyPoolModelsCard({
  labels: t, section, items, emptyText, groupByVendor, beforeList, beforeChecklist, afterChecklist,
}: {
  labels: Record<'modelsSection' | 'catalogSyncing' | 'catalogSync' | 'modelsHint' | 'selectAll' | 'unselectAll' | 'modelChecklistCount' | 'noModels', string>
  section: KeyPoolController; items: ModelChecklistItem[]; emptyText: string
  groupByVendor: boolean | ModelChecklistGrouping
  beforeList?: React.ReactNode; beforeChecklist?: React.ReactNode; afterChecklist?: React.ReactNode
}): React.ReactElement {
  const statusReady = section.status !== null
  return (
    <section className="dsha-group">
      <div className="dsha-grouphead">
        <h3>{t.modelsSection}</h3>
        <button className="dsha-btn" disabled={section.busyAny} onClick={section.refreshCatalog}>
          {section.busy === 'catalog' ? t.catalogSyncing : t.catalogSync}
        </button>
      </div>
      <p className="dsha-muted" style={{ fontSize: 12 }}>{t.modelsHint}</p>
      {beforeList}
      {statusReady && items.length === 0 && <div className="dsha-empty">{emptyText}</div>}
      {statusReady && items.length > 0 && (
        <>
          {beforeChecklist}
          <ModelChecklist
            items={items}
            busy={section.busyAny}
            onToggle={section.toggleModel}
            onToggleAll={section.setAllModels}
            onToggleGroup={section.setModelGroup}
            groupByVendor={groupByVendor}
            labels={{ selectAll: t.selectAll, clearAll: t.unselectAll, countTemplate: t.modelChecklistCount, list: t.modelsSection }}
          />
          {section.enabledModels.length === 0 && <p className="dsha-muted" style={{ fontSize: 12 }}>{t.noModels}</p>}
          {afterChecklist}
        </>
      )}
    </section>
  )
}

export function KeyPoolContextCard({ labels: t, section }: {
  labels: Record<'contextSection' | 'contextHint' | 'contextOverridden' | 'tokens' | 'contextSave' | 'contextSaving' | 'contextReset' | 'contextResetAll' | 'contextEmpty', string>
  section: KeyPoolController
}): React.ReactElement {
  const models = section.status?.models ?? []
  return (
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div>
      <p className="dsha-muted" style={{ fontSize: 12 }}>{t.contextHint}</p>
      <ContextWindowEditor
        rows={section.enabledModels.map((model) => ({
          id: model.id,
          name: model.name,
          draft: section.drafts[model.id] ?? formatCapacity(model.contextWindow),
          ...(model.contextWindowOverride === undefined ? {} : { meta: `· ${t.contextOverridden}` }),
          hasOverride: model.contextWindowOverride !== undefined,
          saving: section.busy === 'ctx:' + model.id,
        }))}
        labels={{ tokens: t.tokens, save: t.contextSave, saving: t.contextSaving, reset: t.contextReset, resetAll: t.contextResetAll, empty: t.contextEmpty }}
        busy={section.busyAny}
        overrideCount={models.filter((model) => model.contextWindowOverride !== undefined).length}
        onDraftChange={(id, value) => section.setDrafts((current) => ({ ...current, [id]: value }))}
        onCommit={section.commitContext}
        onReset={section.resetContext}
        onResetAll={section.resetAllContext}
      />
    </section>
  )
}

export function KeyPoolUsageCard({ labels: t, section, children }: {
  labels: Record<'usageSection' | 'usageRefreshing' | 'usageRefresh' | 'usageHint', string>
  section: KeyPoolController; children: React.ReactNode
}): React.ReactElement {
  return (
    <section className="dsha-group">
      <div className="dsha-grouphead">
        <h3>{t.usageSection}</h3>
        <button className="dsha-btn" disabled={section.busyAny} onClick={section.refreshUsage}>
          {section.busy === 'usage' ? t.usageRefreshing : t.usageRefresh}
        </button>
      </div>
      <p className="dsha-muted" style={{ fontSize: 12 }}>{t.usageHint}</p>
      {children}
    </section>
  )
}

export interface KeyPoolSettingField {
  id: string; label: string; value: string; kind: 'mono' | 'num'; onChange(value: string): void
}

export function baseSettingFields<Form extends BaseSettingsForm>(
  idPrefix: string,
  t: Record<'baseURL' | 'defaultContextWindow' | 'defaultMaxTokens' | 'maxConcurrentRequests' | 'streamIdleTimeoutMs', string>,
  form: Form,
  setForm: (next: Form) => void,
): KeyPoolSettingField[] {
  return [
    { id: `${idPrefix}-baseurl-setting`, label: t.baseURL, value: form.baseURL, kind: 'mono', onChange: (baseURL) => setForm({ ...form, baseURL }) },
    { id: `${idPrefix}-default-window`, label: t.defaultContextWindow, value: form.defaultContextWindow, kind: 'num', onChange: (defaultContextWindow) => setForm({ ...form, defaultContextWindow }) },
    { id: `${idPrefix}-default-max`, label: t.defaultMaxTokens, value: form.defaultMaxTokens, kind: 'num', onChange: (defaultMaxTokens) => setForm({ ...form, defaultMaxTokens }) },
    { id: `${idPrefix}-concurrency`, label: t.maxConcurrentRequests, value: form.maxConcurrentRequests, kind: 'num', onChange: (maxConcurrentRequests) => setForm({ ...form, maxConcurrentRequests }) },
    { id: `${idPrefix}-idle`, label: t.streamIdleTimeoutMs, value: form.streamIdleTimeoutMs, kind: 'num', onChange: (streamIdleTimeoutMs) => setForm({ ...form, streamIdleTimeoutMs }) },
  ]
}

export function KeyPoolAdvancedCard({ prefix, inputClassName, labels: t, section, fields, extraRow, footer }: {
  prefix: string; inputClassName: string
  labels: Record<'advancedSection' | 'saveSettings' | 'savingSettings', string>
  section: KeyPoolController; fields: readonly KeyPoolSettingField[]
  extraRow?: React.ReactNode; footer?: React.ReactNode
}): React.ReactElement {
  return (
    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.advancedSection}</h3></div>
      {fields.map((field) => (
        <div className="dsha-row" key={field.id}>
          <label className="dsha-label" htmlFor={field.id}>{field.label}</label>
          <input id={field.id} className={`${inputClassName} ${prefix}-adv-control ${prefix}-adv-${field.kind}`} value={field.value} onChange={(e) => field.onChange(e.target.value)} />
        </div>
      ))}
      {extraRow}
      <div className="dsha-actions">
        <button className="dsha-btn dsha-btn-primary" disabled={section.busyAny} onClick={section.saveSettings}>
          {section.busy === 'settings' ? t.savingSettings : t.saveSettings}
        </button>
      </div>
      {footer}
    </section>
  )
}
