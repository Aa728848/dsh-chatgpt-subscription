import React, { useEffect, useState } from 'react'
import type { SubscriptionPreferencesDto } from '../../../shared/contracts.ts'
import type {
  KimiCodeLoginFlowStatus,
  KimiCodeModelOption,
  KimiCodeReasoningEffort,
  KimiCodeRequestDiagnostic,
  KimiCodeWebStatus,
} from '../../../shared/kimi-code-contracts.ts'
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
import { CompactionRouteCard } from '../../features/CompactionRouteCard.tsx'
import { SubscriptionApi } from '../codex-chatgpt/api.ts'
import { KimiModelCapabilities } from './KimiModelCapabilities.tsx'
import { KimiQuotaCard } from './KimiQuotaCard.tsx'
import { effortLabel, effortOptions, thinkingOnlyModels, wireLabel } from './labels.ts'
import { NS_KIMI_CODE, zh } from './locales.ts'

const API = '/kimi-code/api'
const api = createLineApi(API, 'Kimi Code')

interface Props {
  onModelChange?: () => void
  loadModelDirectory?: () => void
}

/** Distinguishes reported zero from null ("not reported") or unreadable values. */
function tokenCount(value: number | null | undefined, t: typeof zh): string {
  if (value === null) return t.metricNotReported
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : t.unknownMetric
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 2)} MB`
  }
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${Math.round(bytes)} B`
}

function driftLabel(
  cause: NonNullable<NonNullable<KimiCodeWebStatus['cache']>['lastDrift']>,
  t: typeof zh,
): string {
  switch (cause) {
    case 'first-request': return t.cacheDriftFirst
    case 'stable': return t.cacheDriftStable
    case 'system-prompt': return t.cacheDriftSystemPrompt
    case 'tools': return t.cacheDriftTools
    case 'cache-key': return t.cacheDriftCacheKey
    case 'cold-key': return t.cacheDriftColdKey
    case 'image-offload': return t.cacheDriftImageOffload
    default: return String(cause)
  }
}

function KimiLatestRequestRows(input: {
  label?: string
  status: KimiCodeWebStatus
  request: KimiCodeRequestDiagnostic
  t: typeof zh
}): React.ReactElement {
  const { request, status, t } = input
  const account = status.accounts?.find((entry) => entry.id === request.accountId)?.alias
    ?? request.accountId ?? t.unknownMetric
  const outcome = request.outcome === 'success'
    ? t.cacheRequestSuccess
    : request.outcome === 'aborted' ? t.cacheRequestAborted : t.cacheRequestError
  const usage = request.usage
  const reasoning = usage?.reasoningTokens
  const reasoningRatio = usage !== undefined && reasoning !== null && reasoning !== undefined && usage.outputTokens > 0
    ? reasoning / usage.outputTokens
    : null
  return (
    <>
      <div className="dsha-row">
        <span className="dsha-label">{input.label ?? t.cacheLastRequest}</span>
        <span className="dsha-value">
          {account}{request.accountChanged ? t.cacheAccountChanged : ''} · {outcome}
        </span>
      </div>
      {usage !== undefined && (
        <>
          <div className="dsha-row">
            <span className="dsha-label">{t.cacheLastInput}</span>
            <span className="dsha-value">
              {t.cacheLastInputValue
                .replace('{fresh}', tokenCount(usage.freshTokens, t))
                .replace('{cached}', tokenCount(usage.cacheReadTokens, t))
                .replace('{written}', tokenCount(usage.cacheWriteTokens, t))}
            </span>
          </div>
          <div className="dsha-row">
            <span className="dsha-label">{t.cacheLastOutput}</span>
            <span className="dsha-value">{tokenCount(usage.outputTokens, t)}</span>
          </div>
          <div className="dsha-row">
            <span className="dsha-label">{t.cacheLastReasoning}</span>
            <span className="dsha-value">
              {reasoning == null
                ? t.metricNotReported
                : reasoningRatio === null
                  ? tokenCount(reasoning, t)
                  : t.cacheReasoningValue
                    .replace('{tokens}', tokenCount(reasoning, t))
                    .replace('{ratio}', `${(reasoningRatio * 100).toFixed(1)}%`)}
            </span>
          </div>
          {reasoning != null && reasoning >= 1_000 && reasoningRatio !== null && reasoningRatio >= 0.5 && (
            <p className="dsha-notice">{t.cacheReasoningCost}</p>
          )}
        </>
      )}
    </>
  )
}

export function KimiCodeSection({ onModelChange, loadModelDirectory }: Props): React.ReactElement {
  const [flow, setFlow] = useState<KimiCodeLoginFlowStatus | null>(null)
  const [copied, setCopied] = useState(false)
  const [apiKeyOpen, setApiKeyOpen] = useState(false)
  const [apiKeyValue, setApiKeyValue] = useState('')
  // Row id replaced by a submitted key, or null when adding a new API-key account.
  const [apiKeyTarget, setApiKeyTarget] = useState<string | null>(null)
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null)
  // Compaction routing lives in plugin-level preferences rather than this line's status document.
  const [subscriptionApi] = useState(() => new SubscriptionApi())
  const [compactionPreferences, setCompactionPreferences] = useState<SubscriptionPreferencesDto | null>(null)

  const t = useLineDict(NS_KIMI_CODE, zh)
  const line = useDeviceOAuthSection<KimiCodeWebStatus, KimiCodeModelOption>({
    api,
    onModelChange,
    loadModelDirectory,
    resetAllContextConfirm: t.contextWindowResetAllConfirm,
    reloadStatusOnQuotaError: true,
    onAccountActionSuccess: () => setFlow({ status: 'idle' }),
  })
  const { status, loading, busy, error, setError, loadStatus, notifyChange, runBusy, mutateStatus } = line

  useEffect(() => {
    let live = true
    void subscriptionApi.status()
      .then((answer) => {
        const preferences = answer?.preferences
        if (live && preferences !== undefined && preferences !== null) setCompactionPreferences(preferences)
      })
      .catch(() => undefined)
    return () => { live = false }
  }, [subscriptionApi])

  useEffect(() => {
    if (flow?.status !== 'pending') return
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const poll = await api.request<KimiCodeLoginFlowStatus>('/login/status')
          setFlow(poll)
          if (poll.status === 'complete') {
            await loadStatus()
            notifyChange()
          } else if (poll.status === 'error') {
            setError(poll.error || t.loginFailed)
          }
        } catch {
          // A failed poll is transient; the next tick retries.
        }
      })()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [flow?.status, loadStatus, notifyChange, setError, t.loginFailed])

  /** Start a sign-in; re-authorization binds the flow to the target row id. */
  const handleLogin = async (accountId?: string) => {
    await runBusy('login', async () => {
      setCopied(false)
      const next = await api.request<KimiCodeLoginFlowStatus>('/login', {
        method: 'POST',
        body: JSON.stringify(accountId === undefined ? {} : { accountId }),
      })
      setFlow(next)
    })
  }

  const handleCancelLogin = async () => {
    try {
      await api.request<KimiCodeLoginFlowStatus>('/login/cancel', { method: 'POST' })
      setFlow({ status: 'idle' })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCopyCode = async () => {
    const code = flow?.userCode
    if (!code) return
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard access can be denied; the code stays visible to copy by hand.
    }
  }

  const toggleApiKey = () => {
    setApiKeyOpen((open) => !open)
    setApiKeyTarget(null)
    setApiKeyValue('')
  }

  const handleSubmitApiKey = async () => {
    const apiKey = apiKeyValue.trim()
    if (apiKey === '') {
      setError(t.apiKeyEmpty)
      return
    }
    try {
      await mutateStatus('/login/api-key', {
        busy: 'login-api-key',
        body: apiKeyTarget === null ? { apiKey } : { apiKey, accountId: apiKeyTarget },
        syncDrafts: true,
        notify: true,
        onSuccess: () => {
          setApiKeyOpen(false)
          setApiKeyTarget(null)
        },
      })
    } finally {
      // Clear the pasted key regardless of whether the host accepted or rejected it.
      setApiKeyValue('')
    }
  }

  /** Re-authorize in place; API-key rows open the key field instead of creating a duplicate OAuth row. */
  const handleRelogin = (accountId: string) => {
    if (status?.accounts?.find((entry) => entry.id === accountId)?.authKind === 'api-key') {
      setApiKeyTarget(accountId)
      setApiKeyValue('')
      setApiKeyOpen(true)
      return
    }
    line.clearReloginAndRun(accountId, () => handleLogin(accountId))
  }

  const handleTestConnection = async () => {
    await runBusy('connection', async () => {
      setConnectionNotice(null)
      const result = await api.request<{ connected: boolean; latencyMs: number }>('/connection/test', {
        method: 'POST',
      })
      setConnectionNotice(result.connected ? `${t.testSuccess} · ${result.latencyMs} ms` : t.testFailed)
      // The probe is a real usage call, so refresh quota quietly afterward.
      await loadStatus(true)
    })
  }

  if (loading) return <LineLoadingPage label={t.loading} />

  const quota = status?.quota
  const models = status?.models ?? []
  const loginPending = flow?.status === 'pending'
  const apiKeyTargetAlias = apiKeyTarget === null
    ? null
    : (status?.accounts?.find((entry) => entry.id === apiKeyTarget)?.alias ?? apiKeyTarget)
  const offeredEfforts = effortOptions(models)
  const savedEffort = status?.defaultReasoningEffort ?? null
  // Keep a saved level visible and flagged when the currently checked models do not accept it.
  const staleEffort = savedEffort !== null && !offeredEfforts.includes(savedEffort) ? savedEffort : null
  const thinkingOnly = thinkingOnlyModels(models.filter((model) => model.enabled))

  return (
    <div className="dsha-page">
      <AccountPoolSection
        accounts={status?.accounts ?? []}
        activeAccountId={status?.activeAccountId}
        rotationStrategy={status?.rotationStrategy ?? 'sequential'}
        busy={busy}
        labels={t}
        onLogin={() => void handleLogin()}
        renderLoginActions={() => (
          <div className="dsha-account-add-actions dshkc-login-actions">
            <button className="dsha-btn dsha-btn-primary" disabled={busy !== null} onClick={() => void handleLogin()}>
              {loginPending ? t.waitingAuthorization : busy === 'login' ? t.requestingCode : t.addAccount}
            </button>
            <button
              className="dsha-btn"
              disabled={busy !== null}
              aria-expanded={apiKeyOpen}
              aria-controls="dshkc-apikey-body"
              onClick={toggleApiKey}
            >
              {t.apiKeyLogin}
            </button>
          </div>
        )}
        renderDetails={(entry) => (entry.authKind === 'api-key'
          ? <span>{t.authMethod}: {t.authMethodApiKey}</span>
          : null)}
        onSetPrimary={(accountId) => void line.handleAccountAction('set-primary', accountId)}
        onDelete={(accountId) => void line.handleAccountAction('delete', accountId)}
        onClearCooldown={(accountId) => void line.handleAccountAction('clear-cooldown', accountId)}
        onRelogin={handleRelogin}
        onSetStrategy={(strategy) => void line.handleSetStrategy(strategy)}
        showQuota
        accountCardClassName="dsha-account-card--kimi"
        omitDetails={['lastUsed', 'expires']}
        renderQuota={(entry, _index, now) => (
          <KimiQuotaCard
            quota={entry.quota}
            // Fall back to line-level snapshot/credential plan when the account row has not received a tier yet.
            planName={entry.planName ?? entry.planLabel ?? quota?.planName ?? status?.account?.planName ?? null}
            lastUsedAt={entry.lastUsedAt}
            expiresAt={entry.expiresAt}
            now={now}
            labels={t}
          />
        )}
      >
        {loginPending && (
          <div className="dsha-device-box">
            <strong>{t.deviceCodeSection}</strong>
            <p className="dsha-muted">{t.deviceCodeHint}</p>
            {flow?.userCode && (
              <div className="dsha-code-row">
                <span className="dsha-code">{flow.userCode}</span>
                <button className="dsha-btn" onClick={() => void handleCopyCode()}>
                  {copied ? t.copied : t.copyCode}
                </button>
              </div>
            )}
            {flow?.verificationUriComplete && (
              <a
                className="dsha-link"
                href={flow.verificationUriComplete}
                target="_blank"
                rel="noreferrer noopener"
              >
                {flow.verificationUriComplete}
              </a>
            )}
            <div className="dsha-row">
              <span className="dsha-label">{t.codeExpires}</span>
              <span className="dsha-value">{formatDate(flow?.expiresAt)}</span>
            </div>
            <div className="dsha-actions">
              {flow?.verificationUriComplete && (
                <a
                  className="dsha-btn"
                  href={flow.verificationUriComplete}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  {t.openSignInPage}
                </a>
              )}
              <button className="dsha-btn" disabled={busy !== null} onClick={() => void handleCancelLogin()}>
                {t.cancelSignIn}
              </button>
            </div>
          </div>
        )}

        {apiKeyOpen && (
          <div className="dshkc-apikey" id="dshkc-apikey-body">
            <p className="dsha-muted">
              {apiKeyTargetAlias === null ? t.apiKeyHint : t.apiKeyReplaceHint.replace('{alias}', apiKeyTargetAlias)}
            </p>
            <div className="dshkc-apikey-row">
              <input
                type="password"
                className="dsha-select"
                autoComplete="off"
                spellCheck={false}
                aria-label={t.apiKeyLogin}
                placeholder={t.apiKeyPlaceholder}
                value={apiKeyValue}
                disabled={busy !== null}
                onChange={(event) => setApiKeyValue(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void handleSubmitApiKey()
                }}
              />
              <button
                className="dsha-btn dsha-btn-primary"
                disabled={busy !== null || apiKeyValue.trim() === ''}
                onClick={() => void handleSubmitApiKey()}
              >
                {busy === 'login-api-key' ? t.apiKeySubmitting : t.apiKeySubmit}
              </button>
            </div>
          </div>
        )}

        {status?.quotaError != null && <p className="dsha-notice">{status.quotaError}</p>}
        <div className="dsha-actions">
          <button
            className="dsha-btn"
            disabled={busy !== null || !status?.authenticated}
            onClick={() => void line.handleRefreshQuota()}
          >
            {busy === 'quota' ? t.refreshingQuota : t.refreshQuota}
          </button>
        </div>
      </AccountPoolSection>

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.connection}</h3>
        </div>
        <div className="dsha-row">
          <span className="dsha-label">{t.oauthHost}</span>
          <span className="dsha-value">{status?.oauthHost || '—'}</span>
        </div>
        <div className="dsha-row">
          <span className="dsha-label">{t.codingEndpoint}</span>
          <span className="dsha-value">{status?.codingBaseUrl || '—'}</span>
        </div>
        <p className="dsha-notice">
          {status?.serving === false && status.conflict
            ? t.routeConflict.replace('{detail}', status.conflict)
            : t.routeOwned}
        </p>
        {connectionNotice && <p className="dsha-muted">{connectionNotice}</p>}
        <div className="dsha-actions">
          <button
            className="dsha-btn"
            disabled={busy !== null || !status?.authenticated}
            onClick={() => void handleTestConnection()}
          >
            {busy === 'connection' ? t.testingConnection : t.testConnection}
          </button>
        </div>
      </section>

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.cacheSection}</h3>
        </div>
        <p className="dsha-muted">{t.cacheDesc}</p>
        {status?.cacheHint != null && (
          <div className="dsha-warn">{t.cacheExpired.replace('{tokens}', status.cacheHint.totalTokens.toLocaleString())}</div>
        )}
        {status?.cache == null ? (
          <div className="dsha-empty">{t.cacheEmpty}</div>
        ) : (
          <div className="dsha-quota-card">
            <div className="dsha-meter-wrap">
              <div className="dsha-meter-label">
                <span>{t.cacheHitRatio}</span>
                <strong>
                  {status.cache.hitRatio === null ? '—' : `${(status.cache.hitRatio * 100).toFixed(1)}%`}
                </strong>
              </div>
              <div className={`dsha-meter ${(status.cache.hitRatio ?? 0) >= 0.9 ? 'dsha-meter-green' : 'dsha-meter-cyan'}`}>
                <span style={{ width: `${Math.round((status.cache.hitRatio ?? 0) * 100)}%` }} />
              </div>
              <div className="dsha-meter-meta">
                <span>{t.cacheCached}: {status.cache.cachedTokens.toLocaleString()}</span>
                <span>{t.cacheFresh}: {status.cache.freshTokens.toLocaleString()}</span>
                <span>{t.cacheOutput}: {status.cache.outputTokens.toLocaleString()}</span>
                <span>{t.cacheRequests}: {status.cache.requests}</span>
              </div>
            </div>
            {status.cache.lastDrift !== undefined && (
              <div className="dsha-row">
                <span className="dsha-label">{t.cacheDrift}</span>
                <span className="dsha-value">{driftLabel(status.cache.lastDrift, t)}</span>
              </div>
            )}
            {status.cache.opening !== undefined && (
              <div className="dsha-row">
                <span className="dsha-label">{t.cacheOpening}</span>
                <span className="dsha-value">
                  {t.cacheOpeningValue
                    .replace('{cached}', status.cache.opening.cachedTokens.toLocaleString())
                    .replace('{tokens}', status.cache.opening.promptTokens.toLocaleString())
                    .replace('{ratio}', `${(status.cache.opening.hitRatio * 100).toFixed(1)}%`)}
                </span>
              </div>
            )}
            {status.cache.continuation !== undefined && (
              <div className="dsha-row">
                <span className="dsha-label">{t.cacheContinuation}</span>
                <span className="dsha-value">
                  {t.cacheContinuationValue
                    .replace('{cached}', status.cache.continuation.cachedTokens.toLocaleString())
                    .replace('{expected}', status.cache.continuation.expectedCachedTokens.toLocaleString())
                    .replace('{fresh}', status.cache.continuation.freshTokens.toLocaleString())
                    .replace('{ratio}', `${(status.cache.continuation.retentionRatio * 100).toFixed(1)}%`)}
                </span>
              </div>
            )}
            {status.cache.lastRequest !== undefined && (
              <KimiLatestRequestRows status={status} request={status.cache.lastRequest} t={t} />
            )}
            {status.cache.auxiliaryRequests?.filter(entry => entry.purpose === 'compaction').slice(-1).map(request => (
              <KimiLatestRequestRows key={request.id} label={t.cacheCompactionRequest} status={status} request={request} t={t} />
            ))}
            {status.cache.idleWarmup && (
              <div className="dsha-row">
                <span className="dsha-label">{t.idleWarmup}</span>
                <span className="dsha-value">{t[`idle_${status.cache.idleWarmup}`]}</span>
              </div>
            )}
            {/* Keep cache writes separate from fresh prompt tokens because they are billed distinctly. */}
            <div className="dsha-row">
              <span className="dsha-label">{t.cacheWrite}</span>
              <span className="dsha-value">{tokenCount(status.cache.cacheWriteTokens, t)}</span>
            </div>
            {status.cache.warmup !== undefined && (
              <div className="dsha-row">
                <span className="dsha-label">{t.cacheWarmupLabel}</span>
                <span className="dsha-value">
                  {(status.cache.warmup.warmup ? t.cacheWarmupWarming : t.cacheWarmupSettled)
                    .replace('{hits}', String(status.cache.warmup.consecutiveHits))
                    .replace('{required}', String(status.cache.warmup.requiredHits))
                    .replace('{chars}', status.cache.warmup.maxChars.toLocaleString())}
                </span>
              </div>
            )}
            {status.cache.imageBudget !== undefined && (
              <div className="dsha-row">
                <span className="dsha-label">{t.cacheImageBudgetLabel}</span>
                <span className="dsha-value">
                  {(status.cache.imageBudget.droppedImages > 0
                    ? t.cacheImageBudgetDropped
                    : t.cacheImageBudgetValue)
                    .replace('{used}', formatByteSize(status.cache.imageBudget.requestImageBytes))
                    .replace('{budget}', formatByteSize(status.cache.imageBudget.budgetBytes))
                    .replace('{low}', formatByteSize(status.cache.imageBudget.lowBudgetBytes))
                    .replace('{dropped}', String(status.cache.imageBudget.droppedImages))}
                </span>
              </div>
            )}
          </div>
        )}
      </section>

      <CompactionRouteCard
        api={subscriptionApi}
        preferences={compactionPreferences}
        labels={{
          title: t.compactionRoute,
          hint: t.compactionRouteHint,
          provider: t.compactionRouteProvider,
          model: t.compactionRouteModel,
          save: t.compactionRouteSave,
          clear: t.compactionRouteClear,
          change: t.compactionRouteChange,
          follow: t.compactionRouteFollow,
          saved: t.compactionRouteSaved,
          failed: t.compactionRouteFailed,
          noVideo: t.compactionRouteNoVideo,
          noImage: t.compactionRouteNoImage,
          empty: t.compactionRouteEmpty,
        }}
        onSaved={setCompactionPreferences}
      />

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.modelsSection}</h3>
          <button className="dsha-btn" disabled={busy !== null} onClick={() => void line.handleRefreshCatalog()}>
            {busy === 'catalog' ? t.refreshingCatalog : t.refreshCatalog}
          </button>
        </div>
        <p className="dsha-muted dsha-models-hint">{t.modelsHint}</p>
        <ModelChecklist
          items={models.map((model: KimiCodeModelOption) => ({
            id: model.id,
            name: model.name,
            hint: [
              wireLabel(model.wire, t),
              ...(model.thinkingType === 'only' ? [t.capThinkingOnly] : []),
              ...(model.supportsVideo ? [t.capVideo] : []),
              ...(model.supportsDynamicTools ? [t.capDynamicTools] : []),
              ...(model.minimumPlan ? [t.capPlan.replace('{plan}', model.minimumPlan)] : []),
            ].join(' · '),
            enabled: model.enabled,
          }))}
          busy={busy !== null}
          onToggle={line.toggleModel}
          onToggleAll={line.setAllModels}
          groupByVendor
          labels={{ selectAll: t.selectAll, clearAll: t.unselectAll, list: t.modelsSection }}
        />
        {status !== null && models.length > 0 && <KimiModelCapabilities models={models} />}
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
              void line.patchSetting({ defaultReasoningEffort: value === '' ? null : (value as KimiCodeReasoningEffort) })
            }}
          >
            <option value="">{t.defaultEffortAuto}</option>
            {offeredEfforts.map((effort) => (
              <option key={effort} value={effort}>{effortLabel(effort, t)}</option>
            ))}
            {staleEffort !== null && (
              <option value={staleEffort}>
                {effortLabel(staleEffort, t)} · {t.effortNotOffered}
              </option>
            )}
          </select>
        </div>
        {thinkingOnly.length > 0 && (
          <p className="dsha-notice">
            {t.effortThinkingOnlyNote.replace('{models}', thinkingOnly.map((model) => model.name).join(' · '))}
          </p>
        )}
        <div className="dsha-pref-row">
          <div>
            <strong>{t.autoCompactAfterTasks}</strong>
            <p className="dsha-muted">{t.autoCompactAfterTasksHint}</p>
          </div>
          <input
            type="checkbox"
            role="switch"
            className="dsha-switch"
            aria-label={t.autoCompactAfterTasks}
            checked={status?.autoCompactAfterTasks === true}
            disabled={busy !== null || status === null}
            onChange={(event) => { void line.patchSetting({ autoCompactAfterTasks: event.currentTarget.checked }) }}
          />
        </div>
        <div className="dsha-pref-row">
          <div>
            <strong>{t.cacheNote}</strong>
            <p className="dsha-muted">{t.cacheNoteHint}</p>
          </div>
        </div>
      </section>

      <ContextWindowSection
        line={line}
        labels={t}
        metaClassName="dsha-model-meta"
        getMeta={(model) => (model.defaultContextWindow < model.contextWindow
          ? formatCapacity(model.contextWindow)
          : undefined)}
      />

      <LineProxySection line="kimi-code" />
      <LineErrorBanner error={error} />
    </div>
  )
}
