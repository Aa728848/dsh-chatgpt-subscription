import { useEffect, useState } from 'react'
import type { WorkBuddyCreditExpiry } from '../../../shared/workbuddy-contracts.ts'
import { workBuddyCreditExpiryTotals, workBuddyUtc8DayStart } from '../../../shared/workbuddy-credit-expiry.ts'
import type { zh } from './locales.ts'

function utc8Day(value: number): string {
  return new Date(workBuddyUtc8DayStart(value) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

export function WorkBuddyCreditExpiryDetails({ expiries, now, labels: t }: {
  expiries: WorkBuddyCreditExpiry[]
  now: number
  labels: typeof zh
}) {
  // Quota snapshots stay in memory across expiries and the UTC+8 day boundary.
  // Wake at the next expiry or boundary so "today" and "usable" never go stale.
  const [clock, setClock] = useState(() => Math.max(now, Date.now()))
  useEffect(() => {
    setClock((current) => Math.max(current, now))
  }, [now])
  const live = expiries
    .filter((entry) => Number.isFinite(entry.expiresAt) && entry.expiresAt > clock
      && Number.isFinite(entry.remainingCredits) && entry.remainingCredits > 0)
    .sort((a, b) => a.expiresAt - b.expiresAt)
  const nextExpiry = live.length === 0 ? null : Math.min(...live.map((entry) => entry.expiresAt))
  const nextWakeAt = nextExpiry === null
    ? null
    : Math.min(nextExpiry, workBuddyUtc8DayStart(clock) + 86_400_000)
  useEffect(() => {
    if (nextWakeAt === null) return
    const timer = window.setTimeout(() => {
      setClock((current) => Math.max(current, Date.now()))
    }, Math.max(1, nextWakeAt - Date.now() + 1))
    return () => window.clearTimeout(timer)
  }, [nextWakeAt])
  if (live.length === 0) return null
  const totals = workBuddyCreditExpiryTotals(live, clock)
  return (
    <details className="dsh-wb-details" data-testid="workbuddy-credit-expiries">
      <summary>{t.creditExpiryDetails}</summary>
      <p className="dsha-muted">
        {t.creditExpiryToday.replace('{credits}', String(totals.today))} · {t.creditExpiryNext7.replace('{credits}', String(totals.next7Days))}
      </p>
      {live.map((entry) => (
        <div className="dsha-row" key={entry.expiresAt}>
          <span className="dsha-label">{utc8Day(entry.expiresAt)}</span>
          <span className="dsha-value">{entry.remainingCredits} {t.credits}</span>
        </div>
      ))}
    </details>
  )
}
