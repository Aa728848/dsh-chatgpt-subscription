import React, { useCallback, useMemo, useState } from 'react'
import {
  clinePassAccountQuota,
  isClinePassAnonymousUpstream,
  type ClinePassAccountSummaryDto,
  type ClinePassHistoryRowDto,
  type ClinePassModelDto,
  type ClinePassTestResultDto,
  type ClinePassWebStatus,
} from '../../../shared/cline-pass-contracts.ts'
import {
  baseSettingFields,
  baseSettingsFormOf,
  defaultModelHint,
  errorDetail,
  KeyPoolAccountCard,
  KeyPoolAdvancedCard,
  KeyPoolContextCard,
  KeyPoolHeaderCard,
  KeyPoolModelsCard,
  KeyPoolUsageCard,
  useKeyPoolSection,
  type BaseSettingsForm,
  type KeyPoolSectionProps,
} from '../../common/KeyPoolLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { ClinePassApi, quotaRefreshingOf, type ClinePassCatalogSearchItem } from './api.ts'
import { NS_CLINE_PASS, zh } from './locales.ts'

const API = new ClinePassApi()
const CLINE_VENDOR_GROUPING = { ignorePrefixes: ['cline-pass'] } as const
const NUMERIC_SETTING_KEYS = [
  'defaultContextWindow', 'defaultMaxTokens', 'maxConcurrentRequests', 'streamIdleTimeoutMs', 'historyLimit',
] as const

interface ModelResult { test?: ClinePassTestResultDto; error?: string }
interface SettingsForm extends BaseSettingsForm { historyLimit: string }

const settingsFormOf = (status: ClinePassWebStatus): SettingsForm => ({
  ...baseSettingsFormOf(status.settings),
  historyLimit: String(status.settings.historyLimit),
})

/** Cline Pass settings tab: device-code/key pool, marketplace catalog search, model test and in-process request history. */
export function ClinePassSection(props: KeyPoolSectionProps): React.ReactElement {
  const [results, setResults] = useState<Record<string, ModelResult>>({})
  const [history, setHistory] = useState<{ total: number; entries: ClinePassHistoryRowDto[] } | null>(null)
  const [catalogQuery, setCatalogQuery] = useState('')
  const [catalogResults, setCatalogResults] = useState<ClinePassCatalogSearchItem[]>([])
  const [catalogSearched, setCatalogSearched] = useState(false)
  const [catalogCreditsAck, setCatalogCreditsAck] = useState<Record<string, boolean>>({})

  const section = useKeyPoolSection({
    api: API,
    props,
    defaultAlias: 'Cline Pass',
    messages: zh,
    settingsFormOf,
    numericSettingKeys: NUMERIC_SETTING_KEYS,
    formatKeyTestNotice: (result) => (
      result.authorized
        ? zh.keyTestOk.replace('{ms}', String(Math.round(result.ms)))
        : zh.keyTestFailed.replace('{detail}', result.error)
    ),
    pollQuota: true,
    isQuotaRefreshing: quotaRefreshingOf,
  })
  const { status, busy, busyAny, settingsForm, setSettingsForm, setBusy, setError, setNotice, applyStatus } = section

  const searchCatalog = useCallback(() => {
    const query = catalogQuery.trim()
    if (query === '') return
    setBusy('catalog-search')
    setError(null)
    void API.searchCatalog(query).then((outcome) => {
      setCatalogResults(outcome.results)
      setCatalogSearched(true)
      setCatalogCreditsAck({})
    }).catch((cause) => setError(errorDetail(cause))).finally(() => setBusy(null))
  }, [catalogQuery, setBusy, setError])

  const addCatalogModel = useCallback((id: string, acknowledgeBilling = false) => {
    setBusy('catalog-add:' + id)
    setError(null)
    void API.addCatalogModel(id, acknowledgeBilling).then((outcome) => {
      applyStatus(outcome.status)
      setCatalogResults((current) => current.map((entry) => entry.id === id ? { ...entry, added: true } : entry))
    }).catch((cause) => setError(errorDetail(cause))).finally(() => setBusy(null))
  }, [applyStatus, setBusy, setError])

  const loadHistory = useCallback(() => {
    setBusy('history')
    setError(null)
    void API.history(50).then(setHistory).catch((cause) => setError(errorDetail(cause))).finally(() => setBusy(null))
  }, [setBusy, setError])

  const toggleTools = useCallback(() => {
    if (status === null) return
    setBusy('tools')
    setError(null)
    void API.updateSettings({ exposeTools: !status.exposeTools }).then((next) => {
      applyStatus(next)
      setSettingsForm(settingsFormOf(next))
      setNotice(zh.restartRequired)
    }).catch((cause) => setError(errorDetail(cause))).finally(() => setBusy(null))
  }, [status, applyStatus, setBusy, setError, setNotice, setSettingsForm])

  const t = useLineDict(NS_CLINE_PASS, zh)
  const accounts = useMemo((): ClinePassAccountSummaryDto[] => {
    const raw = status?.pool?.accounts ?? []
    const usageByAccount = new Map((status?.usage?.accounts ?? []).map((entry) => [entry.accountId, entry]))
    return raw.map((account) => {
      const quota = account.quota ?? clinePassAccountQuota(usageByAccount.get(account.id))
      return quota === undefined ? account : { ...account, quota }
    })
  }, [status?.pool, status?.usage])
  const models = status?.models ?? []

  return (
    <div className="dsha-page">
      <KeyPoolHeaderCard prefix="dshcp" labels={t} section={section} />

      <KeyPoolAccountCard
        prefix="dshcp"
        idPrefix="cline-pass"
        inputClassName="dsha-input"
        defaultAlias="Cline Pass"
        accounts={accounts}
        labels={t}
        section={section}
        showQuota
        renderDetails={(account) => <span>{account.authKind === 'oauth' ? t.oauthAccount : t.apiKeyAccount}</span>}
      />

      <KeyPoolModelsCard
        labels={t}
        section={section}
        items={models.map((model) => ({ id: model.id, name: model.name, hint: defaultModelHint(model), enabled: model.enabled }))}
        emptyText={status?.catalogSynced ? t.catalogEmpty : t.catalogNeverSynced}
        groupByVendor={CLINE_VENDOR_GROUPING}
        beforeList={
          <>
            <form className="dshcp-search-row" onSubmit={(event) => { event.preventDefault(); searchCatalog() }}>
              <input className="dsha-input" style={{ flex: 1, minWidth: 240 }} value={catalogQuery} placeholder={t.catalogSearchPlaceholder} disabled={busyAny} onChange={(e) => setCatalogQuery(e.target.value)} />
              <button className="dsha-btn" type="submit" disabled={busyAny || catalogQuery.trim() === ''}>
                {busy === 'catalog-search' ? t.catalogSearching : t.catalogSearch}
              </button>
            </form>
            <p className="dsha-muted" style={{ fontSize: 12 }}>{t.catalogSearchHint}</p>
            {catalogSearched && catalogResults.length === 0 && busy !== 'catalog-search' && (
              <p className="dsha-muted" style={{ fontSize: 12 }}>{t.catalogSearchEmpty}</p>
            )}
            {catalogResults.length > 0 && (
              <div className="dshcp-channels">
                {catalogResults.map((entry) => {
                  const acknowledged = catalogCreditsAck[entry.id] === true
                  return (
                    <span className="dshcp-channel" key={entry.id} data-added={entry.added} title={entry.id}>
                      {entry.id}
                      <span className="dsha-muted" style={{ fontSize: 11 }}>
                        {entry.billing === 'credits' ? t.catalogBillingCredits : t.catalogBillingSubscription}
                      </span>
                      {entry.billing === 'credits' && !entry.added && acknowledged && (
                        <span className="dsha-muted" style={{ fontSize: 11 }}>{t.catalogCreditsWarning}</span>
                      )}
                      <button
                        type="button"
                        className="dshcp-exclude"
                        disabled={busyAny || entry.added}
                        onClick={() => {
                          // First click warns on credit-billed marketplace ids; second click adds them.
                          if (entry.billing === 'credits' && !acknowledged) {
                            setCatalogCreditsAck((current) => ({ ...current, [entry.id]: true }))
                            return
                          }
                          addCatalogModel(entry.id, entry.billing === 'credits')
                        }}
                      >
                        {entry.added ? t.catalogAdded : busy === 'catalog-add:' + entry.id ? '…' : entry.billing === 'credits' && acknowledged ? t.catalogAddCredits : t.catalogAdd}
                      </button>
                    </span>
                  )
                })}
              </div>
            )}
          </>
        }
      />

      <KeyPoolContextCard labels={t} section={section} />

      <section className="dsha-group">
        <div className="dsha-grouphead"><h3>{t.testSection}</h3></div>
        <p className="dsha-muted" style={{ fontSize: 12 }}>{t.testHint}</p>
        {section.enabledModels.length === 0 && <div className="dsha-empty">{t.noModels}</div>}
        {section.enabledModels.map((model) => (
          <details className="dshcp-model" key={model.id}>
            <summary>
              <span className="dshcp-model-name" title={model.id}>{model.name}</span>
              <span className="dshcp-pill">{model.pipeline === '' ? '—' : model.pipeline}</span>
            </summary>
            <ModelTestPanel
              model={model}
              result={results[model.id] ?? {}}
              busy={busy}
              t={t}
              onTest={() => {
                setBusy('test-model:' + model.id)
                setError(null)
                void API.test(model.id).then((outcome) => {
                  applyStatus(outcome.status)
                  setResults((current) => ({ ...current, [model.id]: { test: outcome.result } }))
                }).catch((cause) => setResults((current) => ({ ...current, [model.id]: { error: errorDetail(cause) } }))).finally(() => setBusy(null))
              }}
            />
          </details>
        ))}
      </section>

      <KeyPoolUsageCard labels={t} section={section}>
        {status?.usage === null && <div className="dsha-empty">{t.usageEmpty}</div>}
        {status?.usage !== null && status?.usage !== undefined && (
          <>
            <p className="dsha-muted" style={{ fontSize: 12 }}>{t.quotaFactsScope}</p>
            {status.usage.accounts.filter((account) => !account.ok).map((account) => (
              <p className="dshcp-warning" key={account.accountId}>
                {account.alias}: {t.usageUnavailable.replace('{detail}', account.error)}
              </p>
            ))}
          </>
        )}
      </KeyPoolUsageCard>

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.historySection}</h3>
          <button className="dsha-btn" disabled={busyAny} onClick={loadHistory}>{t.historyRefresh}</button>
        </div>
        <p className="dsha-muted" style={{ fontSize: 12 }}>{t.historyHint}</p>
        {(history === null || history.entries.length === 0) && <div className="dsha-empty">{t.historyEmpty}</div>}
        {history !== null && history.entries.length > 0 && (
          <>
            <p className="dsha-muted" style={{ fontSize: 12 }}>
              {t.historyCount.replace('{count}', String(history.entries.length)).replace('{total}', String(history.total))}
            </p>
            <div className="dshcp-history">
              <div className="dshcp-history-row dshcp-history-head">
                <span>{t.historyModel}</span><span>{t.historyAccount}</span><span>{t.historyLatency}</span><span>{t.historyTokens}</span>
              </div>
              {history.entries.map((entry, index) => (
                <div className="dshcp-history-row" key={`${entry.ts}-${index}`}>
                  <span className="dshcp-history-cell" title={entry.model}>{entry.model.replace(/^cline-pass\//, '')}</span>
                  <span className="dshcp-history-cell" title={entry.account}>{entry.account || '—'}</span>
                  <span className="dshcp-history-cell">{entry.ttft > 0 ? `${entry.ttft} / ${entry.ms}ms` : `— / ${entry.ms}ms`}</span>
                  <span className="dshcp-history-cell">{entry.usageReported ? `${entry.usage.inputTokens} / ${entry.usage.outputTokens}` : '—'}</span>
                  {entry.error !== '' && <span className="dshcp-history-error" title={entry.error}>{t.historyError}: {entry.error}</span>}
                </div>
              ))}
            </div>
          </>
        )}
      </section>

      {settingsForm !== null && (
        <KeyPoolAdvancedCard
          prefix="dshcp"
          inputClassName="dsha-input"
          labels={t}
          section={section}
          fields={[
            ...baseSettingFields('cline-pass', t, settingsForm, setSettingsForm),
            { id: 'cline-pass-history-limit', label: t.historyLimit, value: settingsForm.historyLimit, kind: 'num', onChange: (historyLimit) => setSettingsForm({ ...settingsForm, historyLimit }) },
          ]}
          extraRow={
            <div className="dsha-pref-row">
              <div>
                <strong>{t.exposeTools}</strong>
                <p className="dsha-muted" style={{ fontSize: 12, marginTop: 2 }}>{t.exposeToolsHint}</p>
              </div>
              <input className="dsha-switch" type="checkbox" role="switch" aria-label={t.exposeTools} checked={status?.exposeTools === true} disabled={busyAny} onChange={toggleTools} />
            </div>
          }
        />
      )}
    </div>
  )
}

/** Observed routing facts and one ordinary model test; no routing controls. */
function ModelTestPanel({ model, result, busy, t, onTest }: {
  model: ClinePassModelDto; result: ModelResult; busy: string | null; t: typeof zh; onTest(): void
}): React.ReactElement {
  return (
    <div className="dshcp-body">
      <p className="dshcp-meta">
        {t.pipeline.replace('{pipeline}', model.pipeline === '' ? '—' : model.pipeline)}
        {model.lastProvider !== '' ? ` · ${t.lastServed.replace('{provider}', model.lastProvider).replace('{ms}', String(model.lastMs))}` : ''}
        {isClinePassAnonymousUpstream(model.lastProvider) ? ` · ⚠ ${t.anonymousChannel}` : ''}
      </p>
      <div className="dshcp-actions">
        <button className="dsha-btn" disabled={busy !== null} onClick={onTest}>
          {busy === 'test-model:' + model.id ? t.testingModel : t.testModel}
        </button>
      </div>
      {result.test !== undefined && (
        <div>
          <p className={result.test.ok ? 'dshcp-meta' : 'dshcp-warning'}>
            {result.test.ok
              ? t.testServed.replace('{provider}', result.test.actual || '—').replace('{ms}', String(result.test.ms))
              : t.testFailed.replace('{detail}', result.test.error)}
          </p>
          {result.test.anonymous && <p className="dshcp-warning">{t.anonymousServed.replace('{provider}', result.test.actual || 'openai-compatible-private')}</p>}
          {result.test.fingerprint !== '' && <p className="dshcp-meta">{t.fingerprintOk.replace('{fingerprint}', result.test.fingerprint)}</p>}
          {result.test.warnings.map((warning) => <p className="dshcp-warning" key={warning}>{warning}</p>)}
        </div>
      )}
      <LineProxySection line="cline-pass" />
      {result.error !== undefined && <p className="dshcp-warning">{result.error}</p>}
    </div>
  )
}
