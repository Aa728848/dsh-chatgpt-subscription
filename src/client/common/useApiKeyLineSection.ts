import { useCallback, useEffect, useRef, useState } from 'react'
import { contextDraftsFor } from './ContextWindowEditor.tsx'
import { parsePositiveCapacity } from './format.ts'
import type { LineApi } from './line-api.ts'
import { nextGroupSelection } from './model-vendors.ts'

export interface ApiKeyCacheStats {
  cacheReadTokens: number
  missedInputTokens: number
  cacheWriteTokens: number
}

export interface ApiKeyModelOption {
  id: string
  name: string
  hint?: string
  enabled: boolean
  contextWindow: number
  defaultContextWindow: number
}

export interface ApiKeyLineStatusBase {
  authenticated: boolean
  hasCredentials?: boolean
  storagePath: string
  models: readonly ApiKeyModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: string | null
  serving: boolean
  conflict: string | null
  cacheStats?: ApiKeyCacheStats | null
}

export interface ApiKeyLinePatchBase {
  enabled?: boolean
  enabledModelIds?: string[]
  defaultReasoningEffort?: string | null
  contextWindowOverrides?: Record<string, number | null>
}

export interface ApiKeyLineConnectionBase {
  connected: boolean
  latencyMs: number
  error?: string
}

export interface ApiKeyLineClientApi extends LineApi {
  messageOf(cause: unknown): string
}

/** A hit rate whose denominator is zero is unknown, not 0%. */
export function apiKeyCacheHitRatio(stats: ApiKeyCacheStats | null): number | null {
  if (stats === null) return null
  const denominator = stats.cacheReadTokens + stats.missedInputTokens + stats.cacheWriteTokens
  return Number.isFinite(denominator) && denominator > 0 ? stats.cacheReadTokens / denominator : null
}

/** The fullest window a plan or deployment is on, or null when no windows are readable. */
export function apiKeyQuotaPeak(quota: { windows: readonly { usedPercent: number }[] } | null): number | null {
  if (quota === null || quota.windows.length === 0) return null
  return Math.max(...quota.windows.map(window => window.usedPercent))
}

export interface UseApiKeyLineSectionOptions<Status extends ApiKeyLineStatusBase> {
  api: ApiKeyLineClientApi
  onModelChange?: () => void
  onAdopt?: (next: Status) => void
  seedContextDrafts?: boolean
  poll?: boolean
  refreshSignal?: number
  saveKeyMethod?: 'PUT' | 'POST'
  saveKeyPath?: string
  buildSaveKeyBody?: (apiKey: string) => Record<string, string>
  onKeySaved?: () => void
  clearConnectionOnKeyChange?: boolean
  onKeyRemoved?: () => void
  connectionPath?: string
  parseContextDraft?: (raw: string) => { value: number } | { error: string }
  contextBusyLabel?: (id: string) => string
  resetAllContextBusyLabel?: string
  modelsBusyLabel?: string
  skipEmptyModelGroup?: boolean
}

function defaultParseContextDraft(raw: string): { value: number } | { error: string } {
  const parsed = parsePositiveCapacity(raw)
  return parsed === null ? { error: 'Invalid capacity: ' + raw } : { value: parsed }
}

/** Shared state and CRUD actions for single-key API-key provider settings cards. */
export function useApiKeyLineSection<
  Status extends ApiKeyLineStatusBase,
  Patch extends ApiKeyLinePatchBase,
  Connection extends ApiKeyLineConnectionBase,
>(options: UseApiKeyLineSectionOptions<Status>) {
  const {
    onModelChange, seedContextDrafts = true, poll = true, refreshSignal,
    saveKeyMethod = 'PUT', saveKeyPath = '/credentials', clearConnectionOnKeyChange = true, connectionPath = '/connection',
    resetAllContextBusyLabel = 'context', modelsBusyLabel = 'models', skipEmptyModelGroup = true,
  } = options

  // Keep caller callbacks in a ref so inline option functions do not churn hook identities or restart polling.
  const optsRef = useRef(options)
  optsRef.current = options

  const [status, setStatus] = useState<Status | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<Connection | null>(null)
  const [keyValue, setKeyValue] = useState('')
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const mountedRef = useRef(true)

  const adopt = useCallback((next: Status) => {
    setStatus(next)
    if (seedContextDrafts) setContextDrafts(contextDraftsFor(next))
    optsRef.current.onAdopt?.(next)
  }, [seedContextDrafts])

  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    try {
      const next = await optsRef.current.api.get<Status>('/status')
      if (poll || mountedRef.current) adopt(next)
    } catch (cause) {
      if ((poll || mountedRef.current) && !quiet) setError(optsRef.current.api.messageOf(cause))
    } finally {
      if (poll || mountedRef.current) setLoading(false)
    }
  }, [adopt, poll])

  useEffect(() => {
    mountedRef.current = true
    void loadStatus()
    if (!poll) return () => { mountedRef.current = false }
    const visible = () => { if (document.visibilityState === 'visible') void loadStatus(true) }
    const timer = window.setInterval(visible, 60_000)
    document.addEventListener('visibilitychange', visible)
    return () => {
      mountedRef.current = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [loadStatus, poll, refreshSignal])

  const runAction = useCallback(async <T,>(label: string, operation: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label)
    setError(null)
    try { return await operation() }
    catch (cause) { setError(optsRef.current.api.messageOf(cause)); return undefined }
    finally { setBusy(null) }
  }, [])

  const update = useCallback(async (patch: Patch, label = 'settings'): Promise<Status> => {
    setBusy(label)
    setError(null)
    try {
      const next = await optsRef.current.api.post<Status>('/settings', patch)
      adopt(next)
      if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.defaultReasoningEffort !== undefined) {
        onModelChange?.()
      }
      return next
    } catch (cause) {
      setError(optsRef.current.api.messageOf(cause))
      throw cause
    } finally {
      setBusy(null)
    }
  }, [adopt, onModelChange])

  const saveKey = useCallback(async () => {
    const apiKey = keyValue.trim()
    if (apiKey === '') return
    await runAction('key', async () => {
      const body = optsRef.current.buildSaveKeyBody ? optsRef.current.buildSaveKeyBody(apiKey) : { apiKey }
      const path = optsRef.current.saveKeyPath ?? '/credentials'
      const next = saveKeyMethod === 'POST'
        ? await optsRef.current.api.post<Status>(path, body)
        : await optsRef.current.api.request<Status>(path, { method: 'PUT', body: JSON.stringify(body) })
      adopt(next)
      setKeyValue('')
      optsRef.current.onKeySaved?.()
      if (clearConnectionOnKeyChange) setConnection(null)
      onModelChange?.()
    })
  }, [adopt, clearConnectionOnKeyChange, keyValue, onModelChange, runAction, saveKeyMethod])

  const removeKey = useCallback(async () => {
    await runAction('remove-key', async () => {
      adopt(await optsRef.current.api.request<Status>('/credentials', { method: 'DELETE' }))
      if (clearConnectionOnKeyChange) setConnection(null)
      optsRef.current.onKeyRemoved?.()
      onModelChange?.()
    })
  }, [adopt, clearConnectionOnKeyChange, onModelChange, runAction])

  const resetCache = useCallback(async () => {
    await runAction('cache', async () => { adopt(await optsRef.current.api.post<Status>('/cache/reset', {})) })
  }, [adopt, runAction])

  const testConnection = useCallback(async () => {
    await runAction('connection', async () => { setConnection(await optsRef.current.api.post<Connection>(connectionPath, {})) })
  }, [connectionPath, runAction])

  const toggleModel = useCallback((id: string, enabled: boolean) => {
    if (status === null) return
    const ids = status.models.filter(model => (model.id === id ? enabled : model.enabled)).map(model => model.id)
    void update({ enabledModelIds: ids } as Patch, modelsBusyLabel).catch(() => undefined)
  }, [modelsBusyLabel, status, update])

  const setAllModels = useCallback((enabled: boolean) => {
    if (status === null && skipEmptyModelGroup) return
    const models = status?.models ?? []
    void update({ enabledModelIds: enabled ? models.map(model => model.id) : [] } as Patch, modelsBusyLabel).catch(() => undefined)
  }, [modelsBusyLabel, skipEmptyModelGroup, status, update])

  const setModelGroup = useCallback((ids: string[], enabled: boolean) => {
    if (skipEmptyModelGroup && (status === null || ids.length === 0)) return
    const current = (status?.models ?? []).filter(model => model.enabled).map(model => model.id)
    void update({ enabledModelIds: nextGroupSelection(current, ids, enabled) } as Patch, modelsBusyLabel).catch(() => undefined)
  }, [modelsBusyLabel, skipEmptyModelGroup, status, update])

  const saveContextWindow = useCallback(async (id: string) => {
    const parsed = (optsRef.current.parseContextDraft ?? defaultParseContextDraft)(contextDrafts[id] ?? '')
    if ('error' in parsed) { setError(parsed.error); return }
    const label = optsRef.current.contextBusyLabel ? optsRef.current.contextBusyLabel(id) : 'context:' + id
    setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: parsed.value } } as Patch, label) }
    catch { /* update already exposed the error */ }
    finally { setSavingModel(null) }
  }, [contextDrafts, update])

  const resetContextWindow = useCallback(async (id: string) => {
    const label = optsRef.current.contextBusyLabel ? optsRef.current.contextBusyLabel(id) : 'context:' + id
    setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: null } } as Patch, label) }
    catch { /* update already exposed the error */ }
    finally { setSavingModel(null) }
  }, [update])

  const resetAllContextWindows = useCallback(async () => {
    const overrides = Object.fromEntries(Object.keys(status?.contextWindowOverrides ?? {}).map(id => [id, null]))
    if (Object.keys(overrides).length > 0) await update({ contextWindowOverrides: overrides } as Patch, resetAllContextBusyLabel)
  }, [resetAllContextBusyLabel, status, update])

  const setContextDraft = useCallback((id: string, draft: string) => {
    setContextDrafts(current => ({ ...current, [id]: draft }))
  }, [])

  const view = {
    status, loading, busy, error, connection, keyValue, contextDrafts, savingModel,
    setKeyValue, setContextDraft, loadStatus, saveKey, removeKey, resetCache, testConnection, update,
    toggleModel, setAllModels, setModelGroup, saveContextWindow, resetContextWindow, resetAllContextWindows,
  }
  return { ...view, view, mountedRef, setError, adopt, runAction }
}

export interface UseApiKeyLineWithQuotaOptions {
  api: ApiKeyLineClientApi
  onModelChange?: () => void
  route: string
  idField: string
  secretField: string
  requireApiKeyMessage: string
  pairRequiredMessage: string
}

/** Composes the single-key hook with control-plane quota loading and secondary AccessKey/SecretKey pair saving. */
export function useApiKeyLineWithQuota<
  Status extends ApiKeyLineStatusBase,
  Patch extends ApiKeyLinePatchBase,
  Connection extends ApiKeyLineConnectionBase,
  Quota,
>(options: UseApiKeyLineWithQuotaOptions) {
  const { api, onModelChange, route, idField, secretField, requireApiKeyMessage, pairRequiredMessage } = options
  const [quota, setQuota] = useState<Quota | null>(null)
  const [quotaLoading, setQuotaLoading] = useState(false)
  const [pairId, setPairId] = useState('')
  const [pairSecret, setPairSecret] = useState('')

  const base = useApiKeyLineSection<Status, Patch, Connection>({
    api,
    onModelChange,
    buildSaveKeyBody: (apiKey) => {
      const body: Record<string, string> = { apiKey }
      if (pairId.trim() !== '' || pairSecret.trim() !== '') {
        body[idField] = pairId.trim()
        body[secretField] = pairSecret.trim()
      }
      return body
    },
    onKeySaved: () => { setPairId(''); setPairSecret('') },
    onKeyRemoved: () => { setQuota(null) },
  })

  const refreshQuota = useCallback(async () => {
    setQuotaLoading(true)
    try { setQuota(await api.get<Quota | null>('/quota')) }
    catch (cause) { base.setError(api.messageOf(cause)) }
    finally { setQuotaLoading(false) }
  }, [api, base.setError])

  const savePair = useCallback(async () => {
    if (base.status?.authenticated !== true) { base.setError(requireApiKeyMessage); return }
    if (pairId.trim() === '' || pairSecret.trim() === '') { base.setError(pairRequiredMessage); return }
    await base.runAction('access-key', async () => {
      // The stored inference key is re-sent unread: the route writes the whole credential.
      base.adopt(await api.post<Status>(route, { [idField]: pairId.trim(), [secretField]: pairSecret.trim() }))
      setPairId('')
      setPairSecret('')
      await refreshQuota()
    })
  }, [api, base.adopt, base.runAction, base.setError, base.status?.authenticated, idField, pairId, pairRequiredMessage, pairSecret, refreshQuota, requireApiKeyMessage, route, secretField])

  return { base, quota, quotaLoading, pairId, pairSecret, setPairId, setPairSecret, refreshQuota, savePair }
}

const MIN_MAX_PIXELS = 65_536
const MAX_MAX_PIXELS = 16_777_216

/** Composes the single-key hook with `max_pixels` draft state and integer range validation (65,536..16,777,216). */
export function useApiKeyLineWithPixels<
  Status extends ApiKeyLineStatusBase & { maxPixels: number | null },
  Patch extends ApiKeyLinePatchBase & { maxPixels?: number | null },
  Connection extends ApiKeyLineConnectionBase,
>(api: ApiKeyLineClientApi, onModelChange?: () => void) {
  const [pixelsDraft, setPixelsDraft] = useState('')
  const base = useApiKeyLineSection<Status, Patch, Connection>({
    api,
    onModelChange,
    onAdopt: (next) => { setPixelsDraft(next.maxPixels === null ? '' : String(next.maxPixels)) },
  })

  const savePixels = useCallback(async () => {
    const raw = pixelsDraft.trim()
    const value = raw === '' ? null : Number(raw)
    if (value !== null && (!Number.isSafeInteger(value) || value < MIN_MAX_PIXELS || value > MAX_MAX_PIXELS)) {
      base.setError('max_pixels must be an integer from 65536 through 16777216.')
      return
    }
    try { await base.update({ maxPixels: value } as Patch, 'pixels') }
    catch { /* update already exposed the error */ }
  }, [base.setError, base.update, pixelsDraft])

  return { base, pixelsDraft, setPixelsDraft, savePixels }
}
