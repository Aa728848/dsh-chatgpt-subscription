import type { MinimaxCodeQuota, MinimaxCodeQuotaWindow } from '../../../shared/minimax-code-contracts.ts'
import { clampPercent } from '../../features/session-quota/model.ts'

interface QuotaReading extends Pick<MinimaxCodeQuotaWindow, 'used' | 'total' | 'resetsAtMs'> {
  key: MinimaxCodeQuotaWindow['key'] | 'main'
  remainingPercent: number
}

function remainingFromUsed(used?: number): number | null {
  return used !== undefined && Number.isFinite(used) ? clampPercent(100 - used) : null
}

/** Keep the measured share unrounded for alerts. A boosted weekly share cannot be recovered from usage. */
export function minimaxQuotaReadings(quota: MinimaxCodeQuota): QuotaReading[] {
  const readings: QuotaReading[] = []
  for (const key of ['interval', 'weekly'] as const) {
    const win = quota.windows?.find(window => window.key === key)
    if (!win || win.unlimited) continue
    const remainingPercent = win.remainingPercent !== null && Number.isFinite(win.remainingPercent)
      ? Math.max(0, win.remainingPercent)
      : remainingFromUsed(win.usedPercent)
    if (remainingPercent !== null) readings.push({ ...win, remainingPercent })
  }
  // The legacy headline repeats the interval, so only use it without any measured windows.
  if (readings.length === 0) {
    const remainingPercent = remainingFromUsed(quota.usedPercent)
    if (remainingPercent !== null) readings.push({ key: 'main', remainingPercent, resetsAtMs: quota.resetsAtMs })
  }
  return readings
}
