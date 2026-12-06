import { useCallback, useEffect, useState } from 'react'
import type { GrokCacheStatsDto, GrokCatalogRefreshDto, GrokConnectionDto, GrokLoginDto, GrokQuotaDto, GrokReasoningEffort, GrokSettingsUpdateDto, GrokStatusDto } from '../../../shared/grok-contracts.ts'
import { contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { parsePositiveCapacity } from '../../common/format.ts'
import { nextGroupSelection } from '../../common/model-vendors.ts'
import { get, messageOf, post, request } from './api.ts'

export interface GrokSectionProps { onModelChange?: () => void }

/** A hit rate with a zero denominator is unknown, not 0%. */
export function selectGrokActiveAccount(status: GrokStatusDto | null) {
  const accounts = status?.accounts
  if (!Array.isArray(accounts)) return undefined
  return accounts.find(account => account.id === status?.activeAccountId) ?? accounts.find(account => account.isPrimary) ?? accounts[0]
}

export function grokCacheHitRatio(stats: GrokCacheStatsDto | null): number | null {
  if (stats === null) return null
  const denominator = stats.cacheReadTokens + stats.missedInputTokens + stats.cacheWriteTokens
  return Number.isFinite(denominator) && denominator > 0 ? stats.cacheReadTokens / denominator : null
}

export function useGrokSection({ onModelChange }: GrokSectionProps = {}) {
  const [status, setStatus] = useState<GrokStatusDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<GrokConnectionDto | null>(null)
  const [keyValue, setKeyValue] = useState('')
  const [cookieValue, setCookieValue] = useState('')
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const adopt = useCallback((next: GrokStatusDto) => {
    // A host bundle missing the pool fields may answer without them; normalize to an empty list instead of crashing the hub.
    const normalized = { ...next, accounts: Array.isArray(next.accounts) ? next.accounts : [] }
    setStatus(normalized)
    setContextDrafts(contextDraftsFor(normalized))
  }, [])
  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    try { adopt(await get<GrokStatusDto>('/status')) }
    catch (cause) { if (!quiet) setError(messageOf(cause)) }
    finally { setLoading(false) }
  }, [adopt])
  useEffect(() => {
    void loadStatus()
    const visible = () => { if (document.visibilityState === 'visible') void loadStatus(true) }
    const timer = window.setInterval(visible, 60_000)
    document.addEventListener('visibilitychange', visible)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', visible) }
  }, [loadStatus])
  const update = useCallback(async (patch: GrokSettingsUpdateDto, label = 'settings') => {
    setBusy(label); setError(null)
    try {
      const next = await post<GrokStatusDto>('/settings', patch)
      adopt(next)
      if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.defaultReasoningEffort !== undefined) onModelChange?.()
      return next
    } catch (cause) { setError(messageOf(cause)); throw cause }
    finally { setBusy(null) }
  }, [adopt, onModelChange])
  const saveKey = useCallback(async () => {
    const apiKey = keyValue.trim()
    if (apiKey === '') return
    setBusy('key'); setError(null)
    try {
      adopt(await request<GrokStatusDto>('/credentials', { method: 'PUT', body: JSON.stringify({ apiKey }) }))
      setKeyValue(''); setConnection(null); onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt, keyValue, onModelChange])
  const accountAction = useCallback(async (action: string, accountId?: string, strategy?: string) => {
    setBusy('accounts'); setError(null)
    try {
      adopt(await post<GrokStatusDto>('/accounts', { action, ...(accountId === undefined ? {} : { accountId }), ...(strategy === undefined ? {} : { strategy }) }))
      setConnection(null); onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt, onModelChange])
  const removeCredentials = useCallback(async () => {
    setBusy('remove'); setError(null)
    try { adopt(await request<GrokStatusDto>('/credentials', { method: 'DELETE' })); setConnection(null); onModelChange?.() }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt, onModelChange])
  const startLogin = useCallback(async () => {
    setBusy('login'); setError(null)
    try { const next = await post<GrokLoginDto>('/login/start', {}); await loadStatus(true); return next }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [loadStatus])
  const pollLogin = useCallback(async () => {
    try {
      const next = await post<GrokLoginDto>('/login/poll', {})
      await loadStatus(true)
      if (next.state === 'complete') onModelChange?.()
      return next
    } catch (cause) { setError(messageOf(cause)); return null }
  }, [loadStatus, onModelChange])
  const importLogin = useCallback(async () => {
    setBusy('import'); setError(null)
    try { adopt(await post<GrokStatusDto>('/login/import', {})); setConnection(null); onModelChange?.() }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt, onModelChange])
  useEffect(() => {
    if (status?.login.state !== 'pending') return
    let cancelled = false
    let timer = 0
    const tick = async () => {
      const next = await pollLogin()
      if (!cancelled && next?.state === 'pending') timer = window.setTimeout(() => { void tick() }, 5500)
    }
    timer = window.setTimeout(() => { void tick() }, 5500)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [status?.login.state, status?.login.userCode, pollLogin])
  const refreshCatalog = useCallback(async () => {
    setBusy('catalog'); setError(null)
    try { const result = await post<GrokCatalogRefreshDto>('/catalog/refresh', {}); await loadStatus(true); if (result.changed) onModelChange?.() }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [loadStatus, onModelChange])
  const testConnection = useCallback(async () => {
    setBusy('connection'); setError(null)
    try { setConnection(await post<GrokConnectionDto>('/connection', {})) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [])
  const saveCookie = useCallback(async () => {
    const cookie = cookieValue.trim()
    if (cookie === '') return
    setBusy('cookie'); setError(null)
    try { adopt(await request<GrokStatusDto>('/cookie', { method: 'PUT', body: JSON.stringify({ cookie }) })); setCookieValue('') }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt, cookieValue])
  const clearCookie = useCallback(async () => {
    setBusy('cookie'); setError(null)
    try { adopt(await request<GrokStatusDto>('/cookie', { method: 'DELETE' })) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt])
  const refreshQuota = useCallback(async () => {
    setBusy('quota'); setError(null)
    try { await get<GrokQuotaDto | null>('/quota'); await loadStatus(true) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [loadStatus])
  const resetCache = useCallback(async () => {
    setBusy('cache'); setError(null)
    try { adopt(await post<GrokStatusDto>('/cache/reset', {})) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt])
  const toggleModel = useCallback((id: string, enabled: boolean) => {
    if (status === null) return
    const ids = status.models.filter(model => model.id === id ? enabled : model.enabled).map(model => model.id)
    void update({ enabledModelIds: ids }, 'models').catch(() => undefined)
  }, [status, update])
  const setAllModels = useCallback((enabled: boolean) => {
    if (status === null) return
    void update({ enabledModelIds: enabled ? status.models.map(model => model.id) : [] }, 'models').catch(() => undefined)
  }, [status, update])
  const setModelGroup = useCallback((ids: string[], enabled: boolean) => {
    if (status === null || ids.length === 0) return
    const current = status.models.filter(model => model.enabled).map(model => model.id)
    void update({ enabledModelIds: nextGroupSelection(current, ids, enabled) }, 'models').catch(() => undefined)
  }, [status, update])
  const saveContextWindow = useCallback(async (id: string) => {
    const parsed = parsePositiveCapacity(contextDrafts[id] ?? '')
    if (parsed === null) { setError('Invalid capacity: ' + (contextDrafts[id] ?? '')); return }
    setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: parsed } }, 'context:' + id) }
    catch { /* update exposed the error */ }
    finally { setSavingModel(null) }
  }, [contextDrafts, update])
  const resetContextWindow = useCallback(async (id: string) => {
    setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: null } }, 'context:' + id) }
    catch { /* exposed */ }
    finally { setSavingModel(null) }
  }, [update])
  const resetAllContextWindows = useCallback(async () => {
    const overrides = Object.fromEntries(Object.keys(status?.contextWindowOverrides ?? {}).map(id => [id, null]))
    if (Object.keys(overrides).length > 0) await update({ contextWindowOverrides: overrides }, 'context')
  }, [status, update])
  return {
    status, loading, busy, error, connection, keyValue, contextDrafts, savingModel,
    setKeyValue, cookieValue, setCookieValue, setContextDraft: (id: string, draft: string) => setContextDrafts(current => ({ ...current, [id]: draft })),
    loadStatus, saveKey, removeCredentials, accountAction, startLogin, pollLogin, importLogin, refreshCatalog, testConnection, refreshQuota, saveCookie, clearCookie, resetCache, update,
    toggleModel, setAllModels, setModelGroup, saveContextWindow, resetContextWindow, resetAllContextWindows,
    setDefaultEffort: (defaultReasoningEffort: GrokReasoningEffort | null) => update({ defaultReasoningEffort }, 'effort'),
  }
}
