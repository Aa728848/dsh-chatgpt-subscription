/** Shared state and actions for multi-endpoint API-key pool lines (ChatGPT API, Claude API). */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { AccountRotationStrategy, PoolAccountSummaryDto } from '../../shared/account-pool-contracts.ts'
import { contextDraftsFor } from './ContextWindowEditor.tsx'
import { parsePositiveCapacity } from './format.ts'

export interface PooledApiClient {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: object): Promise<T>
  messageOf(cause: unknown): string
}

export type PooledApiRoutes = Readonly<Record<'status' | 'settings' | 'accounts' | 'test' | 'catalogRefresh', string>>
export type PooledApiAccountLike = PoolAccountSummaryDto & { baseUrl: string }
export interface PooledApiModelLike {
  id: string; name: string; hint?: string; enabled: boolean; contextWindow: number; defaultContextWindow: number
}

export interface PooledApiStatusBase<Account extends PooledApiAccountLike = PooledApiAccountLike> {
  providerId: string; authenticated: boolean; defaultBaseUrl: string
  accounts: readonly Account[]; activeAccountId?: string; rotationStrategy?: AccountRotationStrategy
  models: readonly PooledApiModelLike[]; contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: string | null; catalog: { error?: string | null; state: string }
  serving: boolean; conflict: string | null
}

export interface PooledApiPatchBase {
  enabled?: boolean; enabledModelIds?: string[]; defaultReasoningEffort?: string | null
  baseUrl?: string | null; contextWindowOverrides?: Record<string, number | null>
}

export type BaseUrlNormalizeResult<Err extends string> = { ok: true; value: string } | { ok: false; reason: Err }

export interface UsePooledApiSectionOptions<
  Status extends PooledApiStatusBase<Account>,
  Account extends PooledApiAccountLike,
  Patch extends PooledApiPatchBase,
  UrlError extends string,
> {
  api: PooledApiClient; routes: PooledApiRoutes; providerId: string; defaultBaseUrl: string
  normalizeBaseUrl: (raw: string) => BaseUrlNormalizeResult<UrlError>
  onModelChange?: () => void
  /** Guards status updates against stale concurrent reads/writes using monotonic stamps. */
  serializeChanges?: boolean
  /** Background re-read delays after account mutations and catalog refresh. */
  followUpDelaysMs?: readonly number[]
  shouldNotifyModelChange: (patch: Patch) => boolean
  reloadAfterTest?: boolean; notifyOnCatalogRefresh?: boolean; clearErrorsOnDraftChange?: boolean
  requireStatusForModelToggle?: boolean; contextBusyLabel?: (id: string) => string
  swallowContextErrors?: boolean; resetAllOverridesOnly?: boolean
}

export function usePooledApiSection<
  Status extends PooledApiStatusBase<Account>,
  Account extends PooledApiAccountLike,
  Patch extends PooledApiPatchBase,
  Connection,
  UrlError extends string,
>(options: UsePooledApiSectionOptions<Status, Account, Patch, UrlError>) {
  const {
    api, routes, providerId, defaultBaseUrl, onModelChange,
    serializeChanges = false, followUpDelaysMs,
    reloadAfterTest = false, notifyOnCatalogRefresh = false, clearErrorsOnDraftChange = false,
    requireStatusForModelToggle = false, swallowContextErrors = false, resetAllOverridesOnly = false,
  } = options
  const optsRef = useRef(options)
  optsRef.current = options

  const [status, setStatus] = useState<Status | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<Connection | null>(null)
  const [accountFormOpen, setAccountFormOpen] = useState(false)
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null)
  const [aliasValue, setAliasValue] = useState('')
  const [keyValue, setKeyValue] = useState('')
  const [endpointDraft, setEndpointDraftState] = useState('')
  const [endpointError, setEndpointError] = useState<UrlError | null>(null)
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [capacityInvalid, setCapacityInvalid] = useState(false)
  const [savingModel, setSavingModel] = useState<string | null>(null)

  const inFlight = useRef(0)
  const stamp = useRef(0)
  const changeSeq = useRef(0)
  const seededDrafts = useRef<Record<string, string>>({})
  const followUpTimers = useRef<number[]>([])

  const isStatus = useCallback((value: unknown): value is Status => {
    if (typeof value !== 'object' || value === null) return false
    const record = value as { providerId?: unknown; models?: unknown }
    return record.providerId === providerId && Array.isArray(record.models)
  }, [providerId])

  const adopt = useCallback((next: Status, keepTypedDrafts = false) => {
    const seeded = contextDraftsFor({ models: next.models, contextWindowOverrides: next.contextWindowOverrides })
    const previous = seededDrafts.current
    seededDrafts.current = seeded
    setStatus(next)
    setContextDrafts(keepTypedDrafts
      ? (cur) => Object.fromEntries(Object.entries(seeded).map(([id, draft]) => [id, id in cur && cur[id] !== previous[id] ? cur[id] : draft]))
      : seeded)
  }, [])

  const loadStatus = useCallback(async (quiet = false, keepTypedDrafts = false) => {
    if (!quiet) setError(null)
    inFlight.current += 1
    const mine = ++stamp.current
    try {
      const next = await api.get<Status>(routes.status)
      if (!serializeChanges || stamp.current === mine) adopt(next, keepTypedDrafts)
    } catch (cause) { if (!quiet) setError(api.messageOf(cause)) }
    finally { inFlight.current -= 1; setLoading(false) }
  }, [adopt, api, routes.status, serializeChanges])

  const runChange = useCallback(async <T,>(run: () => Promise<T>, apply: (value: T) => void | Promise<void>): Promise<T> => {
    if (!serializeChanges) { const value = await run(); await apply(value); return value }
    inFlight.current += 1; stamp.current += 1
    const mine = ++changeSeq.current
    let value: T
    try { value = await run() }
    finally { inFlight.current -= 1; stamp.current += 1 }
    if (changeSeq.current === mine) await apply(value)
    return value
  }, [serializeChanges])

  const settle = useCallback(async (value: unknown) => {
    if (isStatus(value)) adopt(value)
    else if (serializeChanges) await loadStatus(true)
    else void loadStatus(true)
  }, [adopt, isStatus, loadStatus, serializeChanges])

  const cancelFollowUps = useCallback(() => {
    for (const timer of followUpTimers.current) window.clearTimeout(timer)
    followUpTimers.current = []
  }, [])

  const scheduleFollowUps = useCallback(() => {
    if (!followUpDelaysMs?.length) return
    cancelFollowUps()
    followUpTimers.current = followUpDelaysMs.map((delay) => window.setTimeout(() => {
      if (inFlight.current === 0) void loadStatus(true, true)
    }, delay))
  }, [cancelFollowUps, followUpDelaysMs, loadStatus])

  useEffect(() => cancelFollowUps, [cancelFollowUps])
  useEffect(() => {
    void loadStatus()
    const visible = () => { if (document.visibilityState === 'visible') void loadStatus(true) }
    const timer = window.setInterval(visible, 60_000)
    document.addEventListener('visibilitychange', visible)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', visible) }
  }, [loadStatus])

  const update = useCallback(async (patch: Patch, label = 'settings'): Promise<Status> => {
    setBusy(label); setError(null); setCapacityInvalid(false)
    try {
      const next = await runChange(() => api.post<Status>(routes.settings, patch), (value) => adopt(value))
      if (optsRef.current.shouldNotifyModelChange(patch)) onModelChange?.()
      return next
    } catch (cause) { setError(api.messageOf(cause)); throw cause }
    finally { setBusy(null) }
  }, [adopt, api, onModelChange, routes.settings, runChange])

  const openAddAccount = useCallback(() => {
    setAccountFormOpen(true); setEditingAccountId(null); setAliasValue(''); setKeyValue('')
    setEndpointDraftState(status?.defaultBaseUrl ?? defaultBaseUrl); setEndpointError(null); setConnection(null)
  }, [defaultBaseUrl, status?.defaultBaseUrl])

  const openEditAccount = useCallback((account: Account) => {
    setAccountFormOpen(true); setEditingAccountId(account.id); setAliasValue(account.alias); setKeyValue('')
    setEndpointDraftState(account.baseUrl); setEndpointError(null); setConnection(null)
  }, [])

  const cancelAccountForm = useCallback(() => {
    setAccountFormOpen(false); setEditingAccountId(null); setAliasValue(''); setKeyValue(''); setEndpointError(null)
  }, [])

  const saveAccount = useCallback(async () => {
    const normalized = optsRef.current.normalizeBaseUrl(endpointDraft)
    if (!normalized.ok) { setEndpointError(normalized.reason); return }
    if (editingAccountId === null && keyValue.trim() === '') return
    setBusy('account'); setError(null); setEndpointError(null)
    try {
      await runChange(() => api.post<unknown>(routes.accounts, {
        action: 'save',
        ...(editingAccountId === null ? {} : { accountId: editingAccountId }),
        alias: aliasValue,
        baseUrl: normalized.value,
        ...(keyValue.trim() === '' ? {} : { apiKey: keyValue.trim() }),
      }), settle)
      cancelAccountForm(); setConnection(null); onModelChange?.(); scheduleFollowUps()
    } catch (cause) { setError(api.messageOf(cause)) }
    finally { setBusy(null) }
  }, [aliasValue, api, cancelAccountForm, editingAccountId, endpointDraft, keyValue, onModelChange, routes.accounts, runChange, scheduleFollowUps, settle])

  const accountAction = useCallback(async (action: string, accountId: string) => {
    setBusy(action + '-' + accountId); setError(null)
    try {
      await runChange(() => api.post<unknown>(routes.accounts, { action, accountId }), settle)
      if (action === 'delete' && editingAccountId === accountId) cancelAccountForm()
      setConnection(null)
      if (action === 'set-primary' || action === 'delete') { onModelChange?.(); scheduleFollowUps() }
    } catch (cause) { setError(api.messageOf(cause)) }
    finally { setBusy(null) }
  }, [api, cancelAccountForm, editingAccountId, onModelChange, routes.accounts, runChange, scheduleFollowUps, settle])

  const setStrategy = useCallback(async (rotationStrategy: AccountRotationStrategy) => {
    setBusy('strategy'); setError(null)
    try { await runChange(() => api.post<unknown>(routes.accounts, { action: 'strategy', strategy: rotationStrategy }), settle) }
    catch (cause) { setError(api.messageOf(cause)) }
    finally { setBusy(null) }
  }, [api, routes.accounts, runChange, settle])

  const testConnection = useCallback(async (accountId?: string) => {
    setBusy(accountId ? 'connection-' + accountId : 'connection'); setError(null)
    try {
      await runChange(() => api.post<Connection>(routes.test, accountId ? { accountId } : {}), setConnection)
      if (reloadAfterTest) await loadStatus(true)
    } catch (cause) { setError(api.messageOf(cause)) }
    finally { setBusy(null) }
  }, [api, loadStatus, reloadAfterTest, routes.test, runChange])

  const refreshCatalog = useCallback(async () => {
    setBusy('catalog'); setError(null)
    try {
      await runChange(() => api.post<unknown>(routes.catalogRefresh, {}), settle)
      if (notifyOnCatalogRefresh) onModelChange?.()
      scheduleFollowUps()
    } catch (cause) { setError(api.messageOf(cause)) }
    finally { setBusy(null) }
  }, [api, notifyOnCatalogRefresh, onModelChange, routes.catalogRefresh, runChange, scheduleFollowUps, settle])

  const setAllModels = useCallback((enabled: boolean) => {
    if (requireStatusForModelToggle && status === null) return
    void update({ enabledModelIds: enabled ? (status?.models.map((m) => m.id) ?? []) : [] } as Patch, 'models').catch(() => undefined)
  }, [requireStatusForModelToggle, status, update])

  const saveContextWindow = useCallback(async (id: string) => {
    const parsed = parsePositiveCapacity(contextDrafts[id] ?? '')
    if (parsed === null) { setCapacityInvalid(true); return }
    const label = optsRef.current.contextBusyLabel ? optsRef.current.contextBusyLabel(id) : 'context'
    setCapacityInvalid(false); setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: parsed } } as Patch, label) }
    catch (cause) { if (!swallowContextErrors) throw cause }
    finally { setSavingModel(null) }
  }, [contextDrafts, swallowContextErrors, update])

  const resetContextWindow = useCallback(async (id: string) => {
    const label = optsRef.current.contextBusyLabel ? optsRef.current.contextBusyLabel(id) : 'context'
    setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: null } } as Patch, label) }
    catch (cause) { if (!swallowContextErrors) throw cause }
    finally { setSavingModel(null) }
  }, [swallowContextErrors, update])

  const resetAllContextWindows = useCallback(async () => {
    const ids = resetAllOverridesOnly ? Object.keys(status?.contextWindowOverrides ?? {}) : (status?.models ?? []).map((m) => m.id)
    if (resetAllOverridesOnly && ids.length === 0) return
    await update({ contextWindowOverrides: Object.fromEntries(ids.map((id) => [id, null])) } as Patch, 'context')
  }, [resetAllOverridesOnly, status, update])

  const setEndpointDraft = useCallback((draft: string) => {
    setEndpointDraftState(draft)
    if (clearErrorsOnDraftChange) setEndpointError(null)
  }, [clearErrorsOnDraftChange])

  const setContextDraft = useCallback((id: string, draft: string) => {
    if (clearErrorsOnDraftChange) setCapacityInvalid(false)
    setContextDrafts((current) => ({ ...current, [id]: draft }))
  }, [clearErrorsOnDraftChange])

  return {
    shared: {
      status, loading, busy, error, connection, accountFormOpen, editingAccountId,
      aliasValue, keyValue, endpointDraft, endpointError, contextDrafts, capacityInvalid, savingModel,
      setAliasValue, setKeyValue, setEndpointDraft, setContextDraft,
      openAddAccount, openEditAccount, cancelAccountForm, saveAccount, accountAction, setStrategy,
      testConnection, refreshCatalog, setAllModels, saveContextWindow, resetContextWindow, resetAllContextWindows,
    },
    update,
    inFlight,
  }
}
