/** Shared settings card shell for multi-endpoint API-key pool lines (ChatGPT API, Claude API). */
import React from 'react'
import type { LineProxyProviderId } from '../../shared/contracts.ts'
import type { AccountPoolLabels } from './account-pool-labels.ts'
import { AccountPoolSection } from './AccountPoolSection.tsx'
import { ApiKeyDetails, ApiKeyPrefSelectRow, type SelectOption } from './ApiKeyLineSection.tsx'
import { ContextWindowEditor } from './ContextWindowEditor.tsx'
import { formatCapacity } from './format.ts'
import { LineProxySection } from './LineProxySection.tsx'
import { ModelChecklist } from './ModelChecklist.tsx'
import type { PooledApiAccountLike, PooledApiPatchBase, PooledApiStatusBase, usePooledApiSection } from './usePooledApiSection.ts'

export type EndpointErrorCode = 'empty' | 'invalid' | 'scheme' | 'credentials' | 'query'

const ENDPOINT_ERROR_KEYS = {
  empty: 'endpointErrorEmpty', invalid: 'endpointErrorInvalid', scheme: 'endpointErrorScheme',
  credentials: 'endpointErrorCredentials', query: 'endpointErrorQuery',
} as const

export type PooledApiLineLabels = AccountPoolLabels & Record<
  | 'loading' | 'title' | 'pageDesc' | 'endpoint' | 'editAccount' | 'testingConnection' | 'testConnection'
  | 'accountAlias' | 'restoreEndpoint' | 'keySection' | 'keyPlaceholder' | 'keyKeepPlaceholder'
  | 'savingKey' | 'saveAccount' | 'cancel' | 'routeConflict' | 'routeOwned'
  | 'connectionOk' | 'latency' | 'modelCount' | 'connectionFailed'
  | 'endpointErrorEmpty' | 'endpointErrorInvalid' | 'endpointErrorScheme' | 'endpointErrorCredentials' | 'endpointErrorQuery'
  | 'modelsSection' | 'refreshingCatalog' | 'refreshCatalog' | 'modelsHint' | 'catalogError' | 'catalogStale'
  | 'catalogLoading' | 'catalogEmpty' | 'selectAll' | 'clearAll' | 'selectionHint'
  | 'reasoningSection' | 'defaultEffort' | 'effortHint' | 'effortDefault'
  | 'optionsSection' | 'optionsHint' | 'moreNotes'
  | 'contextSection' | 'contextHint' | 'tokens' | 'save' | 'saving' | 'reset' | 'resetAll' | 'contextEmpty' | 'invalidCapacity',
  string
>

export interface PooledApiConnectionLike { connected: boolean; latencyMs: number; modelCount: number; error?: string | null }

export type PooledApiSectionViewLike<Account extends PooledApiAccountLike> =
  ReturnType<typeof usePooledApiSection<PooledApiStatusBase<Account>, Account, PooledApiPatchBase, PooledApiConnectionLike, EndpointErrorCode>>['shared'] & {
    toggleModel: (id: string, enabled: boolean) => void
  }

export function PooledApiLineSection<Account extends PooledApiAccountLike>({
  provider, prefix, defaultBaseUrl, labels: t, view,
  beforeKeyRow, afterAccountForm, afterModels,
  effortOptions, onChangeEffort, reasoningExtra, optionsBody, optionNotes,
}: {
  provider: LineProxyProviderId; prefix: string; defaultBaseUrl: string
  labels: PooledApiLineLabels; view: PooledApiSectionViewLike<Account>
  beforeKeyRow?: React.ReactNode; afterAccountForm?: React.ReactNode; afterModels?: React.ReactNode
  effortOptions: readonly SelectOption[]; onChangeEffort: (value: string) => void
  reasoningExtra?: React.ReactNode; optionsBody: React.ReactNode; optionNotes: string[]
}): React.JSX.Element {
  const { status, busy } = view
  if (view.loading && status === null) return <div className="dsha-empty">{t.loading}</div>
  const models = status?.models ?? []
  const enabledModels = models.filter((model) => model.enabled)
  const accounts = [...(status?.accounts ?? [])]
  const resolvedDefaultUrl = status?.defaultBaseUrl ?? defaultBaseUrl
  const onEnterSave = (e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') void view.saveAccount() }

  return (
    <div className={`dsha-page ${prefix}-page`} data-provider={provider}>
      <AccountPoolSection<Account>
        accounts={accounts}
        activeAccountId={status?.activeAccountId}
        rotationStrategy={status?.rotationStrategy ?? 'sequential'}
        busy={busy}
        labels={{ ...t, accountPool: t.title }}
        description={t.pageDesc}
        onLogin={view.openAddAccount}
        onSetPrimary={(id) => void view.accountAction('set-primary', id)}
        onDelete={(id) => void view.accountAction('delete', id)}
        onClearCooldown={(id) => void view.accountAction('clear-cooldown', id)}
        onRelogin={(id) => { const acc = accounts.find((entry) => entry.id === id); if (acc) view.openEditAccount(acc) }}
        onSetStrategy={(strategy) => void view.setStrategy(strategy)}
        omitDetails={['email', 'expires']}
        renderDetails={(entry) => <span>{t.endpoint}: {entry.baseUrl}</span>}
        renderAccountActions={(entry) => (
          <>
            <button className="dsha-btn" disabled={busy !== null} onClick={() => view.openEditAccount(entry)}>{t.editAccount}</button>
            <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.testConnection(entry.id)}>
              {busy === 'connection-' + entry.id ? t.testingConnection : t.testConnection}
            </button>
          </>
        )}
      >
        {view.accountFormOpen && (
          <div className={`${prefix}-account-form`}>
            <div className="dsha-pref-row">
              <div><strong>{t.accountAlias}</strong></div>
              <input className="dsha-select" type="text" aria-label={t.accountAlias} value={view.aliasValue} disabled={busy !== null} onChange={(e) => view.setAliasValue(e.currentTarget.value)} onKeyDown={onEnterSave} />
            </div>
            <div className={`dsha-pref-row ${prefix}-endpoint-row`}>
              <div><strong>{t.endpoint}</strong></div>
              <div className={`${prefix}-endpoint-control`}>
                <input className="dsha-select" type="text" inputMode="url" autoComplete="off" spellCheck={false} aria-label={t.endpoint} aria-invalid={view.endpointError !== null} placeholder={resolvedDefaultUrl} value={view.endpointDraft} disabled={busy !== null} onChange={(e) => view.setEndpointDraft(e.currentTarget.value)} onKeyDown={onEnterSave} />
                <button className="dsha-btn" disabled={busy !== null} onClick={() => view.setEndpointDraft(resolvedDefaultUrl)}>{t.restoreEndpoint}</button>
              </div>
            </div>
            {view.endpointError !== null && <p className={`dsha-error ${prefix}-endpoint-error`} role="alert">{t[ENDPOINT_ERROR_KEYS[view.endpointError]]}</p>}
            {beforeKeyRow}
            <div className={`${prefix}-key-row`}>
              <input className="dsha-select" type="password" autoComplete="off" aria-label={t.keySection} placeholder={view.editingAccountId === null ? t.keyPlaceholder : t.keyKeepPlaceholder} value={view.keyValue} disabled={busy !== null} onChange={(e) => view.setKeyValue(e.currentTarget.value)} onKeyDown={onEnterSave} />
              <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || (view.editingAccountId === null && view.keyValue.trim() === '')} onClick={() => void view.saveAccount()}>
                {busy === 'account' ? t.savingKey : t.saveAccount}
              </button>
              <button className="dsha-btn" disabled={busy !== null} onClick={view.cancelAccountForm}>{t.cancel}</button>
            </div>
          </div>
        )}
        {afterAccountForm}
        <p className="dsha-muted">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
        {view.connection !== null && (
          <p className={view.connection.connected ? 'dsha-muted' : 'dsha-notice'}>
            {view.connection.connected
              ? `${t.connectionOk} · ${t.latency.replace('{ms}', String(view.connection.latencyMs))} · ${t.modelCount.replace('{count}', String(view.connection.modelCount))}`
              : `${t.connectionFailed}: ${view.connection.error ?? '—'}`}
          </p>
        )}
      </AccountPoolSection>

      <section className={`dsha-group ${prefix}-models`}>
        <div className="dsha-grouphead">
          <h3>{t.modelsSection}</h3>
          <div className="dsha-actions">
            <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.refreshCatalog()}>
              {busy === 'catalog' ? t.refreshingCatalog : t.refreshCatalog}
            </button>
          </div>
        </div>
        <p className="dsha-muted">{t.modelsHint}</p>
        {status?.catalog.error && <p className="dsha-notice">{t.catalogError}: {status.catalog.error}</p>}
        {status?.catalog.state === 'stale' && <p className="dsha-muted">{t.catalogStale}</p>}
        {models.length === 0 ? (
          <div className="dsha-empty">{status?.authenticated ? t.catalogLoading : t.catalogEmpty}</div>
        ) : (
          <ModelChecklist
            items={models.map((m) => ({ id: m.id, name: m.name, hint: m.hint, enabled: m.enabled }))}
            busy={busy !== null}
            onToggle={view.toggleModel}
            onToggleAll={view.setAllModels}
            groupByVendor
            labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.modelsSection }}
          />
        )}
        <p className="dsha-muted">{t.selectionHint}</p>
      </section>

      {afterModels}

      <section className={`dsha-group ${prefix}-reasoning`}>
        <div className="dsha-grouphead"><h3>{t.reasoningSection}</h3></div>
        <ApiKeyPrefSelectRow label={t.defaultEffort} hint={t.effortHint} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} emptyOptionLabel={t.effortDefault} options={effortOptions} onChange={onChangeEffort} />
        {reasoningExtra}
      </section>

      <section className={`dsha-group ${prefix}-options`}>
        <div className="dsha-grouphead"><h3>{t.optionsSection}</h3></div>
        <p className="dsha-muted">{t.optionsHint}</p>
        {optionsBody}
        <ApiKeyDetails prefix={prefix} title={t.moreNotes} lines={optionNotes} />
      </section>

      <section className={`dsha-group ${prefix}-context`}>
        <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div>
        <p className="dsha-muted">{t.contextHint}</p>
        <ContextWindowEditor
          rows={enabledModels.map((m) => ({
            id: m.id, name: m.name, draft: view.contextDrafts[m.id] ?? '',
            meta: m.contextWindow !== m.defaultContextWindow ? formatCapacity(m.contextWindow) : undefined,
            inputLabel: m.name + ' ' + t.contextSection,
            hasOverride: status?.contextWindowOverrides[m.id] !== undefined,
            saving: view.savingModel === m.id,
          }))}
          labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }}
          busy={busy !== null}
          overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length}
          metaClassName="dsha-model-meta"
          onDraftChange={view.setContextDraft}
          onCommit={(id) => void view.saveContextWindow(id)}
          onReset={(id) => void view.resetContextWindow(id)}
          onResetAll={() => void view.resetAllContextWindows().catch(() => undefined)}
        />
        {view.capacityInvalid && <div className="dsha-error">{t.invalidCapacity}</div>}
      </section>

      <LineProxySection line={provider} />
      {view.error !== null && <div className="dsha-error">{view.error}</div>}
    </div>
  )
}
