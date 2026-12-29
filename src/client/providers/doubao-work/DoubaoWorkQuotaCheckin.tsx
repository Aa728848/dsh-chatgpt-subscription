/** Top-level quota summary and check-in controls; account cards retain their own measured bars. */
import React from 'react'
import type {
  DoubaoWorkCheckinSummaryDto,
  DoubaoWorkQuotaDto,
  DoubaoWorkQuotaWindowDto,
} from '../../../shared/doubao-work-contracts.ts'
import {
  formatQuotaPercent,
  formatQuotaReset,
  formatQuotaSnapshot,
} from '../../common/account-quota.tsx'
import { formatDate } from '../../common/format.ts'
import type { zh } from './locales.ts'

export interface DoubaoWorkQuotaCheckinProps {
  labels: typeof zh
  quota: DoubaoWorkQuotaDto | undefined
  quotaRefreshing: boolean
  quotaError: string | undefined
  checkin: DoubaoWorkCheckinSummaryDto | null | undefined
  busy: string | null
  canRun: boolean
  onRefreshQuota(): void
  onRunCheckin(): void
  onSetCheckin(enabled: boolean): void
}

function quotaLevel(usedPercent: number): 'normal' | 'warning' | 'danger' {
  return usedPercent >= 95 ? 'danger' : usedPercent >= 80 ? 'warning' : 'normal'
}

/** A balance is derived only when both measured amounts exist; absent is never zero. */
function quotaBalance(window: DoubaoWorkQuotaWindowDto): { remaining: number; total: number } | null {
  const { usedAmount, totalAmount } = window
  if (typeof usedAmount !== 'number' || !Number.isFinite(usedAmount) || usedAmount < 0
    || typeof totalAmount !== 'number' || !Number.isFinite(totalAmount) || totalAmount < 0) return null
  return { remaining: Math.max(0, totalAmount - usedAmount), total: totalAmount }
}

function formatQuotaAmount(value: number): string {
  try {
    const formatted = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 }).format(value)
    if (value !== 0 && Number(formatted.replace(/,/g, '')) === 0) return String(value)
    return formatted
  } catch {
    return String(value)
  }
}

/** Usage/check-in group. A missing quota read is a placeholder, never 0%. */
export function DoubaoWorkQuotaCheckin({
  labels,
  quota,
  quotaRefreshing,
  quotaError,
  checkin,
  busy,
  canRun,
  onRefreshQuota,
  onRunCheckin,
  onSetCheckin,
}: DoubaoWorkQuotaCheckinProps): React.ReactElement {
  const refreshing = quotaRefreshing || busy === 'quota'
  const quotaWindows = (Array.isArray(quota?.windows) ? quota.windows : []).filter(window =>
    Number.isFinite(window.usedPercent))
  const hasQuota = quotaWindows.length > 0
  const checkinAvailable = checkin !== null && checkin !== undefined
  const counts = checkinAvailable
    ? [
      checkin.skippedToday > 0 ? labels.checkinSkipped.replace('{count}', String(checkin.skippedToday)) : null,
      checkin.failedToday > 0 ? labels.checkinFailed.replace('{count}', String(checkin.failedToday)) : null,
    ].filter((item): item is string => item !== null)
    : []

  return (
    <section className="dsha-group" data-testid="doubao-work-quota-checkin">
      <div className="dsha-grouphead">
        <h3>{labels.quotaCheckinSection}</h3>
        <div className="dsha-actions">
          <button
            type="button"
            className="dsha-btn"
            disabled={busy !== null || !canRun}
            onClick={onRefreshQuota}
          >
            {refreshing ? labels.quotaRefreshing : labels.quotaRefresh}
          </button>
          <button
            type="button"
            className="dsha-btn"
            disabled={busy !== null || !canRun}
            onClick={onRunCheckin}
          >
            {busy === 'checkin' ? labels.checkinRunning : labels.checkinNow}
          </button>
        </div>
      </div>
      {hasQuota ? (
        <div className="dsha-account-quota" data-testid="doubao-work-quota">
          <span className="dsha-account-quota-head">
            {labels.accountQuota}
            {quota !== undefined && quota.fetchedAt > 0 ? (
              <em>{labels.quotaSnapshot.replace('{time}', formatQuotaSnapshot(quota.fetchedAt))}</em>
            ) : null}
          </span>
          {quotaWindows.map((window, index) => {
            const percent = Math.min(100, Math.max(0, window.usedPercent))
            const label = typeof window.label === 'string' && window.label.trim() !== ''
              ? window.label : labels.quotaWindow
            const reset = formatQuotaReset(window.resetsAt)
            const balance = quotaBalance(window)
            const meta = [
              reset === '—' ? null : `${labels.quotaResets} ${reset}`,
              balance === null
                ? null
                : labels.quotaBalance
                  .replace('{remaining}', formatQuotaAmount(balance.remaining))
                  .replace('{total}', formatQuotaAmount(balance.total)),
            ].filter((item): item is string => item !== null)
            return (
              <div
                key={`${label}:${index}`}
                className="dsha-account-quota-row"
                data-level={quotaLevel(percent)}
                data-testid="doubao-work-quota-window"
              >
                <span className="dsha-account-quota-name" title={label}>{label}</span>
                <span
                  className="dsha-account-quota-track"
                  role="progressbar"
                  aria-label={`${label}: ${formatQuotaPercent(percent)} ${labels.quotaUsed}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <i className="dsha-account-quota-fill" style={{ width: `${percent}%` }} />
                </span>
                <span className="dsha-account-quota-value">
                  {window.exhausted || percent >= 100 ? labels.quotaExhausted : formatQuotaPercent(percent)}
                </span>
                <span className="dsha-account-quota-meta">{meta.length === 0 ? '—' : meta.join(' · ')}</span>
              </div>
            )
          })}
        </div>
      ) : null}
      {!hasQuota && !refreshing ? (
        <div className="dsha-empty" data-testid="doubao-work-quota-empty">{labels.quotaEmpty}</div>
      ) : null}
      {!hasQuota && refreshing ? (
        <div className="dsha-empty" data-testid="doubao-work-quota-refreshing">{labels.quotaRefreshing}</div>
      ) : null}
      {quotaError !== undefined && quotaError !== '' ? (
        <p className="dsha-notice" role="alert">{labels.quotaError.replace('{detail}', quotaError)}</p>
      ) : null}

      <div className="dsha-pref-row">
        <div><strong>{labels.checkinAuto}</strong></div>
        <input
          type="checkbox"
          role="switch"
          className="dsha-switch"
          aria-label={labels.checkinAuto}
          checked={checkin?.enabled === true}
          disabled={busy !== null || !checkinAvailable}
          onChange={(event) => onSetCheckin(event.currentTarget.checked)}
        />
      </div>
      {checkinAvailable ? (
        <>
          <div className="dsha-row">
            <span className="dsha-label">{labels.checkinTodayLabel}</span>
            <span className="dsha-value">
              {labels.checkinToday
                .replace('{done}', String(checkin.doneToday))
                .replace('{total}', String(checkin.totalAccounts))}
            </span>
          </div>
          <div className="dsha-row">
            <span className="dsha-label">{labels.checkinLastRun}</span>
            <span className="dsha-value">
              {checkin.lastRunAt === null ? labels.checkinNever : formatDate(checkin.lastRunAt)}
            </span>
          </div>
          {counts.length > 0 ? (
            <p className={checkin.failedToday > 0 ? 'dsha-notice' : 'dsha-muted'}>{counts.join(' · ')}</p>
          ) : null}
          {checkin.streakDays !== undefined || checkin.claimedAmount !== undefined ? (
            <div className="dsha-account-details">
              {checkin.streakDays !== undefined ? (
                <span>{labels.checkinStreak.replace('{days}', String(checkin.streakDays))}</span>
              ) : null}
              {checkin.claimedAmount !== undefined ? (
                <span>{labels.checkinClaimed.replace('{amount}', String(checkin.claimedAmount))}</span>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <div className="dsha-empty">{labels.checkinUnavailable}</div>
      )}
    </section>
  )
}
