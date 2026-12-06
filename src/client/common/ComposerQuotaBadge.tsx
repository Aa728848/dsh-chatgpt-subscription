/** Composer badge shared by every subscription line; each line supplies only its number picker. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SnapshotStore } from '../providers/codex-chatgpt/store.ts'
import { useSessionPanelQuotaActive } from '../features/session-quota/panel-availability.ts'
import { useStore } from './use-store.ts'

export interface ComposerQuotaFacts {
  text: string
  tooltip: string
  level: 'normal' | 'warning' | 'danger'
  /** Remaining share (0–100) for a ring gauge; most lines show a status dot instead. */
  percent?: number | null
}

/** 5% or less is critical, 20% or less warns. */
export function quotaLevel(remainingPercent: number): ComposerQuotaFacts['level'] {
  return remainingPercent <= 5 ? 'danger' : remainingPercent <= 20 ? 'warning' : 'normal'
}

export interface ComposerQuotaBadgeProps<Status extends { authenticated: boolean }> {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory(): void
  providerId: string
  readStatus(refresh: boolean): Promise<Status>
  /** `modelId` picks the model-group allowance when a line reports quota per group. */
  selectFacts(status: Status | null, modelId: string | undefined): ComposerQuotaFacts | null
  label: string
}

export function ComposerQuotaBadge<Status extends { authenticated: boolean }>(
  props: ComposerQuotaBadgeProps<Status>,
): React.JSX.Element | null {
  const { directory, loadModelDirectory, providerId, label } = props
  const modelState = useStore(directory)
  const [status, setStatus] = useState<Status | null>(null)
  const [loading, setLoading] = useState(false)
  const mountedRef = useRef(false)
  // Callbacks live in refs so identity churn cannot restart the poll.
  const readRef = useRef(props.readStatus)
  const selectRef = useRef(props.selectFacts)
  readRef.current = props.readStatus
  selectRef.current = props.selectFacts

  const selected = modelState.current
  const isSelected = selected?.provider === providerId
  const hiddenByPanel = useSessionPanelQuotaActive()

  useEffect(() => {
    loadModelDirectory()
  }, [loadModelDirectory])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const fetchStatus = useCallback(async (refresh: boolean) => {
    if (!mountedRef.current) return
    setLoading(true)
    try {
      // A stale read schedules the host's refresh; only an explicit click asks for the forced one.
      const data = await readRef.current(refresh)
      if (mountedRef.current) setStatus(data)
    } catch {
      // best-effort: the settings card reports the actionable error
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!isSelected || hiddenByPanel) return
    void fetchStatus(false)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void fetchStatus(false)
    }, 60_000)
    return () => {
      window.clearInterval(timer)
    }
  }, [fetchStatus, hiddenByPanel, isSelected])

  const facts = useMemo(() => selectRef.current(status, selected?.model), [status, selected?.model])

  // Inert unless the conversation is on this provider; yields to the native session details slot.
  if (hiddenByPanel || !isSelected || status === null || !status.authenticated || facts === null) return null

  return <QuotaCapsule
    label={label}
    text={facts.text}
    tooltip={facts.tooltip}
    level={facts.level}
    percent={facts.percent}
    loading={loading}
    onRefresh={() => void fetchStatus(true)}
  />
}

export interface QuotaCapsuleProps {
  label: string
  text: string
  tooltip: string
  level: ComposerQuotaFacts['level']
  percent?: number | null
  loading?: boolean
  /** Present for a capsule that refreshes on click and on Enter / Space. */
  onRefresh?: () => void
}

/** Shared capsule: a health ring or dot repeats the tooltip visually but stays out of the accessibility tree. A refresh keeps the previous number so the capsule does not change width. */
export function QuotaCapsule({ label, text, tooltip, level, percent, loading = false, onRefresh }: QuotaCapsuleProps): React.JSX.Element {
  const share = typeof percent === 'number' && Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : null
  const interactive = onRefresh !== undefined
  return <span
    className="dsha-composer-quota"
    data-level={level}
    data-loading={loading ? 'true' : undefined}
    aria-busy={loading || undefined}
    title={tooltip}
    aria-label={tooltip}
    role={interactive ? 'button' : undefined}
    tabIndex={interactive ? 0 : undefined}
    onClick={onRefresh}
    onKeyDown={interactive
      ? (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          onRefresh()
        }
      : undefined}
  >
    {share === null
      ? <i className="dsha-composer-quota-dot" aria-hidden="true" />
      : <svg className="dsha-composer-quota-ring" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <circle className="dsha-composer-quota-ring-track" cx="8" cy="8" r="6" pathLength={100} />
          <circle
            className="dsha-composer-quota-ring-fill"
            cx="8"
            cy="8"
            r="6"
            pathLength={100}
            strokeDasharray={`${share} 100`}
            strokeLinecap={share > 0 ? 'round' : 'butt'}
          />
        </svg>}
    <span className="dsha-composer-quota-label">{label}</span>
    <strong className="dsha-composer-quota-val">{text}</strong>
  </span>
}
