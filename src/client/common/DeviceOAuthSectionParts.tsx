/**
 * Shared state hook (with stale-read generation guard) and common UI shell pieces
 * for device/OAuth account-pool sections (`CommandCodeSection`, `KimiCodeSection`).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { AccountRotationStrategy } from '../../shared/account-pool-contracts.ts'
import { ContextWindowEditor, contextDraftsFor } from './ContextWindowEditor.tsx'
import { formatCapacity, parsePositiveCapacity } from './format.ts'
import type { LineApi } from './line-api.ts'
import { nextGroupSelection } from './model-vendors.ts'
import { createQuotaFollowUp, type QuotaFollowUp } from './quota-follow-up.ts'

const STATUS_POLL_MS = 60_000

export interface DeviceOAuthModelBase {
  id: string
  name: string
  enabled: boolean
  defaultContextWindow: number
}

export interface DeviceOAuthStatusBase<TModel extends DeviceOAuthModelBase = DeviceOAuthModelBase> {
  models: TModel[]
  contextWindowOverrides: Record<string, number>
  quotaRefreshing?: boolean
}

export interface DeviceOAuthMutationOptions<TStatus> {
  body?: unknown
  busy?: string
  savingModel?: string
  clearError?: boolean
  syncDrafts?: boolean
  notify?: boolean
  onSuccess?: (updated: TStatus) => void
  onError?: () => Promise<void> | void
}

export interface UseDeviceOAuthSectionOptions {
  api: LineApi
  onModelChange?: () => void
  loadModelDirectory?: () => void
  resetAllContextConfirm: string
  reloadStatusOnQuotaError?: boolean
  onAccountActionSuccess?: () => void
}

export interface ContextWindowSectionLabels {
  contextWindowSection: string
  contextWindowHint: string
  tokens: string
  save: string
  saving: string
  contextWindowReset: string
  contextWindowResetAll: string
  contextWindowNoneEnabled: string
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function useDeviceOAuthSection<
  TStatus extends DeviceOAuthStatusBase<TModel>,
  TModel extends DeviceOAuthModelBase = TStatus['models'][number],
>({
  api,
  onModelChange,
  loadModelDirectory,
  resetAllContextConfirm,
  reloadStatusOnQuotaError = false,
  onAccountActionSuccess,
}: UseDeviceOAuthSectionOptions) {
  const [status, setStatus] = useState<TStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const quotaFollowUp = useRef<QuotaFollowUp | null>(null)

  // Every explicit action bumps this counter so an older in-flight `/status` poll
  // cannot overwrite a newer account switch or setting change.
  const statusGeneration = useRef(0)

  const applyStatus = useCallback((next: TStatus) => {
    statusGeneration.current += 1
    setStatus(next)
  }, [])

  const notifyChange = useCallback(() => {
    onModelChange?.()
    loadModelDirectory?.()
  }, [onModelChange, loadModelDirectory])

  const loadStatus = useCallback(async (quiet = false) => {
    const generation = ++statusGeneration.current
    if (!quiet) setError(null)
    try {
      const data = await api.request<TStatus>('/status')
      if (generation !== statusGeneration.current) return
      setStatus(data)
      setContextDrafts(contextDraftsFor(data))
      quotaFollowUp.current ??= createQuotaFollowUp()
      quotaFollowUp.current.observe(data.quotaRefreshing === true, () => { void loadStatus(true) })
    } catch (err) {
      if (!quiet && generation === statusGeneration.current) setError(messageOf(err))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void loadStatus()
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void loadStatus(true)
    }
    document.addEventListener('visibilitychange', refreshWhenVisible)
    const timer = window.setInterval(refreshWhenVisible, STATUS_POLL_MS)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      quotaFollowUp.current?.cancel()
    }
  }, [loadStatus])

  const runBusy = async (busyKey: string, task: () => Promise<void>): Promise<void> => {
    try {
      setBusy(busyKey)
      setError(null)
      await task()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(null)
    }
  }

  const mutateStatus = async (
    path: string,
    opts: DeviceOAuthMutationOptions<TStatus> = {},
  ): Promise<TStatus | null> => {
    try {
      if (opts.busy !== undefined) setBusy(opts.busy)
      if (opts.savingModel !== undefined) setSavingModel(opts.savingModel)
      if (opts.clearError !== false) setError(null)
      const init: RequestInit = { method: 'POST' }
      if (opts.body !== undefined) init.body = JSON.stringify(opts.body)
      const updated = await api.request<TStatus>(path, init)
      applyStatus(updated)
      if (opts.syncDrafts) setContextDrafts(contextDraftsFor(updated))
      opts.onSuccess?.(updated)
      if (opts.notify) notifyChange()
      return updated
    } catch (err) {
      setError(messageOf(err))
      await opts.onError?.()
      return null
    } finally {
      if (opts.busy !== undefined) setBusy(null)
      if (opts.savingModel !== undefined) setSavingModel(null)
    }
  }

  const handleAccountAction = async (
    action: 'set-primary' | 'delete' | 'clear-cooldown',
    accountId: string,
  ) => {
    await mutateStatus('/accounts', {
      busy: `${action}-${accountId}`,
      body: { action, accountId },
      notify: true,
      ...(onAccountActionSuccess === undefined ? {} : { onSuccess: () => onAccountActionSuccess() }),
    })
  }

  const handleSetStrategy = async (strategy: AccountRotationStrategy) => {
    await mutateStatus('/accounts', {
      busy: 'strategy',
      body: { action: 'strategy', strategy },
    })
  }

  /** Clear one account's failure marker before starting re-authorization in place. */
  const clearReloginAndRun = (accountId: string, afterClear: () => Promise<void>) => {
    void (async () => {
      try {
        const updated = await api.request<TStatus>('/accounts', {
          method: 'POST',
          body: JSON.stringify({ action: 'relogin', accountId }),
        })
        applyStatus(updated)
      } catch (err) {
        setError(messageOf(err))
        return
      }
      await afterClear()
    })()
  }

  const handleRefreshQuota = async () => {
    await mutateStatus('/quota', {
      busy: 'quota',
      ...(reloadStatusOnQuotaError ? { onError: () => loadStatus(true) } : {}),
    })
  }

  const handleRefreshCatalog = async () => {
    await mutateStatus('/catalog/refresh', { busy: 'catalog', syncDrafts: true, notify: true })
  }

  const applyEnabled = (enabledModelIds: string[]) => {
    // Re-seed drafts because a newly checked model otherwise has no context-window draft yet.
    void mutateStatus('/models', {
      clearError: false,
      body: { enabledModelIds },
      syncDrafts: true,
      notify: true,
    })
  }

  const toggleModel = (modelId: string, checked: boolean) => {
    if (!status) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    applyEnabled(checked ? [...new Set([...current, modelId])] : current.filter((id) => id !== modelId))
  }

  const setAllModels = (selectAll: boolean) => {
    if (!status || status.models.length === 0) return
    applyEnabled(selectAll ? status.models.map((model) => model.id) : [])
  }

  const toggleModelGroup = (ids: string[], enabled: boolean) => {
    if (!status || ids.length === 0) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    applyEnabled(nextGroupSelection(current, ids, enabled))
  }

  const patchSetting = async (body: Record<string, unknown>) => {
    await mutateStatus('/settings', { body, clearError: false, notify: true })
  }

  const handleSaveContextWindow = async (modelId: string) => {
    const raw = contextDrafts[modelId] || ''
    const parsed = parsePositiveCapacity(raw)
    if (parsed === null) {
      setError(`Invalid context capacity: ${raw}`)
      return
    }
    await mutateStatus('/settings', {
      savingModel: modelId,
      body: { contextWindowOverrides: { [modelId]: parsed } },
      notify: true,
      onSuccess: () => {
        setContextDrafts((prev) => ({ ...prev, [modelId]: formatCapacity(parsed) }))
      },
    })
  }

  /** `null` deletes the override on the host so the row falls back to the catalog length. */
  const handleResetContextWindow = async (modelId: string) => {
    await mutateStatus('/settings', {
      savingModel: modelId,
      body: { contextWindowOverrides: { [modelId]: null } },
      notify: true,
      onSuccess: (updated) => {
        setContextDrafts((prev) => {
          const model = updated.models.find((candidate) => candidate.id === modelId)
          return model === undefined ? prev : { ...prev, [modelId]: formatCapacity(model.defaultContextWindow) }
        })
      },
    })
  }

  /** Clear every stored override, including models currently absent from the picker. */
  const handleResetAllContextWindows = async () => {
    const models = Object.keys(status?.contextWindowOverrides ?? {})
    if (models.length === 0) return
    if (typeof window !== 'undefined' && !window.confirm(resetAllContextConfirm)) return
    await mutateStatus('/settings', {
      busy: 'context',
      body: { contextWindowOverrides: Object.fromEntries(models.map((model) => [model, null])) },
      syncDrafts: true,
      notify: true,
    })
  }

  const updateContextDraft = (id: string, draft: string) => {
    setContextDrafts((prev) => ({ ...prev, [id]: draft }))
  }

  // Only checked models get a row; batch restore still covers hidden overrides left behind.
  const contextModels = (status?.models.filter((model) => model.enabled) ?? []) as TModel[]
  const overrideCount = Object.keys(status?.contextWindowOverrides ?? {}).length

  return {
    status,
    loading,
    busy,
    error,
    contextDrafts,
    savingModel,
    contextModels,
    overrideCount,
    setBusy,
    setError,
    notifyChange,
    loadStatus,
    runBusy,
    mutateStatus,
    handleAccountAction,
    handleSetStrategy,
    clearReloginAndRun,
    handleRefreshQuota,
    handleRefreshCatalog,
    toggleModel,
    setAllModels,
    toggleModelGroup,
    patchSetting,
    handleSaveContextWindow,
    handleResetContextWindow,
    handleResetAllContextWindows,
    updateContextDraft,
  }
}

export type DeviceOAuthSectionState<
  TStatus extends DeviceOAuthStatusBase<TModel>,
  TModel extends DeviceOAuthModelBase = TStatus['models'][number],
> = ReturnType<typeof useDeviceOAuthSection<TStatus, TModel>>

export function LineLoadingPage({ label }: { label: string }): React.ReactElement {
  return (
    <div className="dsha-page">
      <div className="dsha-empty">{label}</div>
    </div>
  )
}

export function LineErrorBanner({ error }: { error: string | null }): React.ReactElement | null {
  if (!error) return null
  return (
    <div className="dsha-error">
      <div>{error}</div>
    </div>
  )
}

export function ContextWindowSection<
  TStatus extends DeviceOAuthStatusBase<TModel>,
  TModel extends DeviceOAuthModelBase = TStatus['models'][number],
>({
  line,
  labels,
  metaClassName,
  getMeta,
}: {
  line: DeviceOAuthSectionState<TStatus, TModel>
  labels: ContextWindowSectionLabels
  metaClassName?: string
  getMeta?: (model: TModel) => string | undefined
}): React.ReactElement {
  return (
    <section className="dsha-group">
      <div className="dsha-grouphead">
        <h3>{labels.contextWindowSection}</h3>
      </div>
      <p className="dsha-muted">{labels.contextWindowHint}</p>
      <ContextWindowEditor
        rows={line.contextModels.map((model) => ({
          id: model.id,
          name: model.name,
          draft: line.contextDrafts[model.id] ?? '',
          ...(getMeta === undefined ? {} : { meta: getMeta(model) }),
          inputLabel: `${model.name} context window`,
          hasOverride: line.status?.contextWindowOverrides[model.id] !== undefined,
          saving: line.savingModel === model.id,
        }))}
        labels={{
          tokens: labels.tokens,
          save: labels.save,
          saving: labels.saving,
          reset: labels.contextWindowReset,
          resetAll: labels.contextWindowResetAll,
          empty: labels.contextWindowNoneEnabled,
        }}
        busy={line.busy !== null}
        overrideCount={line.overrideCount}
        {...(metaClassName === undefined ? {} : { metaClassName })}
        onDraftChange={line.updateContextDraft}
        onCommit={(id) => void line.handleSaveContextWindow(id)}
        onReset={(id) => void line.handleResetContextWindow(id)}
        onResetAll={() => void line.handleResetAllContextWindows()}
      />
    </section>
  )
}
