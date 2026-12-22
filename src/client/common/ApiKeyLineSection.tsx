import React from 'react'
import type { LineProxyProviderId } from '../../shared/contracts.ts'
import { ContextWindowEditor } from './ContextWindowEditor.tsx'
import { formatCapacity } from './format.ts'
import { LineProxySection } from './LineProxySection.tsx'
import { ModelChecklist } from './ModelChecklist.tsx'
import type { ApiKeyLineConnectionBase, ApiKeyLineStatusBase } from './useApiKeyLineSection.ts'

export interface SelectOption { value: string; label: string }

export type ApiKeyLineSectionLabels = Record<
  | 'loading' | 'title' | 'testingConnection' | 'testConnection' | 'removingKey' | 'removeKey'
  | 'pageDesc' | 'keyConfigured' | 'keyMissing' | 'storagePath' | 'keySection' | 'keyPlaceholder'
  | 'savingKey' | 'saveKey' | 'routeConflict' | 'routeOwned' | 'connectionOk' | 'latency' | 'connectionFailed'
  | 'thinkingSection' | 'defaultEffort' | 'effortHint' | 'effortDefault'
  | 'modelsSection' | 'modelsHint' | 'selectAll' | 'clearAll' | 'selectionHint'
  | 'contextSection' | 'contextHint' | 'tokens' | 'save' | 'saving' | 'reset' | 'resetAll' | 'contextEmpty',
  string
>

export type ApiKeyVisionLabels = Record<'visionSection' | 'visionHint' | 'imageDetail' | 'detailLow' | 'detailHigh' | 'detailAuto', string>
export type ApiKeyCacheStatsLabels = Record<'cacheSection' | 'cacheReset' | 'cacheDesc' | 'cacheHitRatio' | 'cacheNoData', string>
export type ApiKeyCacheTtlLabels = Record<'cacheSection' | 'cacheDesc' | 'cacheEnabled' | 'cacheTtl' | 'ttl5m' | 'ttl1h' | 'cacheHint' | 'dashboard', string>
export type ApiKeyMaxPixelsLabels = Record<'maxPixels' | 'maxPixelsPlaceholder' | 'maxPixelsSave' | 'maxPixelsReset' | 'moreNotes' | 'invalidPixels', string>

type QuotaCommonKey =
  | 'quotaSection' | 'quotaRefreshing' | 'quotaRefresh' | 'quotaDesc' | 'quotaMissing'
  | 'quotaSession' | 'quotaWeekly' | 'quotaMonthly' | 'quotaUsedLabel' | 'quotaReset'
  | 'quotaTier' | 'quotaError' | 'moreNotes' | 'dashboard'

type AccessKeyLabelDict = Record<QuotaCommonKey | 'accessKeyId' | 'accessKeyIdPlaceholder' | 'accessKeySecret' | 'accessKeySecretPlaceholder' | 'accessKeySaving' | 'accessKeySave' | 'accessKeyDesc' | 'accessKeyPairHint', string> & { quotaUnsupported?: string }
type SecretKeyLabelDict = Record<QuotaCommonKey | 'secretId' | 'secretIdPlaceholder' | 'secretKey' | 'secretKeyPlaceholder' | 'secretKeySaving' | 'secretKeySave' | 'secretKeyDesc' | 'secretKeyPairHint', string> & { quotaUnsupported?: string }

export interface ApiKeyQuotaWindowLike { level: 'session' | 'weekly' | 'monthly'; usedPercent: number; resetsAt: number | null }
export interface ApiKeyQuotaLike { tier: string | null; error?: string; windows: readonly ApiKeyQuotaWindowLike[] }

export interface ApiKeyLineSectionView<
  Status extends ApiKeyLineStatusBase = ApiKeyLineStatusBase,
  Connection extends ApiKeyLineConnectionBase = ApiKeyLineConnectionBase,
> {
  status: Status | null
  loading: boolean
  busy: string | null
  error: string | null
  connection: Connection | null
  keyValue: string
  contextDrafts: Record<string, string>
  savingModel: string | null
  setKeyValue: (value: string) => void
  setContextDraft: (id: string, value: string) => void
  saveKey: () => Promise<void>
  removeKey: () => Promise<void>
  testConnection: () => Promise<void>
  toggleModel: (id: string, enabled: boolean) => void
  setAllModels: (enabled: boolean) => void
  setModelGroup: (ids: string[], enabled: boolean) => void
  saveContextWindow: (id: string) => Promise<void>
  resetContextWindow: (id: string) => Promise<void>
  resetAllContextWindows: () => Promise<void>
}

export function ApiKeyDetails({ prefix, title, lines }: { prefix: string; title: string; lines: string[] }): React.JSX.Element {
  return (
    <details className={`${prefix}-details`}>
      <summary>{title}</summary>
      {lines.map(line => <p key={line}>{line}</p>)}
    </details>
  )
}

export function ApiKeyPrefSelectRow({
  label, hint, value, disabled, options, emptyOptionLabel, onChange,
}: {
  label: string; hint?: string; value: string; disabled: boolean
  options: readonly SelectOption[]; emptyOptionLabel?: string; onChange: (value: string) => void
}): React.JSX.Element {
  return (
    <div className="dsha-pref-row">
      <div><strong>{label}</strong>{hint !== undefined && <p className="dsha-muted">{hint}</p>}</div>
      <select className="dsha-select" aria-label={label} value={value} disabled={disabled} onChange={e => onChange(e.currentTarget.value)}>
        {emptyOptionLabel !== undefined && <option value="">{emptyOptionLabel}</option>}
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </div>
  )
}

export function ApiKeySwitchRow({
  label, hint, checked, disabled, onChange,
}: {
  label: string; hint?: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <div className="dsha-pref-row">
      <div><strong>{label}</strong>{hint !== undefined && <p className="dsha-muted">{hint}</p>}</div>
      <input type="checkbox" role="switch" className="dsha-switch" aria-label={label} checked={checked} disabled={disabled} onChange={e => onChange(e.currentTarget.checked)} />
    </div>
  )
}

function quotaBarLevel(percent: number): 'ok' | 'warn' | 'danger' {
  return percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : 'ok'
}

export function ApiKeyQuotaCard(props: {
  prefix: string
  labels: AccessKeyLabelDict | SecretKeyLabelDict
  pairStyle?: 'accessKey' | 'secretKey'
  busy: string | null
  authenticated: boolean
  pairConfigured: boolean | undefined
  quotaReadable?: boolean
  quota: ApiKeyQuotaLike | null
  quotaLoading: boolean
  pairId: string
  pairSecret: string
  dashboardUrl: string
  onRefresh: () => Promise<void>
  onPairIdChange: (value: string) => void
  onPairSecretChange: (value: string) => void
  onSavePair: () => Promise<void>
}): React.JSX.Element {
  const { prefix, busy, authenticated, pairConfigured, quota, quotaLoading, pairId, pairSecret, dashboardUrl } = props
  const t = props.labels
  const readable = props.quotaReadable !== false
  const pair = props.pairStyle === 'secretKey'
    ? (() => {
        const s = t as SecretKeyLabelDict
        return { id: s.secretId, idPh: s.secretIdPlaceholder, sec: s.secretKey, secPh: s.secretKeyPlaceholder, saving: s.secretKeySaving, save: s.secretKeySave, desc: s.secretKeyDesc, hint: s.secretKeyPairHint }
      })()
    : (() => {
        const a = t as AccessKeyLabelDict
        return { id: a.accessKeyId, idPh: a.accessKeyIdPlaceholder, sec: a.accessKeySecret, secPh: a.accessKeySecretPlaceholder, saving: a.accessKeySaving, save: a.accessKeySave, desc: a.accessKeyDesc, hint: a.accessKeyPairHint }
      })()

  return (
    <section className={`dsha-group ${prefix}-quota-group`}>
      <div className="dsha-grouphead">
        <h3>{t.quotaSection}</h3>
        <div className="dsha-actions">
          <button className="dsha-btn" disabled={busy !== null || quotaLoading || pairConfigured !== true} onClick={() => void props.onRefresh()}>
            {quotaLoading ? t.quotaRefreshing : t.quotaRefresh}
          </button>
        </div>
      </div>
      <p className="dsha-muted">{t.quotaDesc}</p>
      {!readable && t.quotaUnsupported !== undefined && <div className="dsha-empty">{t.quotaUnsupported}</div>}
      {readable && pairConfigured === false && <div className="dsha-empty">{t.quotaMissing}</div>}
      {quota !== null && quota.windows.length > 0 && (
        <div className={`${prefix}-quota`}>
          {quota.windows.map(window => (
            <div className={`${prefix}-quota-row`} key={window.level}>
              <span className="dsha-label">{window.level === 'session' ? t.quotaSession : window.level === 'weekly' ? t.quotaWeekly : t.quotaMonthly}</span>
              <span className={`${prefix}-quota-bar`}>
                <span className={`${prefix}-quota-fill`} data-level={quotaBarLevel(window.usedPercent)} style={{ width: Math.min(100, Math.max(0, window.usedPercent)) + '%' }} />
              </span>
              <span className={`${prefix}-quota-meta`}>
                {[t.quotaUsedLabel.replace('{percent}', String(Math.round(window.usedPercent))), window.resetsAt === null ? '' : t.quotaReset.replace('{time}', new Date(window.resetsAt).toLocaleString())].filter(Boolean).join(' · ')}
              </span>
            </div>
          ))}
        </div>
      )}
      {quota !== null && quota.tier !== null && <p className="dsha-muted">{t.quotaTier.replace('{tier}', quota.tier)}</p>}
      {quota !== null && quota.error !== undefined && <p className="dsha-notice">{t.quotaError.replace('{detail}', quota.error)}</p>}
      {authenticated && readable && (
        <div className={`${prefix}-key-row`}>
          <input className="dsha-select" autoComplete="off" aria-label={pair.id} placeholder={pair.idPh} value={pairId} disabled={busy !== null} onChange={e => props.onPairIdChange(e.currentTarget.value)} />
          <input className="dsha-select" type="password" autoComplete="off" aria-label={pair.sec} placeholder={pair.secPh} value={pairSecret} disabled={busy !== null} onChange={e => props.onPairSecretChange(e.currentTarget.value)} />
          <button className="dsha-btn" disabled={busy !== null || pairId.trim() === '' || pairSecret.trim() === ''} onClick={() => void props.onSavePair()}>
            {busy === 'access-key' ? pair.saving : pair.save}
          </button>
        </div>
      )}
      <ApiKeyDetails prefix={prefix} title={t.moreNotes} lines={[pair.desc, pair.hint]} />
      <div className="dsha-actions"><a href={dashboardUrl} target="_blank" rel="noreferrer">{t.dashboard}</a></div>
    </section>
  )
}

export function ApiKeyCacheTtlCard({
  prefix, labels, busy, cacheEnabled, cacheTtl, ttls, cacheHintIdleMs, dashboardUrl, onToggleEnabled, onChangeTtl,
}: {
  prefix: string; labels: ApiKeyCacheTtlLabels; busy: boolean; cacheEnabled: boolean; cacheTtl: string
  ttls: readonly string[]; cacheHintIdleMs?: number; dashboardUrl: string
  onToggleEnabled: (enabled: boolean) => void; onChangeTtl: (ttl: string) => void
}): React.JSX.Element {
  return (
    <section className={`dsha-group ${prefix}-cache`}>
      <div className="dsha-grouphead"><h3>{labels.cacheSection}</h3></div>
      <p className="dsha-muted">{labels.cacheDesc}</p>
      <ApiKeySwitchRow label={labels.cacheEnabled} checked={cacheEnabled} disabled={busy} onChange={onToggleEnabled} />
      <ApiKeyPrefSelectRow
        label={labels.cacheTtl}
        value={cacheTtl}
        disabled={busy || !cacheEnabled}
        options={ttls.map(ttl => ({ value: ttl, label: ttl === '5m' ? labels.ttl5m : labels.ttl1h }))}
        onChange={onChangeTtl}
      />
      {cacheHintIdleMs !== undefined && <p className="dsha-muted">{labels.cacheHint.replace('{minutes}', String(Math.floor(cacheHintIdleMs / 60_000)))}</p>}
      <div className="dsha-actions"><a href={dashboardUrl} target="_blank" rel="noreferrer">{labels.dashboard}</a></div>
    </section>
  )
}

export function ApiKeyMaxPixelsControl({
  prefix, labels, busy, draft, onDraftChange, onSave, onReset,
}: {
  prefix: string; labels: ApiKeyMaxPixelsLabels; busy: boolean; draft: string
  onDraftChange: (value: string) => void; onSave: () => void; onReset: () => void
}): React.JSX.Element {
  return (
    <>
      <div className={`${prefix}-key-row ${prefix}-vision-row`}>
        <input className="dsha-select" inputMode="numeric" aria-label={labels.maxPixels} placeholder={labels.maxPixelsPlaceholder} value={draft} disabled={busy} onChange={e => onDraftChange(e.currentTarget.value)} />
        <button className="dsha-btn" disabled={busy} onClick={onSave}>{labels.maxPixelsSave}</button>
        <button className="dsha-btn" disabled={busy || draft === ''} onClick={onReset}>{labels.maxPixelsReset}</button>
      </div>
      <ApiKeyDetails prefix={prefix} title={labels.moreNotes} lines={[labels.invalidPixels]} />
    </>
  )
}

export interface ApiKeyLineSectionProps<
  Status extends ApiKeyLineStatusBase = ApiKeyLineStatusBase,
  Connection extends ApiKeyLineConnectionBase = ApiKeyLineConnectionBase,
> {
  provider: LineProxyProviderId
  prefix: string
  labels: ApiKeyLineSectionLabels
  view: ApiKeyLineSectionView<Status, Connection>
  hasKey?: boolean
  disableTestWithoutKey?: boolean
  hideRemoveKey?: boolean
  keyMultiline?: boolean
  storagePathPosition?: 'beforeKeyRow' | 'afterKeyRow'
  beforeKeyState?: React.ReactNode
  afterKeyState?: React.ReactNode
  afterKeyRow?: React.ReactNode
  accountFooter?: React.ReactNode
  /** Optional line-level settings shown after credentials and before models. */
  protocolSlot?: React.ReactNode
  afterAccount?: React.ReactNode
  sectionOrder?: 'thinking-first' | 'models-first'
  thinking: { options: readonly SelectOption[]; onChange: (value: string) => void; extra?: React.ReactNode }
  modelsSlot?: { headerAction?: React.ReactNode; beforeChecklist?: React.ReactNode; afterHint?: React.ReactNode }
  vision?: { labels: ApiKeyVisionLabels; details: readonly string[]; value: string; onChange: (value: string) => void; extra?: React.ReactNode }
  cacheStats?: { labels: ApiKeyCacheStatsLabels; hitRatio: number | null; onReset: () => Promise<void>; beforeHitRatio?: React.ReactNode; footer?: React.ReactNode }
  afterCache?: React.ReactNode
}

/** Shared settings card shell for single-key API-key lines; preserves each line's own `.${prefix}-*` classes and slots. */
export function ApiKeyLineSection<Status extends ApiKeyLineStatusBase, Connection extends ApiKeyLineConnectionBase>({
  provider, prefix, labels: t, view, hasKey, disableTestWithoutKey = true, hideRemoveKey = false,
  keyMultiline = false, storagePathPosition = 'beforeKeyRow', beforeKeyState, afterKeyState, afterKeyRow,
  accountFooter, protocolSlot, afterAccount, sectionOrder = 'thinking-first', thinking, modelsSlot, vision, cacheStats, afterCache,
}: ApiKeyLineSectionProps<Status, Connection>): React.JSX.Element {
  const { status, busy } = view
  if (view.loading && status === null) return <div className="dsha-empty">{t.loading}</div>

  const models = status?.models ?? []
  const enabledModels = models.filter(model => model.enabled)
  const keyPresent = hasKey ?? Boolean(status?.authenticated)
  const storagePathRow = keyPresent
    ? <div className="dsha-row"><span className="dsha-label">{t.storagePath}</span><span className="dsha-value">{status?.storagePath}</span></div>
    : null

  const thinkingSection = (
    <section className={`dsha-group ${prefix}-thinking`}>
      <div className="dsha-grouphead"><h3>{t.thinkingSection}</h3></div>
      <ApiKeyPrefSelectRow label={t.defaultEffort} hint={t.effortHint} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} emptyOptionLabel={t.effortDefault} options={thinking.options} onChange={thinking.onChange} />
      {thinking.extra}
    </section>
  )

  const modelsSection = (
    <section className={`dsha-group ${prefix}-models`}>
      <div className="dsha-grouphead">
        <h3>{t.modelsSection}</h3>
        {modelsSlot?.headerAction !== undefined && <div className="dsha-actions">{modelsSlot.headerAction}</div>}
      </div>
      <p className="dsha-muted">{t.modelsHint}</p>
      {modelsSlot?.beforeChecklist}
      <ModelChecklist
        items={models.map(model => ({ id: model.id, name: model.name, hint: model.hint, enabled: model.enabled }))}
        busy={busy !== null}
        onToggle={view.toggleModel}
        onToggleAll={view.setAllModels}
        onToggleGroup={view.setModelGroup}
        groupByVendor
        labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.modelsSection }}
      />
      <p className="dsha-muted">{t.selectionHint}</p>
      {modelsSlot?.afterHint}
    </section>
  )

  const contextSection = (
    <section className={`dsha-group ${prefix}-context`}>
      <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div>
      <p className="dsha-muted">{t.contextHint}</p>
      <ContextWindowEditor
        rows={enabledModels.map(model => ({
          id: model.id,
          name: model.name,
          draft: view.contextDrafts[model.id] ?? '',
          meta: model.contextWindow !== model.defaultContextWindow ? formatCapacity(model.contextWindow) : undefined,
          inputLabel: model.name + ' ' + t.contextSection,
          hasOverride: status?.contextWindowOverrides[model.id] !== undefined,
          saving: view.savingModel === model.id,
        }))}
        labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }}
        busy={busy !== null}
        overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length}
        metaClassName={`${prefix}-model-meta`}
        onDraftChange={view.setContextDraft}
        onCommit={id => void view.saveContextWindow(id)}
        onReset={id => void view.resetContextWindow(id)}
        onResetAll={() => void view.resetAllContextWindows().catch(() => undefined)}
      />
    </section>
  )

  return (
    <div className={`dsha-page ${prefix}-page`} data-provider={provider}>
      <section className={`dsha-group ${prefix}-account`}>
        <div className="dsha-grouphead">
          <h3>{t.title}</h3>
          <div className="dsha-actions">
            <button className="dsha-btn" disabled={busy !== null || (disableTestWithoutKey && !status?.authenticated)} onClick={() => void view.testConnection()}>
              {busy === 'connection' ? t.testingConnection : t.testConnection}
            </button>
            {keyPresent && !hideRemoveKey && (
              <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.removeKey()}>
                {busy === 'remove-key' ? t.removingKey : t.removeKey}
              </button>
            )}
          </div>
        </div>
        <p className="dsha-muted">{t.pageDesc}</p>
        {beforeKeyState}
        <div className="dsha-empty">{keyPresent ? t.keyConfigured : t.keyMissing}</div>
        {afterKeyState}
        {storagePathPosition === 'beforeKeyRow' && storagePathRow}
        <div className={`${prefix}-key-row`}>
          {keyMultiline ? (
            <textarea
              className="dsha-select"
              autoComplete="off"
              spellCheck={false}
              rows={5}
              aria-label={t.keySection}
              placeholder={t.keyPlaceholder}
              value={view.keyValue}
              disabled={busy !== null}
              style={{ minHeight: '6em', resize: 'vertical', WebkitTextSecurity: 'disc' } as React.CSSProperties}
              onChange={e => view.setKeyValue(e.currentTarget.value)}
            />
          ) : (
            <input className="dsha-select" type="password" autoComplete="off" aria-label={t.keySection} placeholder={t.keyPlaceholder} value={view.keyValue} disabled={busy !== null} onChange={e => view.setKeyValue(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') void view.saveKey() }} />
          )}
          <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || view.keyValue.trim() === ''} onClick={() => void view.saveKey()}>
            {busy === 'key' ? t.savingKey : t.saveKey}
          </button>
        </div>
        {storagePathPosition === 'afterKeyRow' && storagePathRow}
        {afterKeyRow}
        <p className="dsha-muted">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
        {view.connection !== null && (
          <p className={view.connection.connected ? 'dsha-muted' : 'dsha-notice'}>
            {view.connection.connected ? t.connectionOk + ' · ' + t.latency.replace('{ms}', String(view.connection.latencyMs)) : t.connectionFailed + ': ' + (view.connection.error ?? '—')}
          </p>
        )}
        {accountFooter}
      </section>

      {protocolSlot}
      {afterAccount}
      {sectionOrder === 'models-first' ? <>{modelsSection}{contextSection}{thinkingSection}</> : <>{thinkingSection}{modelsSection}{contextSection}</>}

      {vision !== undefined && (
        <section className={`dsha-group ${prefix}-vision`}>
          <div className="dsha-grouphead"><h3>{vision.labels.visionSection}</h3></div>
          <p className="dsha-muted">{vision.labels.visionHint}</p>
          <ApiKeyPrefSelectRow
            label={vision.labels.imageDetail}
            value={vision.value}
            disabled={busy !== null}
            options={vision.details.map(d => ({ value: d, label: d === 'low' ? vision.labels.detailLow : d === 'high' ? vision.labels.detailHigh : vision.labels.detailAuto }))}
            onChange={vision.onChange}
          />
          {vision.extra}
        </section>
      )}

      {cacheStats !== undefined && (
        <section className={`dsha-group ${prefix}-cache`}>
          <div className="dsha-grouphead">
            <h3>{cacheStats.labels.cacheSection}</h3>
            <div className="dsha-actions">
              <button className="dsha-btn" disabled={busy !== null || status?.cacheStats === undefined} onClick={() => void cacheStats.onReset()}>
                {cacheStats.labels.cacheReset}
              </button>
            </div>
          </div>
          <p className="dsha-muted">{cacheStats.labels.cacheDesc}</p>
          {cacheStats.beforeHitRatio}
          <div className="dsha-row">
            <span className="dsha-label">{cacheStats.labels.cacheHitRatio}</span>
            <span className="dsha-value">{cacheStats.hitRatio === null ? cacheStats.labels.cacheNoData : Math.round(cacheStats.hitRatio * 100) + '%'}</span>
          </div>
          {cacheStats.footer}
        </section>
      )}

      {afterCache}
      <LineProxySection line={provider} />
      {view.error !== null && <div className="dsha-error">{view.error}</div>}
    </div>
  )
}
