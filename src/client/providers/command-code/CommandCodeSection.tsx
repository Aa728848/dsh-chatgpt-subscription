import React, { useState } from 'react'
import type {
  CommandCodeModelOption,
  CommandCodeReasoningEffort,
  CommandCodeWebStatus,
  CommandCodeWire,
} from '../../../shared/command-code-contracts.ts'
import { COMMAND_CODE_REASONING_EFFORTS } from '../../../shared/command-code-contracts.ts'
import { AccountPoolSection } from '../../common/AccountPoolSection.tsx'
import {
  ContextWindowSection,
  LineErrorBanner,
  LineLoadingPage,
  useDeviceOAuthSection,
} from '../../common/DeviceOAuthSectionParts.tsx'
import { formatCapacity, formatDate } from '../../common/format.ts'
import { createLineApi } from '../../common/line-api.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { NS_COMMAND_CODE, zh } from './locales.ts'
import { commandCodeModelVendor } from './model-vendors.ts'

/** Nested label table kept here because the locale dictionary accepts only flat strings. */
const EFFORT_LABELS: Record<CommandCodeReasoningEffort, string> = {
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
}

const API = '/command-code/api'
const api = createLineApi(API, 'Command Code')

interface Props {
  onModelChange?: () => void
  loadModelDirectory?: () => void
}

interface LoginPollStatus {
  status: string
  authUrl?: string
  error?: string
  progress?: string
}

/** Route name shown next to a model; the provider serves each model on one fixed wire. */
function wireLabel(wire: CommandCodeWire, t: { wireAnthropic: string; wireOpenai: string; wireResponses: string }): string {
  if (wire === 'anthropic') return t.wireAnthropic
  if (wire === 'responses') return t.wireResponses
  return t.wireOpenai
}

export function CommandCodeSection({ onModelChange, loadModelDirectory }: Props): React.ReactElement {
  const [loginProgress, setLoginProgress] = useState<string | null>(null)
  const [apiKey, setApiKey] = useState('')
  const t = useLineDict(NS_COMMAND_CODE, zh)

  const line = useDeviceOAuthSection<CommandCodeWebStatus, CommandCodeModelOption>({
    api,
    onModelChange,
    loadModelDirectory,
    resetAllContextConfirm: t.contextWindowResetAllConfirm,
  })
  const { status, loading, busy, error, setBusy, setError, loadStatus, notifyChange, runBusy, mutateStatus } = line

  const handleLogin = async () => {
    try {
      setBusy('login')
      setError(null)
      setLoginProgress(null)
      const flow = await api.request<LoginPollStatus>('/login', { method: 'POST' })
      if (flow.authUrl) window.open(flow.authUrl, '_blank')
      const pollTimer = window.setInterval(() => {
        void (async () => {
          try {
            const poll = await api.request<LoginPollStatus>('/login/status')
            if (poll.progress) setLoginProgress(poll.progress)
            if (poll.status === 'complete') {
              window.clearInterval(pollTimer)
              setBusy(null)
              setLoginProgress(null)
              await loadStatus()
              notifyChange()
            } else if (poll.status === 'error') {
              window.clearInterval(pollTimer)
              setBusy(null)
              setLoginProgress(null)
              setError(poll.error || t.loginFailed)
            }
          } catch {
            // A failed poll is transient; the next tick retries.
          }
        })()
      }, 1500)
      window.setTimeout(() => {
        window.clearInterval(pollTimer)
        setBusy(null)
        setLoginProgress(null)
      }, 5 * 60 * 1000)
    } catch (err) {
      setBusy(null)
      setLoginProgress(null)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleApiKey = async () => {
    await mutateStatus('/login/apikey', {
      busy: 'apikey',
      body: { apiKey },
      notify: true,
      onSuccess: () => setApiKey(''),
    })
  }

  const handleTestConnection = async () => {
    await runBusy('connection', async () => {
      await api.post('/connection/test')
      await loadStatus(true)
    })
  }

  if (loading) return <LineLoadingPage label={t.loading} />

  const quota = status?.quota

  return (
    <div className="dsha-page">
      <AccountPoolSection
        accounts={status?.accounts ?? []}
        activeAccountId={status?.activeAccountId}
        rotationStrategy={status?.rotationStrategy ?? 'sequential'}
        busy={busy}
        labels={t}
        loginBusyLabel={busy === 'login' ? (loginProgress || t.signingIn) : undefined}
        onLogin={() => void handleLogin()}
        onSetPrimary={(accountId) => void line.handleAccountAction('set-primary', accountId)}
        onDelete={(accountId) => void line.handleAccountAction('delete', accountId)}
        onClearCooldown={(accountId) => void line.handleAccountAction('clear-cooldown', accountId)}
        onRelogin={(accountId) => line.clearReloginAndRun(accountId, handleLogin)}
        onSetStrategy={(strategy) => void line.handleSetStrategy(strategy)}
        showQuota
        renderDetails={(entry) => (
          <>
            {entry.keyName && <span>{t.keyName}: {entry.keyName}</span>}
            {entry.planLabel && <span>{t.plan}: {entry.planLabel}</span>}
          </>
        )}
      >
        <p className="dsha-muted" style={{ paddingTop: 12 }}>{t.apiKeyHint}</p>
        <div className="dsha-capacity-control">
          <input
            type="password"
            aria-label={t.apiKeySection}
            placeholder={t.apiKeyPlaceholder}
            value={apiKey}
            onChange={(event) => setApiKey(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && apiKey.trim() !== '') void handleApiKey()
            }}
          />
          <button
            type="button"
            className="dsha-context-save"
            disabled={busy !== null || apiKey.trim() === ''}
            onClick={() => void handleApiKey()}
          >
            {busy === 'apikey' ? t.apiKeySaving : t.apiKeySave}
          </button>
        </div>
      </AccountPoolSection>

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.connection}</h3>
        </div>
        <p className="dsha-notice">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
        <div className="dsha-actions">
          <button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={() => void handleTestConnection()}>
            {busy === 'connection' ? t.testingConnection : t.testConnection}
          </button>
        </div>
      </section>

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.modelsSection}</h3>
          <button className="dsha-btn" disabled={busy !== null} onClick={() => void line.handleRefreshCatalog()}>
            {busy === 'catalog' ? t.refreshingCatalog : t.refreshCatalog}
          </button>
        </div>
        <p className="dsha-muted dsha-models-hint">{t.modelsHint}</p>
        {status?.catalogStale !== undefined && (
          <p className="dsha-muted" data-testid="command-code-catalog-freshness">
            {status.catalogStale ? t.catalogStale : t.catalogFresh} · {formatDate(status.catalogFetchedAt)}
          </p>
        )}
        {status?.zeroDataRetention === true && (
          <p className="dsha-notice" data-testid="command-code-zdr">{t.zdrEnabled}</p>
        )}
        <ModelChecklist
          items={(status?.models ?? []).map((model: CommandCodeModelOption) => ({
            id: model.id,
            name: model.name,
            hint: model.defaultContextWindow > 0
              ? `${wireLabel(model.wire, t)} · ${formatCapacity(model.defaultContextWindow)}`
              : wireLabel(model.wire, t),
            enabled: model.enabled,
            group: commandCodeModelVendor(model, t.otherVendor),
          }))}
          busy={busy !== null}
          onToggle={line.toggleModel}
          onToggleAll={line.setAllModels}
          onToggleGroup={line.toggleModelGroup}
          groupByVendor
          labels={{
            selectAll: t.selectAll,
            clearAll: t.unselectAll,
            list: t.modelsSection,
            allGroups: t.allVendors,
            enabledGroup: t.enabledModels,
            searchPlaceholder: t.searchModelsPlaceholder,
            noMatches: t.noMatchingModels,
            groupsNav: t.vendorsNav,
          }}
        />
      </section>

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.enhanced}</h3>
        </div>
        <div className="dsha-pref-row">
          <div>
            <strong>{t.defaultReasoningEffort}</strong>
            <p className="dsha-muted">{t.defaultReasoningEffortHint}</p>
          </div>
          <select
            className="dsha-select"
            aria-label={t.defaultReasoningEffort}
            value={status?.defaultReasoningEffort ?? ''}
            disabled={busy !== null}
            onChange={(event) => {
              const value = event.currentTarget.value
              void line.patchSetting({ defaultReasoningEffort: value === '' ? null : (value as CommandCodeReasoningEffort) })
            }}
          >
            <option value="">{t.defaultEffortAuto}</option>
            {COMMAND_CODE_REASONING_EFFORTS.map((effort) => (
              <option key={effort} value={effort}>{EFFORT_LABELS[effort]}</option>
            ))}
          </select>
        </div>
        <div className="dsha-pref-row">
          <div>
            <strong>{t.videoRead}</strong>
            <p className="dsha-muted">{t.videoReadHint}</p>
          </div>
          <input
            type="checkbox"
            role="switch"
            className="dsha-switch"
            aria-label={t.videoRead}
            checked={status?.videoRead === true}
            disabled={busy !== null || status === null || status.enabled === false}
            onChange={(event) => { void line.patchSetting({ videoRead: event.currentTarget.checked }) }}
          />
        </div>
        <div className="dsha-pref-row">
          <div>
            <strong>{t.zdrToggle}</strong>
            <p className="dsha-muted">{status?.zeroDataRetentionLocked === true ? t.zdrLocked : t.zdrToggleHint}</p>
          </div>
          <input
            type="checkbox"
            role="switch"
            className="dsha-switch"
            aria-label={t.zdrToggle}
            data-testid="command-code-zdr-toggle"
            checked={status?.zeroDataRetention === true}
            disabled={busy !== null || status === null || status.zeroDataRetentionLocked === true}
            onChange={(event) => { void line.patchSetting({ zeroDataRetention: event.currentTarget.checked }) }}
          />
        </div>
      </section>

      <ContextWindowSection line={line} labels={t} />

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.quotaSection}</h3>
          <button
            className="dsha-btn"
            disabled={busy !== null || !status?.authenticated}
            onClick={() => void line.handleRefreshQuota()}
          >
            {busy === 'quota' ? t.refreshingQuota : t.refreshQuota}
          </button>
        </div>
        <p className="dsha-muted">{t.quotaDesc}</p>
        {/* Quota bars live on each account card; this block keeps only credits, shareless meters and freshness. */}
        <p className="dsha-muted">{t.quotaFactsScope}</p>

        {!status?.authenticated ? (
          <div className="dsha-empty">{t.signedOut}</div>
        ) : quota === null || quota === undefined ? (
          <div className="dsha-empty">{busy === 'quota' ? t.refreshingQuota : t.quotaEmpty}</div>
        ) : (
          <div className="dsha-quota-card">
            <div className="dsha-quota-title">
              <strong>{t.quotaCredits}</strong>
              <span>
                {quota.unlimited
                  ? t.quotaUnlimited
                  : quota.creditBalance !== null
                    ? quota.creditBalance
                    : '—'}
              </span>
            </div>

            {quota.meters.filter((meter) => meter.remainingFraction === null).map((meter) => (
              <div key={meter.id} className="dsha-meter-wrap">
                <div className="dsha-meter-label">
                  <span>{meter.label}</span>
                  <strong>{meter.limit ?? '—'}</strong>
                </div>
                {meter.used !== null && (
                  <div className="dsha-meter-meta"><span>{meter.used} / {meter.limit ?? '—'}</span></div>
                )}
                {meter.description !== null && (
                  <div className="dsha-meter-meta"><span>{meter.description}</span></div>
                )}
              </div>
            ))}

            {quota.meters.length === 0 && quota.windows.length === 0 && (
              <div className="dsha-empty">{t.quotaEmpty}</div>
            )}

            <div className="dsha-timestamp">
              {t.updatedAt.replace('{time}', new Date(quota.fetchedAt).toLocaleString())}
            </div>
          </div>
        )}
      </section>

      <LineProxySection line="command-code" />
      <LineErrorBanner error={error} />
    </div>
  )
}
