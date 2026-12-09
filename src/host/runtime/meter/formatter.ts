/**
 * Compact single-line objective runtime meter formatter.
 * Emits pure quantitative telemetry with zero imperative rules or strategy directives.
 */
import type { RuntimeMeterSnapshot } from '../../../shared/runtime-meter.ts'

export const RUNTIME_METER_PREFIX = '[METER | '

export const RUNTIME_METER_SOURCE_KIND = 'runtime-meter'

const BENIGN_DRIFT_CAUSES: ReadonlySet<string> = new Set([
  'stable',
  'first-request',
])

export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0'
  const rounded = Math.round(tokens)
  if (rounded >= 1_000_000) {
    const millions = rounded / 1_000_000
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`
  }
  if (rounded >= 1_000) {
    const thousands = rounded / 1_000
    return `${thousands >= 100 ? Math.round(thousands) : Number(thousands.toFixed(1))}k`
  }
  return String(rounded)
}

export function formatCompactElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0s'
  const totalSeconds = Math.max(0, Math.round(elapsedMs / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  return remMinutes === 0 ? `${hours}h` : `${hours}h${remMinutes}m`
}

export function formatRuntimeMeterLine(snapshot: RuntimeMeterSnapshot): string {
  const parts: string[] = []

  if (typeof snapshot.contextTokens === 'number' && Number.isFinite(snapshot.contextTokens) && snapshot.contextTokens >= 0) {
    const usedText = formatCompactTokenCount(snapshot.contextTokens)
    if (
      typeof snapshot.contextWindow === 'number'
      && Number.isFinite(snapshot.contextWindow)
      && snapshot.contextWindow > 0
    ) {
      const windowText = formatCompactTokenCount(snapshot.contextWindow)
      const ceiling = typeof snapshot.compactionCeiling === 'number'
        && Number.isFinite(snapshot.compactionCeiling)
        && snapshot.compactionCeiling > 0
        && snapshot.compactionCeiling < snapshot.contextWindow * 0.79
        ? snapshot.compactionCeiling
        : undefined
      if (ceiling !== undefined) {
        const ceilingText = formatCompactTokenCount(ceiling)
        const compactPct = Math.max(0, Math.min(100, Math.round((snapshot.contextTokens / ceiling) * 100)))
        parts.push(`ctx=${usedText}/${ceilingText} cap (${compactPct}%, win=${windowText})`)
      } else {
        const pct = typeof snapshot.contextPercent === 'number' && Number.isFinite(snapshot.contextPercent)
          ? Math.max(0, Math.min(100, Math.round(snapshot.contextPercent)))
          : Math.max(0, Math.min(100, Math.round((snapshot.contextTokens / snapshot.contextWindow) * 100)))
        parts.push(`ctx=${usedText}/${windowText} (${pct}%)`)
      }
    } else {
      parts.push(`ctx=${usedText}`)
    }
  }

  if (
    typeof snapshot.cacheHitRatio === 'number'
    && Number.isFinite(snapshot.cacheHitRatio)
    && snapshot.cacheHitRatio >= 0
    && snapshot.cacheHitRatio <= 1
  ) {
    const pct = Math.round(snapshot.cacheHitRatio * 100)
    const drift = snapshot.driftCause?.trim()
    if (drift !== undefined && drift !== '' && !BENIGN_DRIFT_CAUSES.has(drift)) {
      parts.push(`cache=${pct}% (drift:${drift})`)
    } else {
      parts.push(`cache=${pct}%`)
    }
  }

  if (Number.isFinite(snapshot.step) && snapshot.step > 0) {
    parts.push(`step=${Math.floor(snapshot.step)}`)
  }

  if (Number.isFinite(snapshot.elapsedMs) && snapshot.elapsedMs >= 0) {
    parts.push(`turn=${formatCompactElapsed(snapshot.elapsedMs)}`)
  }

  if (parts.length === 0) {
    parts.push('step=1')
  }

  return `${RUNTIME_METER_PREFIX}${parts.join(' | ')}]`
}
