import React, { useCallback, useEffect, useState } from 'react'
import { AccountPoolSection } from '../../common/AccountPoolSection.tsx'
import { ContextWindowEditor, contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { createLineApi } from '../../common/line-api.ts'
import { formatCapacity, parsePositiveCapacity } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { modelVendorGroup, nextGroupSelection } from '../../common/model-vendors.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import {
  COPILOT_DEVICE_LOGIN_URL,
  COPILOT_REASONING_EFFORTS,
  type CopilotReasoningEffort,
  type CopilotSettingsUpdateDto,
  type CopilotWebStatus,
} from '../../../shared/copilot-contracts.ts'
import { NS_COPILOT, zh } from './locales.ts'

const api = createLineApi('/copilot/api', 'GitHub Copilot')
/** Device-flow polling cadence; GitHub's device grant uses a five-second interval. */
const LOGIN_POLL_MS = 5_000

export interface CopilotSectionProps {
  onModelChange?: () => void
  loadModelDirectory?: () => void
  /** Injected in tests; production reads the host route. */
  load?: () => Promise<CopilotWebStatus>
}

/** The Copilot settings card. A flow is process-local, so `idle` with a populated pool renders
 * "the pool already holds n" rather than "signed out". Same shape as every other card in this
 * plugin: the account pool heading row owns the sign-in entry points, models go through the
 * shared checklist, and the reasoning and context controls sit in one row.
 */
export function CopilotSection(props: CopilotSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_COPILOT, zh)
  const [status, setStatus] = useState<CopilotWebStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const authenticated = status?.authenticated === true

  const applyStatus = useCallback((next: CopilotWebStatus) => {
    setStatus(next)
    setContextDrafts(contextDraftsFor(next))
  }, [])

  const load = useCallback(async () => {
    try { setError(null); applyStatus(await (props.load ?? (() => api.get<CopilotWebStatus>('/status')))()) }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setLoading(false) }
  }, [applyStatus, props.load])

  useEffect(() => { void load() }, [load])

  const loginStatus = status?.login.status
  useEffect(() => {
    if (loginStatus !== 'pending') return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      try {
        const next = await api.post<CopilotWebStatus['login']>('/login/poll', {})
        if (disposed) return
        setError(null)
        if (next.status === 'pending') {
          timer = setTimeout(() => void poll(), LOGIN_POLL_MS)
        } else {
          await load()
        }
      } catch (cause) {
        if (disposed) return
        setError(cause instanceof Error ? cause.message : String(cause))
        timer = setTimeout(() => void poll(), LOGIN_POLL_MS)
      }
    }
    void poll()
    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [loginStatus, load])

  const commit = useCallback(async (kind: string, action: () => Promise<CopilotWebStatus>, notify = true) => {
    try {
      setBusy(kind); setError(null)
      applyStatus(await action())
      if (notify) props.onModelChange?.()
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(null) }
  }, [applyStatus, props.onModelChange])

  const startSignIn = async (): Promise<void> => {
    try {
      setBusy('login'); setError(null)
      const flow = await api.post<CopilotWebStatus['login']>('/login/start', {})
      if (flow.verificationUri !== null) window.open(flow.verificationUri, '_blank', 'noopener')
      await load()
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(null) }
  }

  const cancelSignIn = () => commit('cancel', () => api.post<CopilotWebStatus>('/login/cancel', {}), false)
  const accountAction = (action: string, accountId?: string) => commit('account', () => api.post<CopilotWebStatus>('/accounts', { action, accountId }))
  const saveSettings = (patch: CopilotSettingsUpdateDto, kind = 'settings') => commit(kind, () => api.post<CopilotWebStatus>('/settings', patch))

  const setModelGroup = (ids: string[], enabled: boolean) => {
    if (status === null) return
    const current = status.models.filter(model => model.enabled).map(model => model.id)
    void saveSettings({ enabledModelIds: nextGroupSelection(current, ids, enabled) })
  }
  const setAllModels = (enabled: boolean) => {
    if (status !== null) void saveSettings({ enabledModelIds: enabled ? status.models.map(model => model.id) : [] })
  }

  const saveContext = async (id: string): Promise<void> => {
    const parsed = parsePositiveCapacity(contextDrafts[id] ?? '')
    if (parsed === null) { setError(t.contextWindowHint); return }
    setSavingModel(id)
    await commit('context', () => api.post<CopilotWebStatus>('/settings', { contextWindowOverrides: { [id]: parsed } }), false)
    setSavingModel(null)
  }
  const resetContext = async (id: string): Promise<void> => {
    setSavingModel(id)
    await commit('context', () => api.post<CopilotWebStatus>('/settings', { contextWindowOverrides: { [id]: null } }), false)
    setSavingModel(null)
  }
  const resetAllContexts = async (): Promise<void> => {
    if (status === null || !window.confirm(t.contextWindowResetAllConfirm)) return
    await commit('context', () => api.post<CopilotWebStatus>('/settings', {
      contextWindowOverrides: Object.fromEntries(Object.keys(status.contextWindowOverrides).map(id => [id, null])),
    }), false)
  }

  if (loading) return <div className="dsha-page"><div className="dsha-empty">{t.loading}</div></div>
  const models = status?.models ?? []
  const enabledModels = models.filter(model => model.enabled)
  const offeredEfforts = COPILOT_REASONING_EFFORTS.filter(effort => enabledModels.some(model => model.reasoningEfforts.includes(effort)))
  const effortLabel = (effort: CopilotReasoningEffort): string => ({ low: t.effortLow, medium: t.effortMedium, high: t.effortHigh, xhigh: t.effortXhigh, max: t.effortMax })[effort]
  const login = status?.login
  const pending = login?.status === 'pending'
  const routeNote = status?.serving === false && status.conflict !== null
    ? t.routeConflict.replace('{detail}', status.conflict)
    : t.routeOwned

  return <div className="dsha-page dshcp-page" data-provider="copilot">
    <AccountPoolSection
      accounts={status?.accounts ?? []}
      activeAccountId={status?.activeAccountId}
      rotationStrategy={status?.rotationStrategy ?? 'sequential'}
      busy={busy}
      labels={t}
      onLogin={() => void startSignIn()}
      renderLoginActions={() => pending
        ? <button className="dsha-btn" disabled={busy !== null} onClick={() => void cancelSignIn()}>{t.cancelSignIn}</button>
        : <button className="dsha-btn dsha-btn-primary" disabled={busy !== null} onClick={() => void startSignIn()}>{busy === 'login' ? t.signInPending : t.signIn}</button>}
      renderDetails={() => <span>{t.authMethod}: {t.authMethodOauth}</span>}
      onSetPrimary={(accountId) => void accountAction('set-primary', accountId)}
      onDelete={(accountId) => void accountAction('delete', accountId)}
      onClearCooldown={(accountId) => void accountAction('clear-cooldown', accountId)}
      onRelogin={(accountId) => void accountAction('relogin', accountId)}
      onSetStrategy={(strategy: AccountRotationStrategy) => void saveSettings({ selectedAccountId: status?.selectedAccountId ?? null }, '')}
      showQuota
      omitDetails={['expires']}
    >
      {pending && <div className="dshcp-login">
        <span className="dsha-label">{t.signInCode}</span>
        <span className="dshcp-code">{login?.userCode ?? ''}</span>
        <a href={login?.verificationUri ?? COPILOT_DEVICE_LOGIN_URL} target="_blank" rel="noreferrer">{t.signInOpen}</a>
      </div>}
      {login?.status === 'error' && login.error !== null && <p className="dsha-notice">{login.error}</p>}
      {status?.quotaError !== null && status?.quotaError !== undefined && <p className="dsha-notice">{status.quotaError}</p>}
      <div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || !authenticated} onClick={() => void commit('catalog', () => api.post<CopilotWebStatus>('/accounts/refresh', {}), false)}>{busy === 'catalog' ? t.refreshingCatalog : t.refreshCatalog}</button>
        <button className="dsha-btn" disabled={busy !== null || !authenticated} onClick={() => void commit('quota', () => api.post<CopilotWebStatus>('/accounts/refresh', {}), false)}>{busy === 'quota' ? t.refreshingQuota : t.refreshQuota}</button>
      </div>
      {status !== null && (status.accounts.length === 0 ? <div className="dsha-empty">{t.signedOut}</div>
        : <p className="dsha-muted">{t.poolHolds.replace('{count}', String(status.accounts.length))}</p>)}
    </AccountPoolSection>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.modelsSection}</h3></div>
      <p className="dsha-muted dsha-models-hint">{t.modelsHint}</p>
      {models.length === 0
        ? <div className="dsha-empty">{t.signIn}</div>
        : <ModelChecklist items={models.map(model => ({ id: model.id, name: model.name, hint: model.hint, enabled: model.enabled, group: modelVendorGroup(model.id, t.otherGroup) }))} busy={busy !== null} onToggle={(id, enabled) => setModelGroup([id], enabled)} onToggleAll={setAllModels} onToggleGroup={setModelGroup} groupByVendor labels={{ selectAll: t.selectAll, clearAll: t.unselectAll, list: t.modelsSection }} />}
    </section>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.enhanced}</h3></div>
      <div className="dsha-pref-row"><div><strong>{t.defaultReasoningEffort}</strong><p className="dsha-muted">{t.defaultReasoningEffortHint}</p></div>
        <select className="dsha-select" aria-label={t.defaultReasoningEffort} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={event => {
          const value = event.currentTarget.value
          void saveSettings({ defaultReasoningEffort: value === '' ? null : value as CopilotReasoningEffort })
        }}>
          <option value="">{t.defaultEffortAuto}</option>
          {offeredEfforts.map(effort => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
        </select>
      </div>
      <ContextWindowEditor
        rows={enabledModels.map(model => ({ id: model.id, name: model.name, draft: contextDrafts[model.id] ?? formatCapacity(model.defaultContextWindow), meta: model.contextWindow > model.defaultContextWindow ? formatCapacity(model.contextWindow) : undefined, inputLabel: model.name, hasOverride: status?.contextWindowOverrides[model.id] !== undefined, saving: savingModel === model.id }))}
        labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.contextWindowReset, resetAll: t.contextWindowResetAll, empty: t.contextWindowNoneEnabled }}
        busy={busy !== null} overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length}
        onDraftChange={(id, draft) => setContextDrafts(current => ({ ...current, [id]: draft }))}
        onCommit={(id) => void saveContext(id)} onReset={(id) => void resetContext(id)} onResetAll={() => void resetAllContexts()}
      />
    </section>

    <p className="dsha-muted">{routeNote}</p>
    <LineProxySection line="copilot" />
    <details className="dshcp-details"><summary>{t.moreNotes}</summary>
      <p>{t.riskNote}</p>
      <p>{t.storageNote}</p>
    </details>
    {error !== null && <p className="dsha-error" role="alert">{error}</p>}
  </div>
}

export default CopilotSection
