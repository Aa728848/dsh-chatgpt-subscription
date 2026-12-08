/**
 * Shared state, visibility-aware status polling, quota follow-up, mutation runner,
 * model selection, and context-window override CRUD for subscription account-pool cards.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { contextDraftsFor } from './ContextWindowEditor.tsx'
import { formatCapacity, parsePositiveCapacity } from './format.ts'
import type { LineApi } from './line-api.ts'
import { nextGroupSelection } from './model-vendors.ts'
import { createQuotaFollowUp, type QuotaFollowUp } from './quota-follow-up.ts'

const STATUS_POLL_MS = 60_000

/** Optional callbacks passed by the settings hub so cards also render standalone. */
export interface SubscriptionPoolSectionProps {
  onModelChange?: () => void
  loadModelDirectory?: () => void
}

export interface SubscriptionPoolModelBase {
  id: string
  enabled: boolean
  defaultContextWindow: number
}

export interface SubscriptionPoolStatusBase<
  TModel extends SubscriptionPoolModelBase = SubscriptionPoolModelBase,
> {
  models: TModel[]
  contextWindowOverrides: Record<string, number>
  quotaRefreshing?: boolean
}

export interface StatusMutationOptions<TStatus> {
  method?: string
  body?: unknown
  busy?: string
  savingModel?: string
  /** Defaults to true; pass false for inline setting updates that should not clear an existing banner. */
  clearError?: boolean
  syncDrafts?: boolean
  notify?: boolean
  onSuccess?: (updated: TStatus) => void
  onError?: () => Promise<void> | void
}

export interface UseSubscriptionPoolSectionOptions<TStatus extends SubscriptionPoolStatusBase>
  extends SubscriptionPoolSectionProps {
  api: LineApi
  normalizeStatus?: (data: TStatus) => TStatus
  modelsPath: '/models' | '/settings'
  modelBusy?: (modelId: string) => string
  allModelsBusy?: string
  clearErrorOnModelChange?: boolean
  skipEmptySelectAll?: boolean
  clearConnectionBeforeTest?: boolean
  reloadStatusAfterTest?: boolean
  reloadStatusOnQuotaError?: boolean
  invalidContextMessage: (raw: string) => string
  resetAllContextConfirm: string
}

export interface UseSubscriptionPoolSectionResult<
  TStatus extends SubscriptionPoolStatusBase<TModel>,
  TConnection,
  TModel extends SubscriptionPoolModelBase = TStatus['models'][number],
> {
  status: TStatus | null
  loading: boolean
  busy: string | null
  error: string | null
  statusFailed: boolean
  unreachable: boolean
  connection: TConnection | null
  contextDrafts: Record<string, string>
  savingModel: string | null
  contextModels: TModel[]
  overrideCount: number
  setBusy: (value: string | null) => void
  setError: (value: string | null) => void
  reportError: (err: unknown) => void
  notifyChange: () => void
  loadStatus: (quiet?: boolean) => Promise<void>
  runBusy: (busyKey: string, task: () => Promise<void>) => Promise<void>
  mutateStatus: (path: string, opts?: StatusMutationOptions<TStatus>) => Promise<TStatus | null>
  refreshQuota: () => Promise<void>
  refreshCatalog: () => Promise<void>
  testConnection: () => Promise<void>
  toggleModel: (modelId: string, enabled: boolean) => Promise<void>
  setAllModels: (enabled: boolean) => Promise<void>
  setModelGroup: (ids: string[], enabled: boolean) => Promise<void>
  saveContextWindow: (modelId: string) => Promise<void>
  resetContextWindow: (modelId: string) => Promise<void>
  resetAllContextWindows: () => Promise<void>
  updateContextDraft: (modelId: string, draft: string) => void
}

/** Open the authorization URL once from the browser card to avoid duplicate host-opened tabs. */
export function openAuthUrl(authUrl?: string): void {
  if (authUrl) window.open(authUrl, '_blank', 'noopener,noreferrer')
}

export function useSubscriptionPoolSection<
  TStatus extends SubscriptionPoolStatusBase<TModel>,
  TConnection,
  TModel extends SubscriptionPoolModelBase = TStatus['models'][number],
>({
  api,
  onModelChange,
  loadModelDirectory,
  normalizeStatus,
  modelsPath,
  modelBusy,
  allModelsBusy,
  clearErrorOnModelChange = true,
  skipEmptySelectAll = false,
  clearConnectionBeforeTest = false,
  reloadStatusAfterTest = false,
  reloadStatusOnQuotaError = false,
  invalidContextMessage,
  resetAllContextConfirm,
}: UseSubscriptionPoolSectionOptions<TStatus>): UseSubscriptionPoolSectionResult<TStatus, TConnection, TModel> {
  const [status, setStatus] = useState<TStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [statusFailed, setStatusFailed] = useState(false)
  const [connection, setConnection] = useState<TConnection | null>(null)
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const quotaFollowUp = useRef<QuotaFollowUp | null>(null)

  // Keep normalizeStatus in a ref so inline callers cannot reset the status polling effect.
  const normalizeRef = useRef(normalizeStatus)
  normalizeRef.current = normalizeStatus
  const normalize = useCallback((data: TStatus): TStatus => (
    normalizeRef.current ? normalizeRef.current(data) : data
  ), [])

  const notifyChange = useCallback(() => {
    onModelChange?.()
    loadModelDirectory?.()
  }, [onModelChange, loadModelDirectory])

  const reportError = useCallback((err: unknown): void => {
    setError(err instanceof Error ? err.message : String(err))
  }, [])

  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    try {
      const raw = await api.request<TStatus>('/status')
      const normalized = normalize(raw)
      setStatus(normalized)
      setStatusFailed(false)
      setContextDrafts(contextDraftsFor(normalized))
      // Follow up shortly when the host triggered a background quota refresh behind this response.
      quotaFollowUp.current ??= createQuotaFollowUp()
      quotaFollowUp.current.observe(raw.quotaRefreshing === true, () => { void loadStatus(true) })
    } catch (err) {
      setStatusFailed(true)
      if (!quiet) reportError(err)
    } finally {
      setLoading(false)
    }
  }, [api, normalize, reportError])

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
      reportError(err)
    } finally {
      setBusy(null)
    }
  }

  const mutateStatus = async (
    path: string,
    opts: StatusMutationOptions<TStatus> = {},
  ): Promise<TStatus | null> => {
    try {
      if (opts.busy !== undefined) setBusy(opts.busy)
      if (opts.savingModel !== undefined) setSavingModel(opts.savingModel)
      if (opts.clearError !== false) setError(null)
      const init: RequestInit = { method: opts.method ?? 'POST' }
      if (opts.body !== undefined) init.body = JSON.stringify(opts.body)
      const updated = normalize(await api.request<TStatus>(path, init))
      setStatus(updated)
      if (opts.syncDrafts) setContextDrafts(contextDraftsFor(updated))
      opts.onSuccess?.(updated)
      if (opts.notify) notifyChange()
      return updated
    } catch (err) {
      reportError(err)
      await opts.onError?.()
      return null
    } finally {
      if (opts.busy !== undefined) setBusy(null)
      if (opts.savingModel !== undefined) setSavingModel(null)
    }
  }

  const refreshQuota = async () => {
    await mutateStatus('/quota', {
      busy: 'quota',
      ...(reloadStatusOnQuotaError ? { onError: () => loadStatus(true) } : {}),
    })
  }

  const refreshCatalog = async () => {
    await mutateStatus('/catalog/refresh', { busy: 'catalog', syncDrafts: true, notify: true })
  }

  const testConnection = async () => {
    await runBusy('connection', async () => {
      if (clearConnectionBeforeTest) setConnection(null)
      const result = await api.request<TConnection>('/connection/test', { method: 'POST' })
      setConnection(result)
      if (reloadStatusAfterTest) await loadStatus(true)
    })
  }

  const applyEnabledModels = async (enabledModelIds: string[], busyKey?: string) => {
    // Re-seed drafts because a newly checked model otherwise has no context-window draft yet.
    await mutateStatus(modelsPath, {
      ...(busyKey === undefined ? {} : { busy: busyKey }),
      clearError: clearErrorOnModelChange,
      body: { enabledModelIds },
      syncDrafts: true,
      notify: true,
    })
  }

  const toggleModel = async (modelId: string, enabled: boolean) => {
    if (status === null) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    const next = enabled
      ? [...new Set([...current, modelId])]
      : current.filter((id) => id !== modelId)
    await applyEnabledModels(next, modelBusy?.(modelId))
  }

  const setAllModels = async (enabled: boolean) => {
    if (status === null || (skipEmptySelectAll && status.models.length === 0)) return
    await applyEnabledModels(enabled ? status.models.map((model) => model.id) : [], allModelsBusy)
  }

  const setModelGroup = async (ids: string[], enabled: boolean) => {
    if (status === null || ids.length === 0) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    await applyEnabledModels(nextGroupSelection(current, ids, enabled), allModelsBusy)
  }

  const saveContextWindow = async (modelId: string) => {
    const raw = contextDrafts[modelId] || ''
    const parsed = parsePositiveCapacity(raw)
    if (parsed === null) {
      setError(invalidContextMessage(raw))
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

  /** `null` instructs the host to delete the override rather than saving the default number. */
  const resetContextWindow = async (modelId: string) => {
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
  const resetAllContextWindows = async () => {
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

  const updateContextDraft = (modelId: string, draft: string): void => {
    setContextDrafts((prev) => ({ ...prev, [modelId]: draft }))
  }

  const contextModels = (status?.models.filter((model) => model.enabled) ?? []) as TModel[]
  const overrideCount = Object.keys(status?.contextWindowOverrides ?? {}).length
  // Distinguish an unreachable route from a signed-out state when status is still null.
  const unreachable = statusFailed && status === null

  return {
    status,
    loading,
    busy,
    error,
    statusFailed,
    unreachable,
    connection,
    contextDrafts,
    savingModel,
    contextModels,
    overrideCount,
    setBusy,
    setError,
    reportError,
    notifyChange,
    loadStatus,
    runBusy,
    mutateStatus,
    refreshQuota,
    refreshCatalog,
    testConnection,
    toggleModel,
    setAllModels,
    setModelGroup,
    saveContextWindow,
    resetContextWindow,
    resetAllContextWindows,
    updateContextDraft,
  }
}
