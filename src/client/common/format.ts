/** Capacity, date and countdown formatting shared by every provider settings card. */

/** Parse "1M", "512K", "200000"; non-capacity input including 0 returns null so drafts stay uncommitted. */
export function parsePositiveCapacity(value: string): number | null {
  const normalized = value.trim().toLowerCase().replace(/[,_\s]/g, '')
  const matched = normalized.match(/^(\d+(?:\.\d+)?)(k|m)?$/)
  if (matched === null) return null
  const multiplier = matched[2] === 'm' ? 1_000_000 : matched[2] === 'k' ? 1_000 : 1
  const parsed = Number(matched[1]) * multiplier
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
}

/** A threshold's 0 means "no limit"; every other shape uses the capacity parser. */
export function parseCapacityOrZero(value: string): number | null {
  const normalized = value.trim().toLowerCase().replace(/[,_\s]/g, '')
  // Only a typed 0 is the explicit "no limit"; an empty field is mid-edit.
  if (normalized === '0') return 0
  return parsePositiveCapacity(value)
}

export function formatCapacity(value: number): string {
  if (value >= 1_000_000 && value % 100_000 === 0) return `${value / 1_000_000}M`
  if (value >= 1_000 && value % 1_000 === 0) return `${value / 1_000}K`
  return String(value)
}

/** Summary figures: binary multiples with clean decimals, unlike the exact field seeder. */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  // Millions keep two decimals (1.05M must not become 1.1M); thousands are whole numbers.
  // 131,072 reads as 131k — a tenth there is noise.
  const trim = (text: string): string => text.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1')
  if (value >= 1_000_000) return trim((value / 1_000_000).toFixed(2)) + 'M'
  if (value >= 1_000) return Math.round(value / 1_000) + 'k'
  return String(value)
}

/** Percent as read: round the RESULT, because `100 - used` reintroduces float tails that input rounding cannot fix. */
export function formatPercent(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '0'
  const factor = 10 ** Math.min(6, Math.max(0, Math.trunc(digits)))
  // Dividing an integer by a power of ten gives a double whose shortest representation is that decimal.
  // This cannot reintroduce a tail.
  return String(Math.round(value * factor) / factor)
}

export function formatDate(ms?: number | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms) || ms <= 0) return '—'
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(ms)
  } catch {
    return '—'
  }
}

/** Splits cooldown into minutes and seconds; seconds round up so "0 left" never appears before the wait ends. */
export function cooldownRemainingParts(remainingMs: number): { minutes: number; seconds: number } {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  return { minutes: Math.floor(totalSeconds / 60), seconds: totalSeconds % 60 }
}

/** Empty rather than "—": callers append it to a date that may already be missing. */
export function formatReset(resetsAt?: number | null): string {
  if (resetsAt === undefined || resetsAt === null || resetsAt <= 0) return ''
  const diff = resetsAt - Date.now()
  if (diff <= 0) return 'now'
  const mins = Math.floor(diff / 60000)
  const hours = Math.floor(mins / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days}d ${hours % 24}h`
  if (hours > 0) return `${hours}h ${mins % 60}m`
  return `${mins}m`
}
