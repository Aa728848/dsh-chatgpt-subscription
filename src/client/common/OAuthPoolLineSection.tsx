/** Shared settings card shell and formatting helpers for OAuth account-pool lines (Qoder, Step Code, GLM). */
import React from 'react'
import type { AccountRotationStrategy, PoolAccountSummaryDto } from '../../shared/account-pool-contracts.ts'
import type { LineProxyProviderId } from '../../shared/contracts.ts'
import type { AccountPoolLabels } from './account-pool-labels.ts'
import { AccountPoolSection } from './AccountPoolSection.tsx'
import { ContextWindowEditor } from './ContextWindowEditor.tsx'
import { formatCapacity, formatDate } from './format.ts'
import { LineProxySection } from './LineProxySection.tsx'
import { ModelChecklist, type ModelChecklistItem } from './ModelChecklist.tsx'
import type { OAuthPoolActionsBase, OAuthPoolDerivedBase, OAuthPoolStateBase } from './useOAuthPoolSection.ts'

export const OAUTH_EFFORT_LABEL_KEYS = {
  minimal: 'effortMinimal', low: 'effortLow', medium: 'effortMedium',
  high: 'effortHigh', xhigh: 'effortXHigh', max: 'effortMax',
} as const

export type OAuthEffortLocaleKey = (typeof OAUTH_EFFORT_LABEL_KEYS)[keyof typeof OAUTH_EFFORT_LABEL_KEYS]

/** Formats a 0–1 ratio as a percentage with at most one decimal place. */
export function percentText(ratio: number): string {
  const value = Math.max(0, Math.min(1, ratio))
  try { return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value * 100)}%` }
  catch { return `${Math.round(value * 100)}%` }
}

/** Formats an integer token count with locale grouping, falling back to plain digits if `Intl` throws. */
export function tokenText(value: number): string {
  try { return new Intl.NumberFormat().format(value) }
  catch { return String(value) }
}

/** Collapsible supplementary notes: keeps full prose in the DOM for accessibility without crowding the card. */
export function OAuthMoreNotes({ prefix, summary, paragraphs }: {
  prefix: string; summary?: string; paragraphs?: ReadonlyArray<string | null | undefined>
}): React.JSX.Element | null {
  if (summary === undefined || summary === '' || paragraphs === undefined) return null
  const kept = paragraphs.filter((line): line is string => line !== undefined && line !== null && line !== '')
  if (kept.length === 0) return null
  return (
    <details className={`${prefix}-details`}>
      <summary>{summary}</summary>
      {kept.map((line, index) => <p key={`note:${index}`}>{line}</p>)}
    </details>
  )
}

export interface OAuthLoginFlowDisplay {
  status: string; authorizeUrl?: string; progress?: string; pollIntervalSec?: number
  expiresAt?: number; uid?: string; email?: string; userName?: string; completedAt?: number
  error?: string; retryable?: boolean
}

export interface OAuthConnectionDisplay {
  connected: boolean; latencyMs: number
  account?: { alias?: string; accountName?: string } | null; model?: string | null; error?: string | null
}

export interface OAuthCacheDisplay {
  cacheReadTokens: number; missedInputTokens: number; cacheWriteTokens: number; requests: number | null
}

export interface OAuthStatusDisplay {
  activeAccountId?: string; rotationStrategy?: AccountRotationStrategy; serving?: boolean; conflict?: string | null
  defaultReasoningEffort?: string | null; contextWindowOverrides: Record<string, number>
  quotaRefreshing?: boolean; quotaError?: string | null
}

export interface OAuthModelDisplay {
  id: string; name: string; enabled: boolean; contextWindow: number; defaultContextWindow: number
}

export type OAuthPoolLineLabels = Record<
  | 'loading' | 'pageDesc' | 'title' | 'addAccount' | 'authorizing' | 'adopt' | 'adopting' | 'dismiss'
  | 'loginPending' | 'authorizeUrl' | 'openAuthorizeUrl' | 'progress' | 'pollEvery' | 'loginExpiresAt'
  | 'loginCompleteNoAccount' | 'loginComplete' | 'loginCompletedAt'
  | 'loginError' | 'loginRetryable' | 'loginNotRetryable' | 'cancelLoginBusy' | 'cancelLogin'
  | 'loginHaveAccounts' | 'loginIdle'
  | 'manualPasteSection' | 'manualPasteHint' | 'manualPastePlaceholder' | 'manualPasteSubmitting' | 'manualPasteSubmit'
  | 'connection' | 'routeConflict' | 'routeOwned' | 'testSuccess' | 'testLatency' | 'testFailedDetail' | 'testingConnection' | 'testConnection'
  | 'modelsSection' | 'refreshingCatalog' | 'refreshCatalog' | 'modelsHint' | 'modelsUnavailable'
  | 'selectAll' | 'unselectAll' | 'modelChecklistCount'
  | 'contextWindowSection' | 'contextWindowHint' | 'tokens' | 'save' | 'saving'
  | 'contextWindowReset' | 'contextWindowResetAll' | 'contextWindowNoneEnabled'
  | 'quotaSection' | 'quotaRefreshing' | 'quotaRefresh' | 'quotaRefreshingNote' | 'quotaErrorLabel' | 'quotaSignedOut' | 'quotaEmpty',
  string
> & Partial<Record<
  | 'moreNotes' | 'cacheSection' | 'cacheStatScope' | 'cacheEmpty' | 'cacheHitRatio' | 'cacheHitRatioUnavailable'
  | 'cacheReadTokens' | 'cacheMissedTokens' | 'cacheWriteTokens' | 'cacheRequests'
  | 'enabledModelIdsSemantics' | 'modelsHintExtra'
  | 'defaultEffort' | 'defaultEffortHint' | 'defaultEffortModel' | 'defaultEffortHintExtra' | OAuthEffortLocaleKey
  | 'contextWindowHintExtra',
  string
>>

export interface OAuthPoolViewLike<
  Status extends OAuthStatusDisplay,
  Connection extends OAuthConnectionDisplay,
  AdoptResult,
  Account extends PoolAccountSummaryDto,
  Model extends OAuthModelDisplay,
  Login extends OAuthLoginFlowDisplay,
  Quota,
  Selector extends string,
> {
  state: OAuthPoolStateBase<Status, Connection, AdoptResult>
  derived: OAuthPoolDerivedBase<Account, Model, Login, Quota> & {
    poolLabels: AccountPoolLabels
    cache?: OAuthCacheDisplay | null
    cacheHitRatio?: number | null
  }
  actions: OAuthPoolActionsBase<Selector> & { setModelGroup?: (ids: string[], enabled: boolean) => void }
}

export function OAuthPoolLineSection<
  Status extends OAuthStatusDisplay,
  Connection extends OAuthConnectionDisplay,
  AdoptResult,
  Account extends PoolAccountSummaryDto,
  Model extends OAuthModelDisplay,
  Login extends OAuthLoginFlowDisplay,
  Quota,
  Selector extends string,
>({
  provider, prefix, labels: t, view, selector, showPrimaryLogin = true, pasteInputType = 'password',
  renderAccountDetails, formatAdoptResult, cacheSlot, modelsSlot, onChangeEffort, afterContextWindow, quotaSlot, afterQuota,
}: {
  provider: LineProxyProviderId
  prefix: string
  labels: OAuthPoolLineLabels
  view: OAuthPoolViewLike<Status, Connection, AdoptResult, Account, Model, Login, Quota, Selector>
  selector: {
    label: string; hint: string; value: Selector; activeLabel: string
    options: ReadonlyArray<{ value: Selector; label: string }>; onChange: (value: string) => void
    extra?: React.ReactNode; notes?: ReadonlyArray<string | null>
  }
  showPrimaryLogin?: boolean
  pasteInputType?: 'password' | 'text'
  renderAccountDetails: (account: Account) => React.ReactNode
  formatAdoptResult: (result: AdoptResult) => string
  cacheSlot?: { showWriteInMeta?: boolean; inCardExtra?: React.ReactNode; afterCardExtra?: React.ReactNode; notes?: ReadonlyArray<string | null> }
  modelsSlot: { beforeList?: React.ReactNode; mapItem: (model: Model) => ModelChecklistItem }
  onChangeEffort?: (value: string) => void
  afterContextWindow?: React.ReactNode
  quotaSlot: {
    beforeScope?: React.ReactNode
    beforeBody?: React.ReactNode
    renderCard: (quota: Quota) => React.ReactNode
    notes?: ReadonlyArray<string | null>
  }
  afterQuota?: React.ReactNode
}): React.JSX.Element {
  const { status, loading, busy, error, connection, adoptResult, pasteValue, pasteOpen, contextDrafts, savingModel } = view.state
  const { accounts, models, contextModels, overrideCount, login, quota, authenticated, poolLabels } = view.derived
  const cache = view.derived.cache ?? null
  const hitRatio = view.derived.cacheHitRatio ?? null
  const { actions } = view
  const loginIdentity = login === null
    ? undefined
    : [login.uid, login.email, login.userName].find((value) => value !== undefined && value !== '')

  if (loading) return <div className="dsha-page"><div className="dsha-empty">{t.loading}</div></div>

  return (
    <div className="dsha-page">
      <p className="dsha-muted">{t.pageDesc}</p>

      <section className="dsha-group">
        <div className="dsha-grouphead"><h3>{t.title}</h3></div>
        <div className="dsha-pref-row">
          <div><strong>{selector.label}</strong><p className="dsha-muted">{selector.hint}</p></div>
          <select className="dsha-select" aria-label={selector.label} value={selector.value} disabled={busy !== null} onChange={(e) => selector.onChange(e.currentTarget.value)}>
            {selector.options.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        </div>
        {selector.extra}
        <OAuthMoreNotes prefix={prefix} summary={t.moreNotes} paragraphs={selector.notes} />
      </section>

      {error !== null && <div className="dsha-error" role="alert">{error}</div>}

      <AccountPoolSection
        accounts={accounts}
        activeAccountId={status?.activeAccountId}
        rotationStrategy={status?.rotationStrategy ?? 'sequential'}
        labels={poolLabels}
        busy={busy}
        showQuota
        onLogin={() => void actions.login(selector.value)}
        onSetPrimary={(id) => void actions.accountAction('set-primary', id)}
        onDelete={(id) => void actions.accountAction('delete', id)}
        onClearCooldown={(id) => void actions.accountAction('clear-cooldown', id)}
        onRelogin={(id) => void actions.accountAction('relogin', id)}
        onSetStrategy={(strategy) => void actions.setStrategy(strategy)}
        renderLoginActions={() => (
          <div className="dsha-account-add-actions">
            {showPrimaryLogin && (
              <button className="dsha-btn dsha-btn-primary" disabled={busy !== null} aria-label={`${t.addAccount}（${selector.activeLabel}）`} onClick={() => void actions.login(selector.value)}>
                {busy === `login:${selector.value}` ? t.authorizing : t.addAccount}
              </button>
            )}
            <button className="dsha-btn" disabled={busy !== null} aria-label={t.adopt} onClick={() => void actions.adopt()}>
              {busy === 'adopt' ? t.adopting : t.adopt}
            </button>
          </div>
        )}
        renderDetails={renderAccountDetails}
      >
        {login !== null && login.status !== 'idle' && (
          <div className={`${prefix}-flow`}>
            {login.status === 'pending' && (
              <>
                <p className="dsha-muted">{t.loginPending}</p>
                {login.authorizeUrl !== undefined && login.authorizeUrl !== '' && (
                  <>
                    <span className="dsha-label">{t.authorizeUrl}</span>
                    <code className={`${prefix}-flow-url`}>{login.authorizeUrl}</code>
                    <div className="dsha-actions">
                      <a className="dsha-btn" href={login.authorizeUrl} target="_blank" rel="noreferrer noopener">{t.openAuthorizeUrl}</a>
                    </div>
                  </>
                )}
                {login.progress !== undefined && login.progress !== '' && (
                  <div className="dsha-row"><span className="dsha-label">{t.progress}</span><span className="dsha-value">{login.progress}</span></div>
                )}
                {login.pollIntervalSec !== undefined && <p className="dsha-muted">{t.pollEvery.replace('{seconds}', String(login.pollIntervalSec))}</p>}
                {login.expiresAt !== undefined && <p className="dsha-muted">{t.loginExpiresAt.replace('{time}', formatDate(login.expiresAt))}</p>}
              </>
            )}
            {login.status === 'complete' && !authenticated && <p className="dsha-muted">{t.loginCompleteNoAccount}</p>}
            {login.status === 'complete' && authenticated && (
              <>
                <p className="dsha-notice">{t.loginComplete}{loginIdentity !== undefined ? ` ${loginIdentity}` : ''}</p>
                {login.completedAt !== undefined && <p className="dsha-muted">{t.loginCompletedAt.replace('{time}', formatDate(login.completedAt))}</p>}
              </>
            )}
            {login.status === 'error' && (
              <div className="dsha-error">
                <div>{login.error !== undefined && login.error !== '' ? `${t.loginError} ${login.error}` : t.loginError}</div>
                <div>{login.retryable === true ? t.loginRetryable : t.loginNotRetryable}</div>
              </div>
            )}
            {login.status === 'pending' && (
              <div className="dsha-actions">
                <button className="dsha-btn" disabled={busy !== null} onClick={() => void actions.cancelLogin()}>
                  {busy === 'login:cancel' ? t.cancelLoginBusy : t.cancelLogin}
                </button>
              </div>
            )}
          </div>
        )}

        {adoptResult !== null && (
          <div className="dsha-row">
            <span className="dsha-value">{formatAdoptResult(adoptResult)}</span>
            <button className="dsha-btn" disabled={busy !== null} onClick={actions.clearAdoptResult}>{t.dismiss}</button>
          </div>
        )}

        <div className={`${prefix}-paste`}>
          {login !== null && login.status === 'idle' && (
            <span className={`dsha-muted ${prefix}-paste-note`}>
              {authenticated ? t.loginHaveAccounts.replace('{count}', String(accounts.length)) : t.loginIdle}
            </span>
          )}
          <button type="button" className="dsha-btn" aria-expanded={pasteOpen} aria-controls={`${prefix}-paste-body`} onClick={actions.togglePaste}>
            {t.manualPasteSection}
          </button>
          {pasteOpen && (
            <div className={`${prefix}-paste-body`} id={`${prefix}-paste-body`}>
              <p className="dsha-muted">{t.manualPasteHint}</p>
              <div className={`${prefix}-paste-row`}>
                <input type={pasteInputType} className="dsha-select" aria-label={t.manualPasteSection} placeholder={t.manualPastePlaceholder} value={pasteValue} disabled={busy !== null} onChange={(e) => actions.setPasteValue(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') void actions.submitPaste() }} />
                <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || pasteValue.trim() === ''} onClick={() => void actions.submitPaste()}>
                  {busy === 'login-manual' ? t.manualPasteSubmitting : t.manualPasteSubmit}
                </button>
              </div>
            </div>
          )}
        </div>
      </AccountPoolSection>

      <section className="dsha-group">
        <div className="dsha-grouphead"><h3>{t.connection}</h3></div>
        <p className="dsha-notice">{status?.serving === false && status.conflict ? t.routeConflict.replace('{detail}', status.conflict) : t.routeOwned}</p>
        {connection !== null && (
          <p className={connection.connected ? 'dsha-muted' : 'dsha-notice'}>
            {connection.connected
              ? [t.testSuccess, t.testLatency.replace('{ms}', String(connection.latencyMs)), connection.account?.alias ?? connection.account?.accountName ?? null, connection.model ?? null].filter((p): p is string => p !== null && p !== '').join(' · ')
              : t.testFailedDetail.replace('{detail}', connection.error ?? '—')}
          </p>
        )}
        <div className="dsha-actions">
          <button className="dsha-btn" disabled={busy !== null || !authenticated} onClick={() => void actions.testConnection()}>
            {busy === 'connection' ? t.testingConnection : t.testConnection}
          </button>
        </div>
      </section>

      {cacheSlot !== undefined && (
        <section className="dsha-group">
          <div className="dsha-grouphead"><h3>{t.cacheSection}</h3></div>
          <p className="dsha-muted">{t.cacheStatScope}</p>
          {cache === null ? <div className="dsha-empty">{t.cacheEmpty}</div> : (
            <div className="dsha-quota-card">
              <div className="dsha-meter-wrap">
                <div className="dsha-meter-label">
                  <span>{t.cacheHitRatio}</span>
                  <strong>{hitRatio === null ? t.cacheHitRatioUnavailable : percentText(hitRatio)}</strong>
                </div>
                {hitRatio !== null && (
                  <div className={`dsha-meter ${hitRatio >= 0.9 ? 'dsha-meter-green' : 'dsha-meter-cyan'}`}>
                    <span style={{ width: `${Math.round(hitRatio * 100)}%` }} />
                  </div>
                )}
                <div className="dsha-meter-meta">
                  <span>{t.cacheReadTokens}: {tokenText(cache.cacheReadTokens)}</span>
                  <span>{t.cacheMissedTokens}: {tokenText(cache.missedInputTokens)}</span>
                  {cacheSlot.showWriteInMeta && cache.cacheWriteTokens > 0 && t.cacheWriteTokens !== undefined && (
                    <span>{t.cacheWriteTokens}: {tokenText(cache.cacheWriteTokens)}</span>
                  )}
                  {cache.requests !== null && <span>{t.cacheRequests}: {tokenText(cache.requests)}</span>}
                </div>
              </div>
              {cacheSlot.inCardExtra}
            </div>
          )}
          {cacheSlot.afterCardExtra}
          <OAuthMoreNotes prefix={prefix} summary={t.moreNotes} paragraphs={cacheSlot.notes} />
        </section>
      )}

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.modelsSection}</h3>
          <button className="dsha-btn" disabled={busy !== null} onClick={() => void actions.refreshCatalog()}>
            {busy === 'catalog' ? t.refreshingCatalog : t.refreshCatalog}
          </button>
        </div>
        <p className="dsha-muted dsha-models-hint">{t.modelsHint}</p>
        {modelsSlot.beforeList}
        {models.length === 0 ? <div className="dsha-empty">{t.modelsUnavailable}</div> : (
          <>
            <ModelChecklist
              items={models.map(modelsSlot.mapItem)}
              busy={busy !== null}
              onToggle={actions.toggleModel}
              onToggleAll={actions.setAllModels}
              {...(actions.setModelGroup === undefined ? {} : { onToggleGroup: actions.setModelGroup })}
              groupByVendor
              labels={{ selectAll: t.selectAll, clearAll: t.unselectAll, countTemplate: t.modelChecklistCount, list: t.modelsSection }}
            />
            {t.enabledModelIdsSemantics !== undefined && t.enabledModelIdsSemantics !== '' && (
              <p className="dsha-muted">{t.enabledModelIdsSemantics}</p>
            )}
          </>
        )}
        <OAuthMoreNotes prefix={prefix} summary={t.moreNotes} paragraphs={[t.modelsHintExtra]} />
      </section>

      {onChangeEffort !== undefined && (
        <section className="dsha-group">
          <div className="dsha-grouphead"><h3>{t.defaultEffort}</h3></div>
          <div className="dsha-pref-row">
            <div><strong>{t.defaultEffort}</strong><p className="dsha-muted">{t.defaultEffortHint}</p></div>
            <select className="dsha-select" aria-label={t.defaultEffort} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={(e) => onChangeEffort(e.currentTarget.value)}>
              <option value="">{t.defaultEffortModel}</option>
              {Object.entries(OAUTH_EFFORT_LABEL_KEYS).map(([effort, key]) => <option key={effort} value={effort}>{t[key]}</option>)}
            </select>
          </div>
          <OAuthMoreNotes prefix={prefix} summary={t.moreNotes} paragraphs={[t.defaultEffortHintExtra]} />
        </section>
      )}

      <section className="dsha-group">
        <div className="dsha-grouphead"><h3>{t.contextWindowSection}</h3></div>
        <p className="dsha-muted">{t.contextWindowHint}</p>
        <ContextWindowEditor
          rows={contextModels.map((model) => ({
            id: model.id, name: model.name, draft: contextDrafts[model.id] ?? '',
            meta: model.defaultContextWindow < model.contextWindow ? formatCapacity(model.contextWindow) : undefined,
            inputLabel: `${model.name} ${t.contextWindowSection}`,
            hasOverride: status?.contextWindowOverrides[model.id] !== undefined,
            saving: savingModel === model.id,
          }))}
          labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.contextWindowReset, resetAll: t.contextWindowResetAll, empty: t.contextWindowNoneEnabled }}
          busy={busy !== null}
          overrideCount={overrideCount}
          metaClassName={`${prefix}-model-meta`}
          onDraftChange={actions.updateContextDraft}
          onCommit={(id) => void actions.saveContextWindow(id)}
          onReset={(id) => void actions.resetContextWindow(id)}
          onResetAll={() => void actions.resetAllContextWindows()}
        />
        <OAuthMoreNotes prefix={prefix} summary={t.moreNotes} paragraphs={[t.contextWindowHintExtra]} />
      </section>

      {afterContextWindow}

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.quotaSection}</h3>
          <button className="dsha-btn" disabled={busy !== null || !authenticated} onClick={() => void actions.refreshQuota()}>
            {busy === 'quota' ? t.quotaRefreshing : t.quotaRefresh}
          </button>
        </div>
        {quotaSlot.beforeScope}
        <p className="dsha-muted">{poolLabels.quotaFactsScope}</p>
        {status?.quotaRefreshing === true && <p className="dsha-notice">{t.quotaRefreshingNote}</p>}
        {status?.quotaError !== undefined && status.quotaError !== null && status.quotaError !== '' && (
          <p className="dsha-notice">{`${t.quotaErrorLabel}: ${status.quotaError}`}</p>
        )}
        {quotaSlot.beforeBody}
        {!authenticated ? <div className="dsha-empty">{t.quotaSignedOut}</div>
          : quota === null ? <div className="dsha-empty">{busy === 'quota' ? t.quotaRefreshing : t.quotaEmpty}</div>
          : quotaSlot.renderCard(quota)}
        <OAuthMoreNotes prefix={prefix} summary={t.moreNotes} paragraphs={quotaSlot.notes} />
      </section>

      {afterQuota}
      <LineProxySection line={provider} />
    </div>
  )
}
