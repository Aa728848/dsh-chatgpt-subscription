import React, { useCallback, useEffect, useRef } from 'react'
import {
  OPENDESIGN_CONSOLE_URL,
  type OpenDesignAccountSummaryDto,
  type OpenDesignBillingDto,
  type OpenDesignCodingPlanDto,
  type OpenDesignModelDto,
  type OpenDesignUsageAccountDto,
  type OpenDesignWebStatus,
} from '../../../shared/opendesign-contracts.ts'
import { formatAccountDate } from '../../common/AccountPoolSection.tsx'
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
  type KeyPoolSectionProps,
} from '../../common/KeyPoolLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { OpenDesignApi } from './api.ts'
import { NS_OPENDESIGN, zh } from './locales.ts'

const API = new OpenDesignApi()
const NUMERIC_SETTING_KEYS = [
  'defaultContextWindow', 'defaultMaxTokens', 'maxConcurrentRequests', 'streamIdleTimeoutMs',
] as const

const settingsFormOf = (status: OpenDesignWebStatus) => baseSettingsFormOf(status.settings)

function planName(plan: string | undefined): string {
  return plan === undefined || plan === '' ? '' : plan.slice(0, 1).toUpperCase() + plan.slice(1)
}

function formatCredits(value: string | null): string {
  if (value === null) return '—'
  const amount = Number(value)
  if (!Number.isSafeInteger(amount)) return value
  try { return amount.toLocaleString() } catch { return value }
}

function formatDecimal(value: number): string {
  try { return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value) }
  catch { return String(value) }
}

const clampPercent = (value: number): number => Math.min(100, Math.max(0, value))
const unserved = (model: OpenDesignModelDto): boolean => model.served === false

function planWindowName(seconds: number, labels: typeof zh): string {
  if (seconds >= 86_400 && seconds % 86_400 === 0) return labels.usageWindowDays.replace('{count}', String(seconds / 86_400))
  if (seconds >= 3_600) return labels.usageWindowHours.replace('{count}', formatDecimal(seconds / 3_600))
  return labels.usageWindowMinutes.replace('{count}', formatDecimal(seconds / 60))
}

interface PlanWindowRow { key: string; name: string; used: number | null; remaining: number | null; resetsAt: number | null }

/** Derives measurable Design Plan windows; failed reads yield empty so no empty bar is invented. */
function planWindowRows(plan: OpenDesignCodingPlanDto | undefined, labels: typeof zh): PlanWindowRow[] {
  if (plan === undefined || plan.error !== '') return []
  return plan.windows.map((window, index) => {
    const limit = Number(window.limitCredits)
    const left = Number(window.remainingCredits)
    const measurable = Number.isFinite(limit) && Number.isFinite(left) && limit > 0
    const used = measurable ? clampPercent(Math.round(((limit - left) / limit) * 1000) / 10) : null
    const resetAt = window.resetsAt === null ? Number.NaN : Date.parse(window.resetsAt)
    return {
      key: `${window.policyId}-${index}`,
      name: planWindowName(window.durationSeconds, labels),
      used,
      remaining: used === null ? null : clampPercent(Math.round((100 - used) * 10) / 10),
      resetsAt: Number.isFinite(resetAt) ? resetAt : null,
    }
  })
}

function formatIso(value: string | null): string {
  if (value === null) return '—'
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? formatAccountDate(parsed) : '—'
}

function planState(billing: OpenDesignBillingDto, labels: typeof zh): string {
  const status = billing.status !== '' ? billing.status : billing.entitlementStatus
  return status === '' || status === 'active' ? labels.usagePlanActive : labels.usagePlanInactive.replace('{status}', status)
}

/** One account's plan and credit facts; a failed wallet read still renders billing figures. */
function UsageCard({ entry, labels }: { entry: OpenDesignUsageAccountDto; labels: typeof zh }): React.ReactElement {
  const billing = entry.billing
  const planWindows = planWindowRows(entry.codingPlan, labels)
  const planHasBar = planWindows.some((window) => window.used !== null)
  // 401/403 means the windows endpoint is console-only for every credential this plugin can hold.
  const planHint = planHasBar
    ? null
    : /401|403/.test(entry.codingPlan?.error ?? '') ? labels.usageWindowsConsoleOnly : labels.usageWindowsUnavailable
  const creditLine = (template: string, c: string | null, u: string | null): string =>
    template.replace('{credits}', formatCredits(c)).replace('{usd}', u ?? '—')

  return (
    <div className="dshod-quota">
      <div className="dshod-quota-head">
        <span className="dshod-quota-account">{entry.alias}</span>
        {billing !== undefined && (
          <>
            <span className="dshod-quota-plan">{labels.usagePlan.replace('{plan}', planName(billing.plan))}</span>
            <span className="dshod-quota-status">{planState(billing, labels)}</span>
          </>
        )}
        {billing === undefined && entry.ok && <span className="dshod-quota-status">{labels.usagePlanUnknown}</span>}
      </div>
      {billing !== undefined && (
        <>
          {(billing.periodStart !== null || billing.periodEnd !== null) && (
            <span className="dshod-quota-meta">
              {labels.usagePeriod.replace('{start}', formatIso(billing.periodStart)).replace('{end}', formatIso(billing.periodEnd))}
            </span>
          )}
          <div className="dshod-quota-grid">
            <span>{creditLine(labels.usageSubscriptionCredits, billing.subscriptionCredits, billing.subscriptionCreditsUsd)}</span>
            <span>{creditLine(labels.usageRechargeCredits, billing.rechargeCredits, billing.rechargeCreditsUsd)}</span>
            <span>{creditLine(labels.usageTotalCredits, billing.totalAvailableCredits, billing.totalAvailableCreditsUsd)}</span>
            {billing.todayConsumedUsd !== null && <span>{labels.usageTodayConsumed.replace('{amount}', billing.todayConsumedUsd)}</span>}
            {billing.totalConsumedUsd !== null && <span>{labels.usageTotalConsumed.replace('{amount}', billing.totalConsumedUsd)}</span>}
            {billing.usageCount !== null && <span>{labels.usageUsageCount.replace('{count}', String(billing.usageCount))}</span>}
          </div>
          {planHasBar && (
            <div className="dshod-plan">
              <span className="dshod-plan-title">{labels.usageWindowsTitle}</span>
              {planWindows.map((window) => (
                <div className="dshod-plan-window" key={window.key}>
                  <div className="dshod-plan-window-head">
                    <span className="dshod-plan-window-name">{window.name}</span>
                    {window.used !== null && window.remaining !== null && (
                      <span className="dshod-plan-window-figures">
                        {labels.usageWindowUsed.replace('{used}', formatDecimal(window.used))}{' · '}{labels.usageWindowRemaining.replace('{remaining}', formatDecimal(window.remaining))}
                      </span>
                    )}
                  </div>
                  {window.used !== null && (
                    <span className="dshod-meter-track" role="progressbar" aria-label={`${window.name} · ${labels.usageWindowUsed.replace('{used}', formatDecimal(window.used))}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={window.used}>
                      <i className="dshod-meter-fill" style={{ width: `${clampPercent(window.used)}%` }} />
                    </span>
                  )}
                  {window.resetsAt !== null && <span className="dshod-plan-resets">{labels.usageWindowResetsAt.replace('{time}', formatAccountDate(window.resetsAt))}</span>}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <span className="dshod-quota-meta">
        {entry.balanceUsd !== null && <>{labels.usageBalance.replace('{amount}', entry.balanceUsd)}{' · '}</>}
        {labels.usageReadAt.replace('{time}', formatAccountDate(entry.fetchedAt))}
        {planHint !== null && <>{' · '}{planHint}</>}
      </span>
      {!entry.ok && <p className="dshod-warning">{labels.usageUnavailable.replace('{detail}', entry.error)}</p>}
    </div>
  )
}

/** OpenDesign settings tab: device-auth/key pool, plan/credit billing cards and catalog sync. */
export function OpenDesignSection(props: KeyPoolSectionProps): React.ReactElement {
  const section = useKeyPoolSection({
    api: API,
    props,
    defaultAlias: 'OpenDesign',
    messages: zh,
    settingsFormOf,
    numericSettingKeys: NUMERIC_SETTING_KEYS,
    formatKeyTestNotice: (result) => (
      result.authorized
        ? zh.keyTestOk.replace('{ms}', String(Math.round(result.ms))).replace('{count}', String(result.modelCount))
        : zh.keyTestFailed.replace('{detail}', result.error)
    ),
    onCatalogRefreshed: (next) => zh.catalogSyncedNote.replace('{count}', String(next.catalogCount)),
  })
  const { status, setStatus, settingsForm, setSettingsForm, setError, applyStatus, startLogin } = section

  // Silently fetch billing once on mount when an OAuth account is present and no cached reading exists.
  const autoUsageRead = useRef(false)
  useEffect(() => {
    if (status === null || autoUsageRead.current) return
    if (!status.pool.accounts.some((account) => account.authKind === 'oauth')) return
    autoUsageRead.current = true
    if (status.usage !== null) return
    void API.readUsage().then((outcome) => setStatus(outcome.status)).catch(() => undefined)
  }, [status, setStatus])

  const reloginAccount = useCallback((accountId: string) => {
    void (async () => {
      try { applyStatus(await API.accountAction('relogin', { accountId })) }
      catch (cause) { setError(errorDetail(cause)); return }
      startLogin()
    })()
  }, [applyStatus, setError, startLogin])

  const t = useLineDict(NS_OPENDESIGN, zh)
  const accounts: OpenDesignAccountSummaryDto[] = status?.pool?.accounts ?? []
  const models = status?.models ?? []
  const anyPricing = models.some((model) => model.pricing !== undefined)

  return (
    <div className="dsha-page">
      <KeyPoolHeaderCard prefix="dshod" labels={t} section={section} />

      <KeyPoolAccountCard
        prefix="dshod"
        idPrefix="opendesign"
        inputClassName="dshod-input"
        defaultAlias="OpenDesign"
        accounts={accounts}
        labels={t}
        section={section}
        onRelogin={reloginAccount}
        keyHintExtra={<>{' '}<a className="dshod-link" href={OPENDESIGN_CONSOLE_URL} target="_blank" rel="noreferrer">{t.keyConsoleLink}</a></>}
        renderDetails={(account) => {
          const reading = status?.usage?.accounts.find((entry) => entry.accountId === account.id)
          const plan = planName(reading?.billing?.plan ?? account.plan)
          const state = reading?.billing === undefined ? '' : ` · ${planState(reading.billing, t)}`
          return (
            <>
              <span>{account.authKind === 'oauth' ? t.oauthAccount : t.apiKeyAccount}{plan !== '' ? ` · ${plan}${state}` : ''}</span>
              {reading !== undefined && reading.ok && reading.balanceUsd !== null && (
                <span>{t.usageBalance.replace('{amount}', reading.balanceUsd)}{' · '}{t.usageReadAt.replace('{time}', formatAccountDate(reading.fetchedAt))}</span>
              )}
              {reading !== undefined && !reading.ok && <span>{t.usageUnavailable.replace('{detail}', reading.error)}</span>}
            </>
          )
        }}
      />

      <KeyPoolUsageCard labels={t} section={section}>
        {(status?.usage === null || status?.usage === undefined) && <div className="dsha-empty">{t.usageEmpty}</div>}
        {(status?.usage?.accounts ?? []).map((entry) => <UsageCard key={entry.accountId} entry={entry} labels={t} />)}
      </KeyPoolUsageCard>

      <KeyPoolModelsCard
        labels={t}
        section={section}
        items={models.map((model) => {
          const hint = defaultModelHint(model)
          return { id: model.id, name: model.name, hint: unserved(model) ? `${hint} · ${t.unservedBadge}` : hint, enabled: model.enabled }
        })}
        emptyText={t.noModels}
        groupByVendor
        beforeList={models.some(unserved) ? <p className="dsha-muted" style={{ fontSize: 12 }}>{t.unservedHint}</p> : undefined}
        beforeChecklist={status !== null && !status.catalogSynced ? <p className="dsha-muted" style={{ fontSize: 12 }}>{t.catalogNeverSynced}</p> : undefined}
        afterChecklist={anyPricing ? <p className="dsha-muted" style={{ fontSize: 12 }}>{t.pricingNote}</p> : undefined}
      />

      <KeyPoolContextCard labels={t} section={section} />

      {settingsForm !== null && (
        <KeyPoolAdvancedCard
          prefix="dshod"
          inputClassName="dshod-input"
          labels={t}
          section={section}
          fields={baseSettingFields('opendesign', t, settingsForm, setSettingsForm)}
          footer={<LineProxySection line="opendesign" />}
        />
      )}
    </div>
  )
}
