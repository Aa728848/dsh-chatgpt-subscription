/** Qoder（订阅）设置卡片；纯渲染，能力字段全部来自 host 目录 DTO。 */
import React from 'react'
import {
  QODER_REGIONS,
  isQoderReasoningEffort,
  isQoderRegion,
  type QoderModelOption,
  type QoderQuotaBucketDto,
} from '../../../shared/qoder-contracts.ts'
import { ContextWindowEditor } from '../../common/ContextWindowEditor.tsx'
import { formatDate, formatTokenCount } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { OAuthPoolLineSection, percentText, tokenText } from '../../common/OAuthPoolLineSection.tsx'
import { adoptReasonText, NS_QODER, quotaBucketText, regionText, zh, type QoderLocaleKey } from './locales.ts'
import { QoderCheckin } from './QoderCheckin.tsx'
import { QoderSwitchRow } from './QoderSwitchRow.tsx'
import { useQoderSection, type QoderSectionProps } from './useQoderSection.ts'

function bucketAmountText(bucket: QoderQuotaBucketDto, t: Record<QoderLocaleKey, string>): string {
  const unit = bucket.unit !== null && bucket.unit !== '' ? ' ' + bucket.unit : ''
  const remaining = bucket.remaining !== null ? tokenText(bucket.remaining) : '—'
  const total = bucket.total !== null ? tokenText(bucket.total) : '—'
  return t.quotaRemaining + ' ' + remaining + ' / ' + t.quotaTotal + ' ' + total + unit
}

/** Compact model capability summary sourced strictly from catalog DTO fields. */
export function qoderModelRowHint(model: QoderModelOption, t: typeof zh = zh): string {
  const capacity = formatTokenCount(model.contextWindow)
  const input = 'text+image'
  const efforts = model.reasoningEfforts.length === 0
    ? t.modelRowNoEfforts
    : t.modelRowEfforts.replace('{list}', model.reasoningEfforts.join('/'))
  const outputKey = model.maxTokensSource === 'default' ? t.modelRowOutputDefault : t.modelRowOutput
  const output = outputKey.replace('{cap}', formatTokenCount(model.defaultMaxTokens))
  return `${capacity} · ${input} · ${efforts} · ${output}`
}

/** Renders catalog `price_factor` (0 = free); omits the badge when undisclosed rather than fabricating 1×. */
export function qoderModelMultiplier(model: QoderModelOption, t: typeof zh = zh): string | undefined {
  const factor = model.priceFactor
  if (factor === undefined) return undefined
  if (factor === 0) return t.modelRowFree
  return String(Math.round(factor * 10_000) / 10_000) + '×'
}

const QODER_OFFPEAK_START_MS = 22 * 60 * 60 * 1000
const QODER_OFFPEAK_END_MS = 8 * 60 * 60 * 1000
const QODER_UTC8_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  return [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
}

export interface QoderPromotionState {
  live: boolean
  countdown: string
}

/** Global off-peak window: 22:00–08:00 (UTC+8). */
export function qoderPromotionState(now: number): QoderPromotionState {
  const msOfDay = (((now + QODER_UTC8_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS
  const live = msOfDay >= QODER_OFFPEAK_START_MS || msOfDay < QODER_OFFPEAK_END_MS
  return { live, countdown: live ? '00:00:00' : formatCountdown(QODER_OFFPEAK_START_MS - msOfDay) }
}

/** Off-peak promotion banner ticking once per second when `now` is not pinned by a test. */
export function QoderPromotionBanner({ t, now }: { t: typeof zh; now?: number }): React.JSX.Element {
  const [clock, setClock] = React.useState(() => now ?? Date.now())
  React.useEffect(() => {
    if (now !== undefined) return undefined
    const timer = setInterval(() => setClock(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [now])
  const state = qoderPromotionState(now ?? clock)
  const text = state.live ? t.promotionLive : t.promotionUpcoming.replace('{countdown}', state.countdown)
  return (
    <div className="dshq-promotion" data-live={state.live} title={t.promotionWindow}>
      <span>{text}</span>
      <span className="dshq-promotion-window">{t.promotionWindowShort}</span>
    </div>
  )
}

export function QoderSection({ onModelChange }: QoderSectionProps = {}): React.JSX.Element {
  const view = useQoderSection({ onModelChange })
  const { status, busy, region, maxTokensDrafts, savingMaxTokensModel } = view.state
  const { models, contextModels, cache, maxTokensOverrideCount } = view.derived
  const { actions } = view
  const t = useLineDict(NS_QODER, zh)
  // Only show the off-peak banner when the live catalog supplied pricing.
  const hasPricing = models.some((model) => model.priceFactor !== undefined)

  return (
    <OAuthPoolLineSection
      provider="qoder"
      prefix="dshq"
      labels={t}
      view={view}
      selector={{
        label: t.region,
        hint: t.regionHint,
        value: region,
        activeLabel: regionText(region, t),
        options: QODER_REGIONS.map((value) => ({ value, label: regionText(value, t) })),
        onChange: (value) => { if (isQoderRegion(value)) actions.setRegion(value) },
        notes: [t.regionHintExtra],
      }}
      // Device-code login is only offered on the global region.
      showPrimaryLogin={region === 'global'}
      renderAccountDetails={(account) => (
        <>
          <span>{t.region}: {regionText(account.region, t)}</span>
          {account.accountName ? <span>{account.accountName}</span> : null}
        </>
      )}
      formatAdoptResult={(result) => (
        result.adopted
          ? t.adoptAdopted.replace('{region}', regionText(result.region ?? region, t))
          : (result.reason === undefined ? t.adoptNoAttempt : adoptReasonText(result.reason, t) + ' ' + t.adoptFallback)
      )}
      cacheSlot={{
        showWriteInMeta: true,
        notes: [t.cacheDesc],
        afterCardExtra: cache !== null && (cache.recent ?? []).length > 0 ? (
          <div className="dshq-cache-recent">
            <div className="dshq-cache-recent-title">{t.cacheRecentTitle}</div>
            {(cache.recent ?? []).slice(-6).reverse().map((row) => {
              const ratio = row.inputTokens > 0 ? row.cacheReadTokens / row.inputTokens : null
              return (
                <div className="dshq-cache-recent-row" key={row.at + '-' + row.account}>
                  <span className="dshq-cache-recent-model">{row.model}</span>
                  <span className="dshq-cache-recent-meta">{t.cacheRecentAccount} {row.account} · {t.cacheRecentPrefix} {row.system}/{row.tools}</span>
                  <span className="dshq-cache-recent-value">{ratio === null ? t.cacheHitRatioUnavailable : percentText(ratio)} · {tokenText(row.cacheReadTokens)}</span>
                </div>
              )
            })}
          </div>
        ) : undefined,
      }}
      modelsSlot={{
        beforeList: (
          <>
            <QoderSwitchRow
              title={t.sotaModelsRequireCredits}
              hint={t.sotaModelsRequireCreditsHint}
              checked={status?.sotaModelsRequireCredits === true}
              disabled={busy !== null}
              onChange={(checked) => { void actions.setSotaModelsRequireCredits(checked) }}
            />
            {hasPricing ? <QoderPromotionBanner t={t} /> : null}
          </>
        ),
        mapItem: (model) => {
          const multiplier = qoderModelMultiplier(model, t)
          return {
            id: model.id,
            name: model.name,
            hint: qoderModelRowHint(model, t),
            ...(multiplier === undefined ? {} : { meta: multiplier }),
            enabled: model.enabled,
          }
        },
      }}
      onChangeEffort={(value) => { void actions.setDefaultReasoningEffort(isQoderReasoningEffort(value) ? value : null) }}
      afterContextWindow={
        <section className="dsha-group">
          <div className="dsha-grouphead"><h3>{t.maxTokensSection}</h3></div>
          <p className="dsha-muted">{t.maxTokensHint}</p>
          <ContextWindowEditor
            rows={contextModels.map((model) => ({
              id: model.id,
              name: model.name,
              draft: maxTokensDrafts[model.id] ?? '',
              inputLabel: `${model.name} ${t.maxTokensSection}`,
              resetLabel: `${model.name} ${t.maxTokensSection} ${t.contextWindowReset}`,
              hasOverride: status?.maxTokensOverrides?.[model.id] !== undefined,
              saving: savingMaxTokensModel === model.id,
            }))}
            labels={{
              tokens: t.tokens,
              save: t.save,
              saving: t.saving,
              reset: t.contextWindowReset,
              resetAll: t.contextWindowResetAll,
              empty: t.contextWindowNoneEnabled,
            }}
            busy={busy !== null}
            overrideCount={maxTokensOverrideCount}
            onDraftChange={actions.updateMaxTokensDraft}
            onCommit={(id) => void actions.saveMaxTokens(id)}
            onReset={(id) => void actions.resetMaxTokens(id)}
            onResetAll={() => void actions.resetAllMaxTokens()}
          />
        </section>
      }
      quotaSlot={{
        notes: [t.quotaDesc],
        renderCard: (quota) => (
          <div className="dsha-quota-card">
            {quota.quotaExceeded && (
              <div className="dshq-quota-exhausted">
                <div className="dshq-quota-exhausted-title">{t.quotaExceeded}</div>
                <div className="dshq-quota-exhausted-hint">{t.quotaExceededHint}</div>
                {quota.upgradeUrl !== null && <a href={quota.upgradeUrl} target="_blank" rel="noreferrer noopener">{t.quotaUpgradeLink}</a>}
              </div>
            )}
            <div className="dshq-fact-grid">
              <div className="dshq-fact"><span>{t.quotaExpiresAt}</span><span>{quota.expiresAt !== null ? formatDate(quota.expiresAt) : '—'}</span></div>
              <div className="dshq-fact"><span>{t.quotaReadAt}</span><span>{formatDate(quota.fetchedAt)}</span></div>
              <div className="dshq-fact"><span>{t.quotaRegion}</span><span>{regionText(quota.region, t)}</span></div>
            </div>
            {quota.buckets.length === 0 ? (
              <div className="dsha-empty">{t.quotaEmpty}</div>
            ) : (
              <div className="dshq-quota-list">
                {quota.buckets.map((bucket, index) => (
                  <div className="dshq-quota-row" key={bucket.kind + ':' + index}>
                    <span className="dshq-quota-name">{quotaBucketText(bucket.kind, t)}</span>
                    <span className="dshq-quota-value">{bucketAmountText(bucket, t)}</span>
                    {bucket.used !== null && bucket.total !== null && bucket.total > 0 && (
                      <span className="dshq-quota-meta">{t.quotaUsed} {percentText(bucket.used / bucket.total)}</span>
                    )}
                    {bucket.expiresAt !== undefined && (
                      <span className="dshq-quota-meta">
                        {bucket.expiresAt !== null ? t.quotaBucketExpiresAt.replace('{time}', formatDate(bucket.expiresAt)) : t.quotaBucketNoExpiry}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ),
      }}
      afterQuota={
        <QoderCheckin
          enabled={status?.checkinEnabled === true}
          onToggle={(next) => { void actions.setCheckinEnabled(next) }}
          autoClaim={status?.checkinAutoClaim === true}
          onAutoClaimToggle={(next) => { void actions.setCheckinAutoClaim(next) }}
          t={t}
        />
      }
    />
  )
}
