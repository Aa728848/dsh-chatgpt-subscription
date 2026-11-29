import React from 'react'
import {
  LONGCAT_IMAGE_DETAILS,
  LONGCAT_REASONING_EFFORTS,
  isLongcatImageDetail,
  isLongcatReasoningEffort,
  type LongcatReasoningEffort,
} from '../../../shared/longcat-contracts.ts'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { formatCapacity } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { NS_LONGCAT, zh, type LongcatLocaleKey } from './locales.ts'
import { longcatCacheHitRatio, useLongcatSection, type LongcatSectionProps } from './useLongcatSection.ts'

const EFFORT_KEYS: Record<LongcatReasoningEffort, LongcatLocaleKey> = { none: 'effortNone', high: 'effortHigh' }

function more(title: string, lines: string[]): React.JSX.Element {
  return <details className="dshlc-details"><summary>{title}</summary>{lines.map(line => <p key={line}>{line}</p>)}</details>
}

export function LongcatSection(props: LongcatSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_LONGCAT, zh)
  const view = useLongcatSection(props)
  const { status, busy } = view
  if (view.loading && status === null) return <div className="dsha-empty">{t.loading}</div>
  const models = status?.models ?? []
  const enabledModels = models.filter(model => model.enabled)
  const hitRatio = longcatCacheHitRatio(status?.cacheStats ?? null)
  const catalog = status?.catalog
  return <div className="dsha-page dshlc-page" data-provider="longcat">
    <section className="dsha-group dshlc-account">
      <div className="dsha-grouphead"><h3>{t.title}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.testConnection()}>{busy === 'connection' ? t.testingConnection : t.testConnection}</button>
        {status?.authenticated && <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.removeKey()}>{busy === 'remove-key' ? t.removingKey : t.removeKey}</button>}
      </div></div>
      <p className="dsha-muted">{t.pageDesc}</p>
      <div className="dsha-pref-row"><div><strong>{t.enabled}</strong></div><input type="checkbox" aria-label={t.enabled} checked={status?.enabled !== false} disabled={busy !== null} onChange={event => void view.update({ enabled: event.currentTarget.checked }).catch(() => undefined)} /></div>
      <div className="dsha-empty">{status?.authenticated ? t.keyConfigured : t.keyMissing}</div>
      {status?.authenticated && <div className="dsha-row"><span className="dsha-label">{t.storagePath}</span><span className="dsha-value">{status.storagePath}</span></div>}
      <div className="dshlc-key-row">
        <input className="dsha-select" type="password" autoComplete="off" aria-label={t.keySection} placeholder={t.keyPlaceholder} value={view.keyValue} disabled={busy !== null} onChange={event => view.setKeyValue(event.currentTarget.value)} onKeyDown={event => { if (event.key === 'Enter') void view.saveKey() }} />
        <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || view.keyValue.trim() === ''} onClick={() => void view.saveKey()}>{busy === 'key' ? t.savingKey : t.saveKey}</button>
      </div>
      <p className="dsha-muted">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
      {view.connection !== null && <p className={view.connection.connected ? 'dsha-muted' : 'dsha-notice'}>{view.connection.connected ? t.connectionOk + ' · ' + t.latency.replace('{ms}', String(view.connection.latencyMs)) : t.connectionFailed + ': ' + (view.connection.error ?? '—')}</p>}
    </section>

    <section className="dsha-group dshlc-catalog">
      <div className="dsha-grouphead"><h3>{t.catalogSection}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.refreshCatalog()}>{busy === 'catalog' ? t.catalogRefreshing : t.catalogRefresh}</button>
      </div></div>
      <p className="dsha-muted">{t.catalogDesc}</p>
      <div className="dsha-row"><span className="dsha-label">{t.catalogSection}</span><span className="dsha-value">{(catalog?.source === 'live' ? t.catalogLive : t.catalogBundled) + ' · ' + t.catalogCount.replace('{count}', String(catalog?.count ?? models.length))}</span></div>
      {catalog?.fetchedAt != null && <div className="dsha-row"><span className="dsha-label">{t.catalogFetchedAt.replace('{time}', '')}</span><span className="dsha-value">{new Date(catalog.fetchedAt).toLocaleString()}</span></div>}
      {more(t.moreNotes, [t.catalogRefreshHint])}
      <div className="dsha-actions"><a href="https://longcat.chat/platform/api_keys" target="_blank" rel="noreferrer">{t.dashboard}</a> · <a href="https://longcat.chat/platform/docs/zh/api-docs" target="_blank" rel="noreferrer">{t.docsLink}</a></div>
    </section>

    <section className="dsha-group dshlc-thinking">
      <div className="dsha-grouphead"><h3>{t.thinkingSection}</h3></div>
      <div className="dsha-pref-row"><div><strong>{t.defaultEffort}</strong><p className="dsha-muted">{t.effortHint}</p></div><select className="dsha-select" aria-label={t.defaultEffort} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; void view.setDefaultEffort(isLongcatReasoningEffort(value) ? value : null).catch(() => undefined) }}>
        <option value="">{t.effortDefault}</option>{LONGCAT_REASONING_EFFORTS.map(effort => <option key={effort} value={effort}>{t[EFFORT_KEYS[effort]]}</option>)}
      </select></div>
    </section>

    <section className="dsha-group dshlc-models">
      <div className="dsha-grouphead"><h3>{t.modelsSection}</h3></div>
      <p className="dsha-muted">{t.modelsHint}</p>
      <ModelChecklist items={models.map(model => ({ id: model.id, name: model.name, hint: model.hint, enabled: model.enabled }))} busy={busy !== null} onToggle={view.toggleModel} onToggleAll={view.setAllModels} onToggleGroup={view.setModelGroup} groupByVendor labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.modelsSection }} />
      <p className="dsha-muted">{t.selectionHint}</p>
    </section>

    <section className="dsha-group dshlc-context">
      <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div><p className="dsha-muted">{t.contextHint}</p>
      <ContextWindowEditor rows={enabledModels.map(model => ({ id: model.id, name: model.name, draft: view.contextDrafts[model.id] ?? '', meta: model.contextWindow !== model.defaultContextWindow ? formatCapacity(model.contextWindow) : undefined, inputLabel: model.name + ' ' + t.contextSection, hasOverride: status?.contextWindowOverrides[model.id] !== undefined, saving: view.savingModel === model.id }))} labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }} busy={busy !== null} overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length} metaClassName="dshlc-model-meta" onDraftChange={view.setContextDraft} onCommit={id => void view.saveContextWindow(id)} onReset={id => void view.resetContextWindow(id)} onResetAll={() => void view.resetAllContextWindows().catch(() => undefined)} />
    </section>

    <section className="dsha-group dshlc-vision">
      <div className="dsha-grouphead"><h3>{t.visionSection}</h3></div><p className="dsha-muted">{t.visionHint}</p>
      <div className="dsha-pref-row"><div><strong>{t.imageDetail}</strong></div><select className="dsha-select" aria-label={t.imageDetail} value={status?.imageDetail ?? 'auto'} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; if (isLongcatImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) }}>
        {LONGCAT_IMAGE_DETAILS.map(detail => <option key={detail} value={detail}>{detail === 'low' ? t.detailLow : detail === 'high' ? t.detailHigh : t.detailAuto}</option>)}
      </select></div>
    </section>

    <section className="dsha-group dshlc-cache">
      <div className="dsha-grouphead"><h3>{t.cacheSection}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || status?.cacheStats === undefined} onClick={() => void view.resetCache()}>{t.cacheReset}</button>
      </div></div>
      <p className="dsha-muted">{t.cacheDesc}</p>
      <div className="dsha-row"><span className="dsha-label">{t.cacheHitRatio}</span><span className="dsha-value">{hitRatio === null ? t.cacheNoData : Math.round(hitRatio * 100) + '%'}</span></div>
    </section>

    <section className="dsha-group dshlc-quota">
      <div className="dsha-grouphead"><h3>{t.quotaSection}</h3></div>
      <div className="dsha-empty">{t.quotaUnavailable}</div>
      {more(t.moreNotes, [t.quotaUnavailableHint])}
    </section>
    <LineProxySection line="longcat" />
    {view.error !== null && <div className="dsha-error">{view.error}</div>}
  </div>
}

