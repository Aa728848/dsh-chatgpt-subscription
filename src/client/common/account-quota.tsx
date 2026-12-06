/** Quota block inside one account row; an unread quota is distinct from zero usage. */
import type { PoolAccountQuotaDto, PoolAccountQuotaWindowDto } from '../../shared/account-pool-contracts.ts'
import { formatPoolLabel, type AccountPoolLabels } from './account-pool-labels.ts'

export type AccountQuotaLabels = Pick<
  AccountPoolLabels,
  'accountQuota' | 'quotaNone' | 'quotaSnapshot' | 'quotaResets' | 'quotaExhausted' | 'quotaWindow' | 'quotaUsed'
>

/** Non-finite shares render as 0% as a last defence; callers already skip unmeasured windows. */
export function formatQuotaPercent(value: number): string {
  if (!Number.isFinite(value)) return '0%'
  try {
    return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)}%`
  } catch {
    return `${value}%`
  }
}

/** Always a distance: absolute dates would describe one window two ways beside the page countdown. */
export function formatQuotaReset(resetsAt: number | null | undefined, now = Date.now()): string {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= now) return '—'
  const deltaMinutes = Math.round((resetsAt - now) / 60_000)
  try {
    const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
    if (deltaMinutes < 60) return relative.format(deltaMinutes, 'minute')
    if (deltaMinutes < 36 * 60) return relative.format(Math.round(deltaMinutes / 60), 'hour')
    return relative.format(Math.round(deltaMinutes / 1440), 'day')
  } catch {
    return '—'
  }
}

/** Includes the read age: a bare time reads as "just now". */
export function formatQuotaSnapshot(fetchedAt: number, now = Date.now()): string {
  try {
    const sameDay = new Date(fetchedAt).toDateString() === new Date(now).toDateString()
    return new Intl.DateTimeFormat(undefined, sameDay
      ? { timeStyle: 'short' }
      : { dateStyle: 'short', timeStyle: 'short' }).format(fetchedAt)
  } catch {
    return '—'
  }
}

export function quotaWindowLabel(window: PoolAccountQuotaWindowDto, labels: AccountQuotaLabels): string {
  if (window.label !== '') return window.label
  const minutes = window.windowDurationMins
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return labels.quotaWindow
  const [value, unit]: [number, Intl.NumberFormatOptions['unit']] = minutes % 1440 === 0
    ? [minutes / 1440, 'day']
    : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [Math.round(minutes), 'minute']
  try {
    return new Intl.NumberFormat(undefined, { style: 'unit', unit, unitDisplay: 'long' }).format(value)
  } catch {
    return `${value} ${unit}`
  }
}

function levelFor(usedPercent: number): 'normal' | 'warning' | 'danger' {
  return usedPercent >= 95 ? 'danger' : usedPercent >= 80 ? 'warning' : 'normal'
}

/** `showEmpty` renders "not read yet" only on lines that read quota. */
export function AccountQuota(props: {
  quota: PoolAccountQuotaDto | undefined
  labels: AccountQuotaLabels
  showEmpty: boolean
  now?: number
}): React.JSX.Element | null {
  const { quota, labels } = props
  if (quota === undefined) {
    return props.showEmpty
      ? <div className="dsha-account-quota"><span className="dsha-account-quota-empty">{labels.quotaNone}</span></div>
      : null
  }
  const now = props.now ?? Date.now()
  return <div className="dsha-account-quota">
    <span className="dsha-account-quota-head">
      {labels.accountQuota}
      {quota.fetchedAt > 0 && (
        <em>{formatPoolLabel(labels.quotaSnapshot, { time: formatQuotaSnapshot(quota.fetchedAt, now) })}</em>
      )}
    </span>
    {quota.windows.length === 0
      ? <span className="dsha-account-quota-empty">{labels.quotaNone}</span>
      : quota.windows.map((window, index) => {
        const percent = Number.isFinite(window.usedPercent) ? window.usedPercent : 0
        const label = quotaWindowLabel(window, labels)
        const reset = formatQuotaReset(window.resetsAt, now)
        return <div key={`${label}:${index}`} className="dsha-account-quota-row" data-level={levelFor(percent)}>
          <span className="dsha-account-quota-name" title={label}>{label}</span>
          <span
            className="dsha-account-quota-track"
            role="progressbar"
            aria-label={`${label}: ${formatQuotaPercent(percent)} ${labels.quotaUsed}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <i className="dsha-account-quota-fill" style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
          </span>
          <span className="dsha-account-quota-value">
            {percent >= 100 ? labels.quotaExhausted : formatQuotaPercent(percent)}
          </span>
          <span className="dsha-account-quota-meta">{reset === '—' ? '—' : `${labels.quotaResets} ${reset}`}</span>
        </div>
      })}
  </div>
}
