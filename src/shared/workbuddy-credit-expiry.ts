import type { WorkBuddyCreditExpiry } from './workbuddy-contracts.ts'

const UTC_8_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export function workBuddyUtc8DayStart(value: number): number {
  return Math.floor((value + UTC_8_MS) / DAY_MS) * DAY_MS - UTC_8_MS
}

function usableExpiries(expiries: readonly WorkBuddyCreditExpiry[], now: number): WorkBuddyCreditExpiry[] {
  return expiries
    .filter((entry) => Number.isFinite(entry.expiresAt) && entry.expiresAt > now
      && Number.isFinite(entry.remainingCredits) && entry.remainingCredits > 0)
    .map((entry) => ({ ...entry }))
    .sort((a, b) => a.expiresAt - b.expiresAt)
}

export function workBuddyTodayCreditExpiry(
  expiries: readonly WorkBuddyCreditExpiry[],
  now: number,
): WorkBuddyCreditExpiry | undefined {
  const today = workBuddyUtc8DayStart(now)
  const tomorrow = today + DAY_MS
  return usableExpiries(expiries, now).find((entry) => entry.expiresAt >= today && entry.expiresAt < tomorrow)
}

export function workBuddyCreditExpiryTotals(
  expiries: readonly WorkBuddyCreditExpiry[],
  now: number,
): { today: number; next7Days: number } {
  const today = workBuddyUtc8DayStart(now)
  const nextWeek = today + 7 * DAY_MS
  let todayCredits = 0
  let next7Days = 0
  for (const entry of usableExpiries(expiries, now)) {
    if (entry.expiresAt < today || entry.expiresAt >= nextWeek) continue
    next7Days += entry.remainingCredits
    if (entry.expiresAt < today + DAY_MS) todayCredits += entry.remainingCredits
  }
  return { today: todayCredits, next7Days }
}
