import React from 'react'
import {
  XIAOMI_MIMO_CACHE_TTLS,
  XIAOMI_MIMO_IMAGE_DETAILS,
  XIAOMI_MIMO_REGIONS,
  isXiaomiMimoRegion,
  XIAOMI_MIMO_REASONING_EFFORTS,
  isXiaomiMimoCacheTtl,
  isXiaomiMimoImageDetail,
  isXiaomiMimoReasoningEffort,
  type XiaomiMimoReasoningEffort,
} from '../../../shared/xiaomi-mimo-contracts.ts'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { formatCapacity } from '../../common/format.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_XIAOMI_MIMO, zh, type XiaomiMimoLocaleKey } from './locales.ts'
import { useMimoSection, type XiaomiMimoSectionProps } from './useMimoSection.ts'

const EFFORT_KEYS: Record<XiaomiMimoReasoningEffort, XiaomiMimoLocaleKey> = {
  none: 'effortNone', minimal: 'effortMinimal', low: 'effortLow', medium: 'effortMedium',
  high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}
function more(title: string, lines: string[]): React.JSX.Element {
  return <details className="dshmimo-details"><summary>{title}</summary>{lines.map(line => <p key={line}>{line}</p>)}</details>
}

export function XiaomiMimoTokenPlanSection(props: XiaomiMimoSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_XIAOMI_MIMO, zh)
  const view = useMimoSection(props)
  const { status, busy } = view
  if (view.loading && status === null) return <div className="dsha-empty">{t.loading}</div>
  const models = status?.models ?? []
  const enabledModels = models.filter(model => model.enabled)
  return <div className="dsha-page dshmimo-page" data-provider="xiaomi-mimo">
    <section className="dsha-group dshmimo-account">
      <div className="dsha-grouphead"><h3>{t.title}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.testConnection()}>{busy === 'connection' ? t.testingConnection : t.testConnection}</button>
        {status?.authenticated && <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.removeKey()}>{busy === 'remove-key' ? t.removingKey : t.removeKey}</button>}
      </div></div>
      <p className="dsha-muted">{t.pageDesc}</p>
      <div className="dsha-pref-row"><div><strong>{t.enabled}</strong></div><input type="checkbox" aria-label={t.enabled} checked={status?.enabled !== false} disabled={busy !== null} onChange={event => void view.update({ enabled: event.currentTarget.checked }).catch(() => undefined)} /></div>
      <div className="dsha-pref-row"><div><strong>{t.region}</strong><p className="dsha-muted">{t.regionHint}</p></div><select className="dsha-select" aria-label={t.region} value={status?.region ?? 'cn'} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; if (isXiaomiMimoRegion(value)) void view.setRegion(value).catch(() => undefined) }}>{XIAOMI_MIMO_REGIONS.map(region => <option key={region} value={region}>{region === 'cn' ? '中国站' : region === 'sgp' ? '新加坡站' : '欧洲站'}</option>)}</select></div>
      <div className="dsha-empty">{status?.authenticated ? t.keyConfigured : t.keyMissing}</div>
      {status?.authenticated && <p className="dsha-muted">{t.quotaUnsupported}</p>}
      {status?.authenticated && <div className="dsha-row"><span className="dsha-label">{t.storagePath}</span><span className="dsha-value">{status.storagePath}</span></div>}
      <div className="dshmimo-key-row">
        <input className="dsha-select" type="password" autoComplete="off" aria-label={t.keySection} placeholder={t.keyPlaceholder} value={view.keyValue} disabled={busy !== null} onChange={event => view.setKeyValue(event.currentTarget.value)} onKeyDown={event => { if (event.key === 'Enter') void view.saveKey() }} />
        <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || view.keyValue.trim() === ''} onClick={() => void view.saveKey()}>{busy === 'key' ? t.savingKey : t.saveKey}</button>
      </div>
      <p className="dsha-muted">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
      {view.connection !== null && <p className={view.connection.connected ? 'dsha-muted' : 'dsha-notice'}>{view.connection.connected ? t.connectionOk + ' · ' + t.latency.replace('{ms}', String(view.connection.latencyMs)) : t.connectionFailed + ': ' + (view.connection.error ?? '—')}</p>}
    </section>

    <section className="dsha-group dshmimo-cache">
      <div className="dsha-grouphead"><h3>{t.cacheSection}</h3></div>
      <p className="dsha-muted">{t.cacheDesc}</p>
      <div className="dsha-pref-row"><div><strong>{t.cacheEnabled}</strong></div><input type="checkbox" aria-label={t.cacheEnabled} checked={status?.cacheEnabled === true} disabled={busy !== null} onChange={event => void view.update({ cacheEnabled: event.currentTarget.checked }).catch(() => undefined)} /></div>
      <div className="dsha-pref-row"><div><strong>{t.cacheTtl}</strong></div><select className="dsha-select" aria-label={t.cacheTtl} value={status?.cacheTtl ?? '5m'} disabled={busy !== null || status?.cacheEnabled !== true} onChange={event => { const value = event.currentTarget.value; if (isXiaomiMimoCacheTtl(value)) void view.update({ cacheTtl: value }).catch(() => undefined) }}>
        {XIAOMI_MIMO_CACHE_TTLS.map(ttl => <option key={ttl} value={ttl}>{ttl === '5m' ? t.ttl5m : t.ttl1h}</option>)}
      </select></div>
      {status?.cacheHint && <p className="dsha-muted">{t.cacheHint.replace('{minutes}', String(Math.floor(status.cacheHint.idleMs / 60_000)))}</p>}
      <div className="dsha-actions"><a href="https://platform.xiaomimimo.com/token-plan" target="_blank" rel="noreferrer">{t.dashboard}</a></div>
    </section>

    <section className="dsha-group dshmimo-thinking">
      <div className="dsha-grouphead"><h3>{t.thinkingSection}</h3></div>
      <div className="dsha-pref-row"><div><strong>{t.defaultEffort}</strong><p className="dsha-muted">{t.effortHint}</p></div><select className="dsha-select" aria-label={t.defaultEffort} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; void view.setDefaultEffort(isXiaomiMimoReasoningEffort(value) ? value : null).catch(() => undefined) }}>
        <option value="">{t.effortDefault}</option>{XIAOMI_MIMO_REASONING_EFFORTS.map(effort => <option key={effort} value={effort}>{t[EFFORT_KEYS[effort]]}</option>)}
      </select></div>
      <div className="dsha-pref-row"><div><strong>{t.thinkingSummary}</strong><p className="dsha-muted">{t.thinkingSummaryHint}</p></div><input type="checkbox" aria-label={t.thinkingSummary} checked={status?.thinkingSummary === true} disabled={busy !== null} onChange={event => void view.update({ thinkingSummary: event.currentTarget.checked }).catch(() => undefined)} /></div>
    </section>

    <section className="dsha-group dshmimo-models">
      <div className="dsha-grouphead"><h3>{t.modelsSection}</h3></div>
      <p className="dsha-muted">{t.modelsHint}</p>
      <ModelChecklist items={models.map(model => ({ id: model.id, name: model.name, hint: model.hint, enabled: model.enabled }))} busy={busy !== null} onToggle={view.toggleModel} onToggleAll={view.setAllModels} onToggleGroup={view.setModelGroup} groupByVendor labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.modelsSection }} />
      <p className="dsha-muted">{t.selectionHint}</p>
    </section>

    <section className="dsha-group dshmimo-context">
      <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div><p className="dsha-muted">{t.contextHint}</p>
      <ContextWindowEditor rows={enabledModels.map(model => ({ id: model.id, name: model.name, draft: view.contextDrafts[model.id] ?? '', meta: model.contextWindow !== model.defaultContextWindow ? formatCapacity(model.contextWindow) : undefined, inputLabel: model.name + ' ' + t.contextSection, hasOverride: status?.contextWindowOverrides[model.id] !== undefined, saving: view.savingModel === model.id }))} labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }} busy={busy !== null} overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length} metaClassName="dshmimo-model-meta" onDraftChange={view.setContextDraft} onCommit={id => void view.saveContextWindow(id)} onReset={id => void view.resetContextWindow(id)} onResetAll={() => void view.resetAllContextWindows().catch(() => undefined)} />
    </section>

    <section className="dsha-group dshmimo-vision">
      <div className="dsha-grouphead"><h3>{t.visionSection}</h3></div><p className="dsha-muted">{t.visionHint}</p>
      <div className="dsha-pref-row"><div><strong>{t.imageDetail}</strong></div><select className="dsha-select" aria-label={t.imageDetail} value={status?.imageDetail ?? 'auto'} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; if (isXiaomiMimoImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) }}>
        {XIAOMI_MIMO_IMAGE_DETAILS.map(detail => <option key={detail} value={detail}>{detail === 'low' ? t.detailLow : detail === 'high' ? t.detailHigh : t.detailAuto}</option>)}
      </select></div>
      <div className="dshmimo-key-row dshmimo-vision-row"><input className="dsha-select" inputMode="numeric" aria-label={t.maxPixels} placeholder={t.maxPixelsPlaceholder} value={view.pixelsDraft} disabled={busy !== null} onChange={event => view.setPixelsDraft(event.currentTarget.value)} /><button className="dsha-btn" disabled={busy !== null} onClick={() => void view.savePixels()}>{t.maxPixelsSave}</button><button className="dsha-btn" disabled={busy !== null || view.pixelsDraft === ''} onClick={() => { view.setPixelsDraft(''); void view.update({ maxPixels: null }, 'pixels').catch(() => undefined) }}>{t.maxPixelsReset}</button></div>
      {more(t.moreNotes, [t.invalidPixels])}
    </section>
    {/* The hub id union lives in the integration owner's registration; the cast keeps that visible here. */}
    <LineProxySection line="xiaomi-mimo" />
    {view.error !== null && <div className="dsha-error">{view.error}</div>}
  </div>
}
