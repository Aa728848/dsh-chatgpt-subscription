import React from 'react'
import {
  ATP_IMAGE_DETAILS,
  ATP_DEPLOYMENT_IDS,
  ATP_REASONING_EFFORTS,
  isAtpImageDetail,
  isAtpDeploymentId,
  isAtpReasoningEffort,
  type AtpDeploymentId,
  type AtpQuotaWindowDto,
  type AtpReasoningEffort,
} from '../../../shared/alibaba-token-plan-contracts.ts'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { formatCapacity } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { NS_ATP, zh, type AtpLocaleKey } from './locales.ts'
import { atpCacheHitRatio, useAtpSection, type AtpSectionProps } from './useAtpSection.ts'

const EFFORT_KEYS: Record<AtpReasoningEffort, AtpLocaleKey> = { none: 'effortNone', high: 'effortHigh' }
const DEPLOYMENT_KEYS: Record<AtpDeploymentId, AtpLocaleKey> = { bailian: 'deploymentBailian', alibaba: 'deploymentAlibaba', qwencloud: 'deploymentQwencloud' }

function more(title: string, lines: string[]): React.JSX.Element {
  return <details className="dshatp-details"><summary>{title}</summary>{lines.map(line => <p key={line}>{line}</p>)}</details>
}

function quotaLevelOf(percent: number): 'ok' | 'warn' | 'danger' {
  if (percent >= 90) return 'danger'
  return percent >= 70 ? 'warn' : 'ok'
}

function windowLabel(window: AtpQuotaWindowDto, t: typeof zh): string {
  if (window.level === 'session') return t.quotaSession
  return window.level === 'weekly' ? t.quotaWeekly : t.quotaMonthly
}

export function AlibabaTokenPlanSection(props: AtpSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_ATP, zh)
  const view = useAtpSection(props)
  const { status, busy } = view
  if (view.loading && status === null) return <div className="dsha-empty">{t.loading}</div>
  const models = status?.models ?? []
  const enabledModels = models.filter(model => model.enabled)
  const quota = view.quota
  const hitRatio = atpCacheHitRatio(status?.cacheStats ?? null)
  return <div className="dsha-page dshatp-page" data-provider="alibaba-token-plan">
    <section className="dsha-group dshatp-account">
      <div className="dsha-grouphead"><h3>{t.title}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void view.testConnection()}>{busy === 'connection' ? t.testingConnection : t.testConnection}</button>
        {status?.authenticated && <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.removeKey()}>{busy === 'remove-key' ? t.removingKey : t.removeKey}</button>}
      </div></div>
      <p className="dsha-muted">{t.pageDesc}</p>
      <div className="dsha-pref-row"><div><strong>{t.enabled}</strong></div><input type="checkbox" aria-label={t.enabled} checked={status?.enabled !== false} disabled={busy !== null} onChange={event => void view.update({ enabled: event.currentTarget.checked }).catch(() => undefined)} /></div>
      <div className="dsha-empty">{status?.authenticated ? t.keyConfigured : t.keyMissing}</div>
      {status?.authenticated && <div className="dsha-row"><span className="dsha-label">{t.storagePath}</span><span className="dsha-value">{status.storagePath}</span></div>}
      <div className="dshatp-key-row">
        <input className="dsha-select" type="password" autoComplete="off" aria-label={t.keySection} placeholder={t.keyPlaceholder} value={view.keyValue} disabled={busy !== null} onChange={event => view.setKeyValue(event.currentTarget.value)} onKeyDown={event => { if (event.key === 'Enter') void view.saveKey() }} />
        <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || view.keyValue.trim() === ''} onClick={() => void view.saveKey()}>{busy === 'key' ? t.savingKey : t.saveKey}</button>
      </div>
      <div className="dsha-pref-row"><div><strong>{t.deployment}</strong><p className="dsha-muted">{t.deploymentHint}</p></div><select className="dsha-select" aria-label={t.deployment} value={status?.deployment ?? 'bailian'} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; if (isAtpDeploymentId(value)) void view.setDeployment(value) }}>
        {ATP_DEPLOYMENT_IDS.map(deployment => <option key={deployment} value={deployment}>{t[DEPLOYMENT_KEYS[deployment]]}</option>)}
      </select></div>
      <p className="dsha-muted">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
      {view.connection !== null && <p className={view.connection.connected ? 'dsha-muted' : 'dsha-notice'}>{view.connection.connected ? t.connectionOk + ' · ' + t.latency.replace('{ms}', String(view.connection.latencyMs)) : t.connectionFailed + ': ' + (view.connection.error ?? '—')}</p>}
    </section>

    <section className="dsha-group dshatp-quota-group">
      <div className="dsha-grouphead"><h3>{t.quotaSection}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || view.quotaLoading || status?.accessKeyConfigured !== true} onClick={() => void view.refreshQuota()}>{view.quotaLoading ? t.quotaRefreshing : t.quotaRefresh}</button>
      </div></div>
      <p className="dsha-muted">{t.quotaDesc}</p>
      {status?.quotaReadable === false && <div className="dsha-empty">{t.quotaUnsupported}</div>}
      {status?.quotaReadable !== false && status?.accessKeyConfigured === false && <div className="dsha-empty">{t.quotaMissing}</div>}
      {quota !== null && quota.windows.length > 0 && <div className="dshatp-quota">
        {quota.windows.map(window => <div className="dshatp-quota-row" key={window.level}>
          <span className="dsha-label">{windowLabel(window, t)}</span>
          <span className="dshatp-quota-bar"><span className="dshatp-quota-fill" data-level={quotaLevelOf(window.usedPercent)} style={{ width: Math.min(100, Math.max(0, window.usedPercent)) + '%' }} /></span>
          <span className="dshatp-quota-meta">{[t.quotaUsedLabel.replace('{percent}', String(Math.round(window.usedPercent))), window.resetsAt === null ? '' : t.quotaReset.replace('{time}', new Date(window.resetsAt).toLocaleString())].filter(Boolean).join(' · ')}</span>
        </div>)}
      </div>}
      {quota !== null && quota.tier !== null && <p className="dsha-muted">{t.quotaTier.replace('{tier}', quota.tier)}</p>}
      {quota !== null && quota.error !== undefined && <p className="dsha-notice">{t.quotaError.replace('{detail}', quota.error)}</p>}
      {status?.authenticated && status?.quotaReadable !== false && <div className="dshatp-key-row">
        <input className="dsha-select" autoComplete="off" aria-label={t.accessKeyId} placeholder={t.accessKeyIdPlaceholder} value={view.accessKeyId} disabled={busy !== null} onChange={event => view.setAccessKeyId(event.currentTarget.value)} />
        <input className="dsha-select" type="password" autoComplete="off" aria-label={t.accessKeySecret} placeholder={t.accessKeySecretPlaceholder} value={view.accessKeySecret} disabled={busy !== null} onChange={event => view.setAccessKeySecret(event.currentTarget.value)} />
        <button className="dsha-btn" disabled={busy !== null || view.accessKeyId.trim() === '' || view.accessKeySecret.trim() === ''} onClick={() => void view.saveAccessKey()}>{busy === 'access-key' ? t.accessKeySaving : t.accessKeySave}</button>
      </div>}
      {more(t.moreNotes, [t.accessKeyDesc, t.accessKeyPairHint])}
      <div className="dsha-actions"><a href="https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal" target="_blank" rel="noreferrer">{t.dashboard}</a></div>
    </section>

    <section className="dsha-group dshatp-thinking">
      <div className="dsha-grouphead"><h3>{t.thinkingSection}</h3></div>
      <div className="dsha-pref-row"><div><strong>{t.defaultEffort}</strong><p className="dsha-muted">{t.effortHint}</p></div><select className="dsha-select" aria-label={t.defaultEffort} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; void view.setDefaultEffort(isAtpReasoningEffort(value) ? value : null).catch(() => undefined) }}>
        <option value="">{t.effortDefault}</option>{ATP_REASONING_EFFORTS.map(effort => <option key={effort} value={effort}>{t[EFFORT_KEYS[effort]]}</option>)}
      </select></div>
    </section>

    <section className="dsha-group dshatp-models">
      <div className="dsha-grouphead"><h3>{t.modelsSection}</h3></div>
      <p className="dsha-muted">{t.modelsHint}</p>
      <ModelChecklist items={models.map(model => ({ id: model.id, name: model.name, hint: model.hint, enabled: model.enabled }))} busy={busy !== null} onToggle={view.toggleModel} onToggleAll={view.setAllModels} onToggleGroup={view.setModelGroup} groupByVendor labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.modelsSection }} />
      <p className="dsha-muted">{t.selectionHint}</p>
    </section>

    <section className="dsha-group dshatp-context">
      <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div><p className="dsha-muted">{t.contextHint}</p>
      <ContextWindowEditor rows={enabledModels.map(model => ({ id: model.id, name: model.name, draft: view.contextDrafts[model.id] ?? '', meta: model.contextWindow !== model.defaultContextWindow ? formatCapacity(model.contextWindow) : undefined, inputLabel: model.name + ' ' + t.contextSection, hasOverride: status?.contextWindowOverrides[model.id] !== undefined, saving: view.savingModel === model.id }))} labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }} busy={busy !== null} overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length} metaClassName="dshatp-model-meta" onDraftChange={view.setContextDraft} onCommit={id => void view.saveContextWindow(id)} onReset={id => void view.resetContextWindow(id)} onResetAll={() => void view.resetAllContextWindows().catch(() => undefined)} />
    </section>

    <section className="dsha-group dshatp-vision">
      <div className="dsha-grouphead"><h3>{t.visionSection}</h3></div><p className="dsha-muted">{t.visionHint}</p>
      <div className="dsha-pref-row"><div><strong>{t.imageDetail}</strong></div><select className="dsha-select" aria-label={t.imageDetail} value={status?.imageDetail ?? 'auto'} disabled={busy !== null} onChange={event => { const value = event.currentTarget.value; if (isAtpImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) }}>
        {ATP_IMAGE_DETAILS.map(detail => <option key={detail} value={detail}>{detail === 'low' ? t.detailLow : detail === 'high' ? t.detailHigh : t.detailAuto}</option>)}
      </select></div>
    </section>

    <section className="dsha-group dshatp-cache">
      <div className="dsha-grouphead"><h3>{t.cacheSection}</h3><div className="dsha-actions">
        <button className="dsha-btn" disabled={busy !== null || status?.cacheStats === undefined} onClick={() => void view.resetCache()}>{t.cacheReset}</button>
      </div></div>
      <p className="dsha-muted">{t.cacheDesc}</p>
      <div className="dsha-pref-row"><div><strong>{t.explicitCache}</strong><p className="dsha-muted">{t.explicitCacheHint}</p></div><input type="checkbox" aria-label={t.explicitCache} checked={status?.explicitCache === true} disabled={busy !== null} onChange={event => void view.setExplicitCache(event.currentTarget.checked).catch(() => undefined)} /></div>
      <div className="dsha-row"><span className="dsha-label">{t.cacheHitRatio}</span><span className="dsha-value">{hitRatio === null ? t.cacheNoData : Math.round(hitRatio * 100) + '%'}</span></div>
    </section>
    <LineProxySection line="alibaba-token-plan" />
    {view.error !== null && <div className="dsha-error">{view.error}</div>}
  </div>
}
