/**
 * Quota follows the account, so each account card publishes its own snapshot.
 * A window without a measured share is dropped, never shown as 0%; a snapshot
 * without read time is not a snapshot.
 */
import type { PoolAccountQuotaDto, PoolAccountQuotaWindowDto } from '../../shared/account-pool-contracts.ts'

/**
 * Reset instants arrive in seconds, milliseconds or not at all. Magnitude tells
 * the numeric forms apart: 10^10 seconds is 2286, so larger values are already ms.
 */
export function quotaResetMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return value > 10_000_000_000 ? value : value * 1000
}

export function quotaWindow(
  label: string,
  usedPercent: number | null | undefined,
  options: { windowDurationMins?: number | null; resetsAt?: number | null } = {},
): PoolAccountQuotaWindowDto | null {
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return null
  const windowDurationMins = typeof options.windowDurationMins === 'number' && Number.isFinite(options.windowDurationMins)
    ? options.windowDurationMins
    : null
  return {
    label,
    usedPercent: Math.min(100, Math.max(0, usedPercent)),
    windowDurationMins,
    resetsAt: quotaResetMs(options.resetsAt),
  }
}

/**
 * Undefined honestly means "never read" or "read before this process started";
 * neither means the account is unspent.
 */
export function poolQuota(
  fetchedAt: number | null | undefined,
  windows: readonly (PoolAccountQuotaWindowDto | null)[],
): PoolAccountQuotaDto | undefined {
  if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt) || fetchedAt <= 0) return undefined
  return { windows: windows.filter((window): window is PoolAccountQuotaWindowDto => window !== null), fetchedAt }
}
