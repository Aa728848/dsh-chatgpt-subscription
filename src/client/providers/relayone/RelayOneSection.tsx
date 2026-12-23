import React from 'react'
import {
  RELAYONE_DEFAULT_ENDPOINT,
  RELAYONE_ENDPOINTS,
  RELAYONE_PROTOCOLS,
  RELAYONE_REASONING_EFFORTS,
  isRelayOneEndpointId,
  isRelayOneReasoningEffort,
  type RelayOneReasoningEffort,
  type RelayOneQuotaDto,
} from '../../../shared/relayone-contracts.ts'
import { AccountPoolSection } from '../../common/AccountPoolSection.tsx'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { quotaLevel } from '../../common/ComposerQuotaBadge.tsx'
import { formatCapacity } from '../../common/format.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { AccountProtocolSelect, LineProtocolSection } from '../../common/LineProtocolSection.tsx'
import { isAccountProtocolMode, isProtocolMode } from '../../../shared/protocol-preference.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_RELAYONE, zh, type RelayOneLocaleKey } from './locales.ts'
import { useRelayOneSection, type RelayOneSectionProps } from './useRelayOneSection.ts'
import { relayOneQuotaAccountText, relayOneQuotaIsUnlimited } from './quota-format.ts'

const EFFORT_KEYS: Record<RelayOneReasoningEffort, RelayOneLocaleKey> = {
  none: 'effortNone', minimal: 'effortMinimal', low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}

/** The active key's quota, drawn in the same card language as every other line. */
function RelayOneKeyQuota({ quota, labels }: { quota: RelayOneQuotaDto; labels: typeof zh }): React.JSX.Element | null {
  const text = relayOneQuotaAccountText(quota)
  if (text === null) return null
  const unlimited = relayOneQuotaIsUnlimited(quota)
  const remaining = quota.remainingPercent === null ? null : Math.max(0, Math.min(100, quota.remainingPercent))
  const level = quotaLevel(remaining ?? 100)
  const stale = quota.state === 'stale'
  return <div className="dsha-account-quota dshro-key-quota" title={quota.error ?? undefined}>
    <div className="dsha-account-quota-head">
      <span>{labels.quotaLabel}</span>
      {stale && <em>{labels.quotaStale}</em>}
    </div>
    <div className="dsha-account-quota-row" data-level={level}>
      <span className="dsha-account-quota-name">{labels.quotaAvailable}</span>
      {remaining !== null && <span className="dsha-account-quota-track" role="progressbar" aria-label={labels.quotaLabel + ': ' + text} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} aria-valuetext={text}>
        <i className="dsha-account-quota-fill" style={{ width: `${remaining}%` }} />
      </span>}
      <span className="dsha-account-quota-value">{text}</span>
      {unlimited && <span className="dsha-account-quota-meta">{labels.quotaUnlimited}</span>}
    </div>
  </div>
}

export function RelayOneSection(props: RelayOneSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_RELAYONE, zh)
  const view = useRelayOneSection(props)
  const { status, busy } = view
  if (view.loading && status === null) return <div className="dsha-empty">{t.catalogLoading}</div>
  const models = status?.models ?? []
  const media = status?.mediaModels ?? []
  const images = media.filter(model => model.kind === 'image')
  const videos = media.filter(model => model.kind === 'video')
  const enabledModels = models.filter(model => model.enabled)
  const protocolOptions = [
    { value: 'openai-responses', label: t.protocolResponses },
    { value: 'openai-chat', label: t.protocolChat },
    { value: 'anthropic', label: t.protocolAnthropic },
  ]
  return <div className="dsha-page dshro-page" data-provider="relayone">
    <div className="dshro-account">
      <AccountPoolSection
        accounts={status?.accounts ?? []}
        activeAccountId={status?.activeAccountId}
        rotationStrategy={status?.rotationStrategy ?? 'sequential'}
        labels={t}
        description={t.pageDesc}
        busy={busy}
        onLogin={() => undefined}
        renderLoginActions={() => (
          <div className="dsha-actions">
            <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.testConnection()}>{busy === 'connection' ? t.testingConnection : t.testConnection}</button>
            {status?.authenticated && <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.removeKey()}>{busy === 'remove-key' ? t.removingKey : t.removeKey}</button>}
          </div>
        )}
        onSetPrimary={id => void view.accountAction('set-primary', 'set-primary', { accountId: id })}
        onDelete={id => void view.accountAction('delete', 'delete', { accountId: id })}
        onClearCooldown={id => void view.accountAction('clear-cooldown', 'clear-cooldown', { accountId: id })}
        onRelogin={id => void view.accountAction('clear-auth', 'clear-auth', { accountId: id })}
        onSetStrategy={() => undefined}
        showStrategy={false}
        omitDetails={['email', 'expires']}
        renderDetails={account => (
          <AccountProtocolSelect
            lineLabel={t.accountProtocol}
            accountLabel={account.alias || account.id}
            inheritLabel={t.accountProtocolInherit}
            autoLabel={t.protocolAuto}
            value={status?.accountProtocols?.[account.id] ?? 'inherit'}
            options={protocolOptions}
            disabled={busy !== null}
            onChange={value => {
              if (isAccountProtocolMode(value, RELAYONE_PROTOCOLS)) void view.setAccountProtocol(account.id, value).catch(() => undefined)
            }}
          />
        )}
        renderQuota={account => {
          const quota = status?.quota
          const activeId = status?.activeAccountId ?? status?.accounts.find(candidate => candidate.isPrimary)?.id
          if (account.id !== activeId || quota === undefined) return null
          return <RelayOneKeyQuota quota={quota} labels={t} />
        }}
        renderAccountActions={account => (
          // Switching keys is the feature: this line never rotates on its own,
          // so the chosen key is what every request uses until it is changed.
          account.id === status?.activeAccountId ? null : (
            <button
              className="dsha-btn dsha-btn-primary"
              disabled={busy !== null}
              onClick={() => void view.accountAction('use:' + account.id, 'use', { accountId: account.id })}
            >
              {busy === 'use:' + account.id ? t.switchingKey : t.useKey}
            </button>
          )
        )}
      >
        <p className="dsha-muted">{status?.authenticated ? t.keyConfigured : t.keyMissing}</p>
        <div className="dshro-key-row">
          <input className="dsha-select" type="password" autoComplete="off" aria-label={t.keySection} placeholder={t.keyPlaceholder} value={view.keyValue} disabled={busy !== null} onChange={event => view.setKeyValue(event.currentTarget.value)} onKeyDown={event => { if (event.key === 'Enter') void view.saveKey() }} />
          <button className="dsha-btn" disabled={busy !== null || view.keyValue.trim() === ''} onClick={() => void view.testKey()}>{busy === 'test-key' ? t.testingConnection : t.testConnection}</button>
          <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || view.keyValue.trim() === ''} onClick={() => void view.saveKey()}>{busy === 'key' ? t.savingKey : t.saveKey}</button>
        </div>
        <p className="dsha-muted">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
        {view.connection !== null && <p className={view.connection.connected ? 'dsha-muted' : 'dsha-notice'}>{view.connection.connected
          ? t.connectionOk + ' · ' + t.latency.replace('{ms}', String(view.connection.latencyMs)) + ' · ' + t.modelCount.replace('{count}', String(view.connection.modelCount))
          : t.connectionFailed + ': ' + (view.connection.error ?? '—')}</p>}
        {status?.authenticated && <div className="dsha-row"><span className="dsha-label">{t.storagePath}</span><span className="dsha-value">{status.storagePath}</span></div>}
      </AccountPoolSection>
    </div>

    <section className="dsha-group dshro-endpoint">
      <div className="dsha-grouphead"><h3>{t.endpointSection}</h3></div>
      <div className="dsha-pref-row"><div><strong>{t.endpointLabel}</strong><p className="dsha-muted">{busy === 'endpoint' ? t.switchingEndpoint : t.endpointHint}</p></div><select className="dsha-select" aria-label={t.endpointLabel} value={status?.endpoint ?? RELAYONE_DEFAULT_ENDPOINT} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; if (isRelayOneEndpointId(value)) void view.setEndpoint(value).catch(() => undefined) }}>
        {RELAYONE_ENDPOINTS.map(endpoint => <option key={endpoint.id} value={endpoint.id}>{(endpoint.route === 'cloudflare' ? t.endpointCloudflare : t.endpointDirect) + ' · ' + new URL(endpoint.origin).host}</option>)}
      </select></div>
    </section>

    <LineProtocolSection
      heading={t.protocolSection}
      label={t.protocolLabel}
      hint={t.protocolHint}
      autoLabel={t.protocolAuto}
      value={status?.protocol ?? 'auto'}
      options={protocolOptions}
      disabled={busy !== null}
      onChange={value => {
        if (isProtocolMode(value, RELAYONE_PROTOCOLS)) void view.setProtocol(value).catch(() => undefined)
      }}
    />

    <section className="dsha-group dshro-models">
      <div className="dsha-grouphead"><h3>{t.modelsSection}</h3><div className="dsha-actions"><button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.refreshCatalog()}>{busy === 'catalog' ? t.refreshingCatalog : t.refreshCatalog}</button></div></div>
      <p className="dsha-muted">{t.modelsHint}</p>
      {status?.catalog.error && <p className="dsha-notice">{t.catalogError}: {status.catalog.error}</p>}
      {status?.catalog.state === 'stale' && <p className="dsha-muted">{t.catalogStale}</p>}
      {models.length === 0
        ? <div className="dsha-empty">{status?.authenticated ? t.catalogLoading : t.catalogEmpty}</div>
        : <ModelChecklist items={models.map(model => ({ id: model.id, name: model.name, hint: model.hint, enabled: model.enabled }))} busy={busy !== null} onToggle={view.toggleModel} onToggleAll={view.setAllModels} onToggleGroup={view.setModelGroup} groupByVendor labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.modelsSection }} />}
      <p className="dsha-muted">{t.selectionHint}</p>
    </section>

    <section className="dsha-group dshro-reasoning">
      <div className="dsha-grouphead"><h3>{t.reasoningSection}</h3></div>
      <div className="dsha-pref-row"><div><strong>{t.defaultEffort}</strong><p className="dsha-muted">{t.effortHint}</p></div><select className="dsha-select" aria-label={t.defaultEffort} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; void view.setDefaultEffort(isRelayOneReasoningEffort(value) ? value : null).catch(() => undefined) }}>
        <option value="">{t.effortDefault}</option>{RELAYONE_REASONING_EFFORTS.map(effort => <option key={effort} value={effort}>{t[EFFORT_KEYS[effort]]}</option>)}
      </select></div>
    </section>

    <section className="dsha-group dshro-media">
      <div className="dsha-grouphead"><h3>{t.mediaSection}</h3></div>
      <p className="dsha-muted">{t.mediaHint}</p>
      <div className="dsha-pref-row"><div><strong>{t.imageTools}</strong><p className="dsha-muted">{t.imageToolsHint}</p></div><input type="checkbox" role="switch" className="dsha-switch" aria-label={t.imageTools} checked={status?.imageTools === true} disabled={busy !== null || status?.enabled === false} onChange={event => void view.setImageTools(event.currentTarget.checked)} /></div>
      {media.length === 0 ? <div className="dsha-empty">{t.mediaEmpty}</div> : <>
        <div className="dsha-pref-row dshro-media-row"><div><strong>{t.imageModel}</strong></div><select className="dsha-select" aria-label={t.imageModel} value={status?.imageModel ?? ''} disabled={busy !== null || images.length === 0} onChange={event => void view.setImageModel(event.currentTarget.value || null).catch(() => undefined)}>
          <option value="">{t.mediaAuto}</option>{images.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
        </select></div>
        <div className="dsha-pref-row dshro-media-row"><div><strong>{t.videoModel}</strong></div><select className="dsha-select" aria-label={t.videoModel} value={status?.videoModel ?? ''} disabled={busy !== null || videos.length === 0} onChange={event => void view.setVideoModel(event.currentTarget.value || null).catch(() => undefined)}>
          <option value="">{t.mediaAuto}</option>{videos.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
        </select></div>
      </>}
      <details className="dshro-details"><summary>{t.moreNotes}</summary><p>{t.protocolNote}</p><p>{t.mediaNote}</p><p><a href="https://z1rry.cyou/docs" target="_blank" rel="noreferrer">{t.docs}</a><a href="https://z1rry.cyou/dashboard" target="_blank" rel="noreferrer">{t.dashboard}</a></p></details>
    </section>

    <section className="dsha-group dshro-context">
      <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div><p className="dsha-muted">{t.contextHint}</p>
      <ContextWindowEditor rows={enabledModels.map(model => ({ id: model.id, name: model.name, draft: view.contextDrafts[model.id] ?? '', meta: model.contextWindow !== model.defaultContextWindow ? formatCapacity(model.contextWindow) : undefined, inputLabel: model.name + ' ' + t.contextSection, hasOverride: status?.contextWindowOverrides[model.id] !== undefined, saving: view.savingModel === model.id }))} labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }} busy={busy !== null} overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length} metaClassName="dshro-model-meta" onDraftChange={view.setContextDraft} onCommit={id => void view.saveContextWindow(id)} onReset={id => void view.resetContextWindow(id)} onResetAll={() => void view.resetAllContextWindows().catch(() => undefined)} />
    </section>
    <LineProxySection line="relayone" />
    {view.error !== null && <div className="dsha-error">{view.error}</div>}
  </div>
}
