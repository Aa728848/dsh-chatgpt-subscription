/** Shared row/select primitives, token formatter, and null-means-all model-pool hook for provider settings cards. */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { nextGroupSelection } from './model-vendors.ts'

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function toEnabledSet(ids: readonly string[] | null | undefined): Set<string> | null {
  return ids == null ? null : new Set(ids)
}

/** Compact token counter (`1.2K`, `42K`, `3.4M`) shared by cards that render running token totals. */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1_000) return String(Math.floor(value))
  if (value < 1_000_000) return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}K`
  return `${(value / 1_000_000).toFixed(1)}M`
}

/** Two-column label/value display row (`dsha-row`). */
export function InfoRow({ label, value, valueClassName }: {
  label: string
  value: React.ReactNode
  valueClassName?: string
}): React.JSX.Element {
  return (
    <div className="dsha-row">
      <span className="dsha-label">{label}</span>
      <span className={valueClassName === undefined ? 'dsha-value' : `dsha-value ${valueClassName}`}>{value}</span>
    </div>
  )
}

/** Preference row pairing a heading/hint column with a single `<select className="dsha-select">`. */
export function PrefSelectRow({ label, hint, value, disabled, options, onChange }: {
  label: string
  hint: string
  value: string
  disabled: boolean
  options: ReadonlyArray<{ value: string; label: string }>
  onChange: (value: string) => void
}): React.JSX.Element {
  return (
    <div className="dsha-pref-row">
      <div>
        <strong>{label}</strong>
        <p className="dsha-muted">{hint}</p>
      </div>
      <select
        className="dsha-select"
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      >
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </div>
  )
}

export interface NullableModelStatusBase {
  models?: readonly { id: string }[]
  enabledModelIds?: readonly string[] | null
}

/** State and null-means-all model selection for lines where an unconfigured filter tracks upstream additions. */
export function useNullableModelPool<Status extends NullableModelStatusBase>(options: {
  loadStatus: () => Promise<Status>
  onLoaded?: (next: Status) => void
  saveEnabled: (next: string[] | null, sync: (ids: readonly string[] | null | undefined) => void) => Promise<Status>
  onModelChange?: () => void
  loadModelDirectory?: () => void
}) {
  const optsRef = useRef(options)
  optsRef.current = options
  const [status, setStatus] = useState<Status | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [enabled, setEnabled] = useState<Set<string> | null>(null)

  const syncEnabled = useCallback((ids: readonly string[] | null | undefined) => {
    setEnabled(toEnabledSet(ids))
  }, [])

  const reload = useCallback(async (): Promise<Status | null> => {
    try {
      const next = await optsRef.current.loadStatus()
      setStatus(next)
      setEnabled(toEnabledSet(next.enabledModelIds))
      optsRef.current.onLoaded?.(next)
      return next
    } catch (cause) {
      setError(errorMessage(cause))
      return null
    }
  }, [])

  useEffect(() => { void reload() }, [reload])

  const run = useCallback(async (label: string, action: () => Promise<Status>) => {
    setBusy(label)
    setError(null)
    try {
      setStatus(await action())
      optsRef.current.onModelChange?.()
      optsRef.current.loadModelDirectory?.()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }, [])

  const isModelEnabled = useCallback((id: string): boolean => enabled === null || enabled.has(id), [enabled])

  const applyEnabled = useCallback((next: string[] | null) => {
    void run('models', () => optsRef.current.saveEnabled(next, syncEnabled))
  }, [run, syncEnabled])

  const toggleModel = useCallback((id: string, checked: boolean) => {
    if (status === null) return
    const all = status.models ?? []
    const current = all.filter((model) => isModelEnabled(model.id)).map((model) => model.id)
    const next = checked ? [...new Set([...current, id])] : current.filter((entry) => entry !== id)
    // Full-catalog selection is persisted as null so newly added upstream models stay enabled.
    applyEnabled(next.length === all.length ? null : next)
  }, [status, isModelEnabled, applyEnabled])

  const setAllModels = useCallback((selectAll: boolean) => {
    applyEnabled(selectAll ? null : [])
  }, [applyEnabled])

  const setModelGroup = useCallback((ids: string[], checked: boolean) => {
    if (status === null || ids.length === 0) return
    const all = status.models ?? []
    const current = all.filter((model) => isModelEnabled(model.id)).map((model) => model.id)
    const next = nextGroupSelection(current, ids, checked)
    applyEnabled(next.length === all.length ? null : next)
  }, [status, isModelEnabled, applyEnabled])

  return {
    status, setStatus, busy, setBusy, error, setError, enabled, syncEnabled,
    reload, run, isModelEnabled, toggleModel, setAllModels, setModelGroup,
  }
}
