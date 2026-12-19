import type { AntigravityAcpToolActivityDto } from '../../../shared/antigravity-acp-contracts.ts'
import type { ToolSummaryLabels } from './locales.ts'

/** A count the host reported, or 0 for anything that is not a non-negative integer. */
export function activityCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

/**
 * One compact line for the composer tooltip and the session-quota panel; both dictionaries carry
 * the same `toolSummary*` templates, so either is passed as is. Counts only: the DTO carries no
 * paths, commands or arguments, and this summary must not grow any. Null when the host sent none.
 */
export function summarizeToolActivity(
  activity: AntigravityAcpToolActivityDto | undefined,
  labels: ToolSummaryLabels,
): string | null {
  if (activity === undefined || activity === null || typeof activity !== 'object') return null
  const bridge = activityCount(activity.bridge)
  const native = activityCount(activity.native)
  const unknown = activityCount(activity.unknown)
  const denied = activityCount(activity.denied)
  const parts: string[] = []
  if (bridge + native + unknown === 0) {
    parts.push(labels.toolSummaryNone)
  } else {
    parts.push(labels.toolSummaryBridge.replace('{count}', String(bridge)))
    if (native > 0) parts.push(labels.toolSummaryNative.replace('{count}', String(native)))
    if (unknown > 0) parts.push(labels.toolSummaryUnknown.replace('{count}', String(unknown)))
    if (denied > 0) parts.push(labels.toolSummaryDenied.replace('{count}', String(denied)))
  }
  // `rejected` also covers a timed-out or unacknowledged request, so it reads as unconfirmed.
  if (activity.autoMode === 'active') parts.push(labels.toolSummaryAutoActive)
  else if (activity.autoMode === 'unavailable') parts.push(labels.toolSummaryAutoUnavailable)
  else if (activity.autoMode === 'rejected') parts.push(labels.toolSummaryAutoUnconfirmed)
  if (activity.truncated === true) parts.push(labels.toolSummaryTruncated)
  return parts.join(' · ')
}
