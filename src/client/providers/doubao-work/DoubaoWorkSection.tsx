/** Doubao Work settings: shared account/model/context widgets with a Cookie-only control surface. */
import React from 'react'
import type {
  DoubaoWorkAccountSummaryDto,
  DoubaoWorkModelOptionDto,
  DoubaoWorkReasoningEffort,
} from '../../../shared/doubao-work-contracts.ts'
import { isDoubaoWorkReasoningEffort } from '../../../shared/doubao-work-contracts.ts'
import { AccountPoolSection } from '../../common/AccountPoolSection.tsx'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { formatCapacity, formatTokenCount } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { DoubaoWorkCookieImport } from './DoubaoWorkCookieImport.tsx'
import { DoubaoWorkLocalBrowserImport } from './DoubaoWorkLocalBrowserImport.tsx'
import { DoubaoWorkQuotaCheckin } from './DoubaoWorkQuotaCheckin.tsx'
import { NS_DOUBAO_WORK, zh } from './locales.ts'
import { useDoubaoWorkSection, type DoubaoWorkSectionProps } from './useDoubaoWorkSection.ts'

const EFFORT_LABEL_KEYS: Record<DoubaoWorkReasoningEffort, keyof typeof zh> = {
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  xhigh: 'effortXhigh',
  max: 'effortMax',
}

export type DoubaoWorkContextSource = 'official-menu' | 'saved-menu' | 'third-party-snapshot' | 'local-budget'

const CONTEXT_SOURCE_KEYS: Record<DoubaoWorkContextSource, keyof typeof zh> = {
  'official-menu': 'contextSourceLive',
  'saved-menu': 'contextSourceSnapshot',
  'third-party-snapshot': 'contextSourceThirdParty',
  'local-budget': 'contextSourceLocalBudget',
}

/** Map the row-level provenance; the whole-catalog source never promotes a row. */
export function doubaoWorkContextSource(model: DoubaoWorkModelOptionDto): DoubaoWorkContextSource {
  switch (model.contextWindowSource) {
    case 'official-live-menu': return 'official-menu'
    case 'saved-account-menu': return 'saved-menu'
    case 'local-budget': return 'local-budget'
    default: return 'third-party-snapshot'
  }
}

/** Localised model facts that do not imply an unverified image capability. */
export function doubaoWorkModelHint(
  model: DoubaoWorkModelOptionDto,
  labels: typeof zh,
): string {
  const context = model.identity === 'exact'
    ? model.maxContextWindow > model.defaultContextWindow
      ? labels.contextRange
        .replace('{min}', formatCapacity(model.defaultContextWindow))
        .replace('{max}', formatCapacity(model.maxContextWindow))
      : labels.contextSingle.replace('{value}', formatCapacity(model.defaultContextWindow))
    : labels.localContext.replace('{value}', formatCapacity(model.defaultContextWindow))
  const reasoning = model.automaticRouting
    ? labels.dynamicRouting
    : model.reasoningEfforts.length > 0
      ? labels.reasoningLevels.replace('{levels}', model.reasoningEfforts.join('/'))
      : labels.reasoningUnknown
  return [
    context,
    reasoning,
    labels[CONTEXT_SOURCE_KEYS[doubaoWorkContextSource(model)]],
  ].join(' · ')
}

/** Local output reservation, deliberately labelled local rather than an upstream cap. */
export function doubaoWorkModelMeta(model: DoubaoWorkModelOptionDto, labels: typeof zh): string {
  return labels.outputBudget.replace('{tokens}', formatTokenCount(model.maxOutputTokens))
}

export function DoubaoWorkSection(props: DoubaoWorkSectionProps): React.ReactElement {
  const { state, derived, actions } = useDoubaoWorkSection(props)
  const t = useLineDict(NS_DOUBAO_WORK, zh)
  const {
    status,
    loading,
    busy,
    error,
    unreachable,
    contextDrafts,
    savingModel,
    contextModels,
    overrideCount,
    importOpen,
    importTargetId,
    browserImportOpen,
    browserCandidates,
    browserScanning,
    browserImportingId,
    browserError,
    catalogRefreshError,
  } = state
  const { allModels, reasoningEfforts, poolLabels } = derived
  const {
    openImport,
    openReplaceCookies,
    closeImport,
    importCookies,
    openLocalBrowserImport,
    closeLocalBrowserImport,
    scanBrowserCandidates,
    importBrowserCookie,
    accountAction,
    deleteAccount,
    setStrategy,
    refreshQuota,
    runCheckin,
    updateCheckin,
    updateDefaultReasoningEffort,
    refreshCatalog,
    toggleModel,
    setAllModels,
    setModelGroup,
    saveContextWindow,
    resetContextWindow,
    resetAllContextWindows,
    updateContextDraft,
  } = actions

  if (loading) {
    return (
      <div className="dsha-page">
        <div className="dsha-empty">{t.loading}</div>
      </div>
    )
  }

  const authenticated = status?.authenticated === true
  const accountCount = status?.accounts.length ?? 0
  const statusLine = status === null
    ? null
    : [
      status.enabled ? t.enabled : t.disabled,
      authenticated ? t.authenticated : t.unauthenticated,
      status.serving ? t.serving : t.notServing,
    ].join(' · ')
  const conflict = status?.conflict !== null && status?.conflict !== undefined && status.conflict !== ''
    ? status.conflict
    : null
  const refreshingCatalog = busy === 'catalog' || status?.catalogRefreshing === true
  const importTarget = importTargetId === null
    ? null
    : status?.accounts.find((account) => account.id === importTargetId) ?? null

  return (
    <div className="dsha-page">
      <AccountPoolSection<DoubaoWorkAccountSummaryDto>
        accounts={status?.accounts ?? []}
        activeAccountId={status?.activeAccountId}
        rotationStrategy={status?.rotationStrategy ?? 'sequential'}
        labels={poolLabels}
        busy={busy}
        showQuota
        description={statusLine === null ? undefined : (
          <span data-testid="doubao-work-status">{statusLine}</span>
        )}
        renderLoginActions={() => (
          <>
            <button
              type="button"
              className="dsha-btn dsha-btn-primary"
              disabled={busy !== null || browserScanning}
              onClick={openImport}
            >
              {t.importCookies}
            </button>
            <button
              type="button"
              className="dsha-btn"
              disabled={busy !== null}
              onClick={openLocalBrowserImport}
            >
              {t.importFromBrowser}
            </button>
          </>
        )}
        onLogin={openImport}
        renderAccountActions={(account) => (
          <button
            type="button"
            className="dsha-btn"
            disabled={busy !== null}
            aria-label={`${t.replaceCookies}: ${account.alias || account.id}`}
            onClick={() => openReplaceCookies(account.id)}
          >
            {t.replaceCookies}
          </button>
        )}
        onSetPrimary={(accountId) => void accountAction('set-primary', accountId)}
        onDelete={(accountId) => void deleteAccount(accountId)}
        onClearCooldown={(accountId) => void accountAction('clear-cooldown', accountId)}
        onSetStrategy={(strategy) => void setStrategy(strategy)}
      >
        {unreachable ? (
          <>
            <div className="dsha-empty">{t.routeUnreachable}</div>
            <p className="dsha-notice">{t.routeUnreachableHint}</p>
          </>
        ) : null}
        {conflict !== null ? (
          <p className="dsha-notice" role="alert">{t.routeConflict.replace('{detail}', conflict)}</p>
        ) : null}
        {importOpen ? (
          <DoubaoWorkCookieImport
            key={importTargetId ?? 'new'}
            labels={t}
            hint={importTarget === null
              ? undefined
              : t.replaceCookieHint.replace('{account}', importTarget.alias || importTarget.id)}
            busy={busy}
            onImport={(raw) => importCookies(raw, importTargetId)}
            onCancel={closeImport}
          />
        ) : null}
        {browserImportOpen ? (
          <DoubaoWorkLocalBrowserImport
            labels={t}
            supported={browserCandidates?.supported ?? null}
            candidates={browserCandidates?.candidates ?? null}
            scanning={browserScanning}
            importingId={browserImportingId}
            busy={busy !== null}
            error={browserError}
            onScan={scanBrowserCandidates}
            onImport={importBrowserCookie}
            onCancel={closeLocalBrowserImport}
          />
        ) : null}
      </AccountPoolSection>

      <section className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.modelsSection}</h3>
          <button
            type="button"
            className="dsha-btn"
            disabled={busy !== null || !authenticated}
            onClick={() => void refreshCatalog()}
          >
            {refreshingCatalog ? t.refreshingCatalog : t.refreshCatalog}
          </button>
        </div>
        <p className="dsha-muted">{t.modelsIntro}</p>
        {allModels.length === 0 ? (
          <div className="dsha-empty">{t.noModels}</div>
        ) : (
          <ModelChecklist
            items={allModels.map((model) => ({
              id: model.id,
              name: model.name,
              hint: doubaoWorkModelHint(model, t),
              meta: doubaoWorkModelMeta(model, t),
              enabled: model.enabled,
            }))}
            busy={busy !== null}
            onToggle={(id, enabled) => void toggleModel(id, enabled)}
            onToggleAll={(enabled) => void setAllModels(enabled)}
            onToggleGroup={(ids, enabled) => void setModelGroup(ids, enabled)}
            groupByVendor
            labels={{ selectAll: t.selectAll, clearAll: t.unselectAll, list: t.modelsSection }}
          />
        )}
        {status?.catalogError !== undefined && status.catalogError !== '' ? (
          <p className="dsha-notice" role="alert">{status.catalogError}</p>
        ) : null}
        {catalogRefreshError !== null ? (
          <p className="dsha-notice" role="alert" data-testid="doubao-work-catalog-refresh-error">
            {catalogRefreshError}
          </p>
        ) : null}
        <div className="dsha-pref-row">
          <span className="dsha-label">{t.defaultReasoningEffort}</span>
          <select
            className="dsha-select"
            aria-label={t.defaultReasoningEffort}
            style={{ maxWidth: 220 }}
            disabled={busy !== null || reasoningEfforts.length === 0}
            value={status?.defaultReasoningEffort ?? ''}
            onChange={(event) => {
              const value = event.currentTarget.value
              const effort = value === '' || !isDoubaoWorkReasoningEffort(value) ? null : value
              void updateDefaultReasoningEffort(effort)
            }}
          >
            <option value="">{t.effortAuto}</option>
            {reasoningEfforts.map((effort) => (
              <option key={effort} value={effort}>{t[EFFORT_LABEL_KEYS[effort]]}</option>
            ))}
          </select>
        </div>
      </section>

      <section className="dsha-group">
        <div className="dsha-grouphead"><h3>{t.contextWindowSection}</h3></div>
        <ContextWindowEditor
          rows={contextModels.map((model) => ({
            id: model.id,
            name: model.name,
            draft: contextDrafts[model.id] ?? '',
            inputLabel: `${model.name} ${t.contextWindowSection}`,
            hasOverride: status?.contextWindowOverrides[model.id] !== undefined,
            saving: savingModel === model.id,
          }))}
          labels={{
            tokens: t.tokens,
            save: t.save,
            saving: t.saving,
            reset: t.contextWindowReset,
            resetAll: t.contextWindowResetAll,
            empty: t.contextWindowEmpty,
          }}
          busy={busy !== null}
          overrideCount={overrideCount}
          onDraftChange={updateContextDraft}
          onCommit={(id) => void saveContextWindow(id)}
          onReset={(id) => void resetContextWindow(id)}
          onResetAll={() => void resetAllContextWindows()}
        />
      </section>

      <DoubaoWorkQuotaCheckin
        labels={t}
        quota={status?.quota}
        quotaRefreshing={status?.quotaRefreshing === true}
        quotaError={status?.quotaError}
        checkin={status?.checkin}
        busy={busy}
        canRun={authenticated && accountCount > 0}
        onRefreshQuota={() => void refreshQuota()}
        onRunCheckin={() => void runCheckin()}
        onSetCheckin={(enabled) => void updateCheckin(enabled)}
      />

      {error !== null ? (
        <div className="dsha-error" role="alert">{t.requestFailed.replace('{detail}', error)}</div>
      ) : null}
    </div>
  )
}
