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
  if (expiries.length === 0) return null
  const totals = workBuddyCreditExpiryTotals(expiries, now)
  return (
    <details className="dsh-wb-details" data-testid="workbuddy-credit-expiries">
      <summary>{t.creditExpiryDetails}</summary>
      <p className="dsha-muted">
        {t.creditExpiryToday.replace('{credits}', String(totals.today))} · {t.creditExpiryNext7.replace('{credits}', String(totals.next7Days))}
      </p>
      {expiries.map((entry) => (
        <div className="dsha-row" key={entry.expiresAt}>
          <span className="dsha-label">{utc8Day(entry.expiresAt)}</span>
          <span className="dsha-value">{entry.remainingCredits} {t.credits}</span>
        </div>
      ))}
    </details>
  )
}
