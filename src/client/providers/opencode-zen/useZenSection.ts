import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  OpenCodeZenCacheStatsDto,
  OpenCodeZenConnectionDto,
  OpenCodeZenReasoningEffort,
  OpenCodeZenSettingsPatchDto,
  OpenCodeZenStatusDto,
} from '../../../shared/opencode-zen-contracts.ts'
import { nextGroupSelection } from '../../common/model-vendors.ts'
import { get, messageOf, post, request } from './api.ts'

export interface ZenSectionProps {
  refreshSignal?: number
}

export interface ZenSectionView {
  status: OpenCodeZenStatusDto | null
  loading: boolean
  busy: string | null
  error: string | null
  connection: OpenCodeZenConnectionDto | null
  keyValue: string
  contextDrafts: Record<string, string>
  savingModel: string | null
  setKeyValue: (value: string) => void
  setContextDraft: (id: string, value: string) => void
  refresh: () => Promise<void>
  update: (patch: OpenCodeZenSettingsPatchDto) => Promise<void>
  saveKey: () => Promise<void>
  removeKey: () => Promise<void>
  testConnection: () => Promise<void>
  refreshModels: () => Promise<void>
  setDefaultEffort: (effort: OpenCodeZenReasoningEffort | null) => Promise<void>
  toggleModel: (id: string) => void
  setAllModels: (enabled: boolean) => void
  setModelGroup: (ids: string[], enabled: boolean) => void
  saveContextWindow: (id: string) => Promise<void>
  resetContextWindow: (id: string) => Promise<void>
  resetAllContextWindows: () => Promise<void>
  resetCache: () => Promise<void>
}

/**
 * A hit rate whose denominator is zero is a placeholder: the shared rule counts only
 * measured requests, so an empty store answers null rather than 0.
 */
export function zenCacheHitRatio(stats: OpenCodeZenCacheStatsDto | null): number | null {
  if (stats === null || stats.requests === 0) return null
  const read = stats.cacheReadTokens
  const missed = stats.missedInputTokens
  if (read + missed === 0) return null
  return read / (read + missed)
}

export function useZenSection(props: ZenSectionProps = {}): ZenSectionView {
  const [status, setStatus] = useState<OpenCodeZenStatusDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<OpenCodeZenConnectionDto | null>(null)
  const [keyValue, setKeyValue] = useState('')
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const mounted = useRef(true)

  const refresh = useCallback(async () => {
    const next = await get<OpenCodeZenStatusDto>('/status')
    if (mounted.current) { setStatus(next); setError(null) }
  }, [])

  useEffect(() => {
    mounted.current = true
    void refresh().catch(cause => { if (mounted.current) setError(messageOf(cause)) }).finally(() => { if (mounted.current) setLoading(false) })
    return () => { mounted.current = false }
  }, [refresh, props.refreshSignal])

  const run = useCallback(async <T,>(label: string, operation: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label)
    setError(null)
    try { return await operation() }
    catch (cause) { setError(messageOf(cause)); return undefined }
    finally { setBusy(null) }
  }, [])

  const update = useCallback(async (patch: OpenCodeZenSettingsPatchDto) => {
    await run('settings', async () => {
      const next = await post<OpenCodeZenStatusDto>('/settings', patch)
      setStatus(next)
    })
  }, [run])

  const saveKey = useCallback(async () => {
    const apiKey = keyValue.trim()
    if (apiKey === '') return
    await run('key', async () => {
      const next = await post<OpenCodeZenStatusDto>('/credentials', { apiKey })
      setStatus(next)
      setKeyValue('')
    })
  }, [keyValue, run])

  const removeKey = useCallback(async () => {
    await run('remove-key', async () => {
      const next = await request<OpenCodeZenStatusDto>('/credentials', { method: 'DELETE' })
      setStatus(next)
    })
  }, [run])

  const testConnection = useCallback(async () => {
    await run('connection', async () => { setConnection(await post<OpenCodeZenConnectionDto>('/connection/test', {})) })
  }, [run])

  const refreshModels = useCallback(async () => {
    await run('models', async () => { const next = await post<OpenCodeZenStatusDto>('/models/refresh', {}); setStatus(next) })
  }, [run])

  const setDefaultEffort = useCallback(async (effort: OpenCodeZenReasoningEffort | null) => {
    await update({ defaultReasoningEffort: effort })
  }, [update])

  const toggleModel = useCallback((id: string) => {
    const models = status?.models ?? []
    const enabled = new Set(models.filter(model => model.enabled).map(model => model.id))
    if (enabled.has(id)) enabled.delete(id)
    else enabled.add(id)
    // An explicit selection is the only way to express all-off; null means all on.
    void update({ enabledModelIds: models.filter(model => enabled.has(model.id)).map(model => model.id) })
  }, [status, update])

  const setAllModels = useCallback((enabled: boolean) => {
    const models = status?.models ?? []
    void update({ enabledModelIds: enabled ? models.map(model => model.id) : [] })
  }, [status, update])

  const setModelGroup = useCallback((ids: string[], enabled: boolean) => {
    const current = (status?.models ?? []).filter(model => model.enabled).map(model => model.id)
    void update({ enabledModelIds: nextGroupSelection(current, ids, enabled) })
  }, [status, update])

  const saveContextWindow = useCallback(async (id: string) => {
    const draft = (contextDrafts[id] ?? '').trim()
    const value = Number.parseInt(draft, 10)
    if (!Number.isSafeInteger(value) || value <= 0) { setError('context window must be a positive integer'); return }
    setSavingModel(id)
    await run('context', async () => {
      const next = await post<OpenCodeZenStatusDto>('/settings', { contextWindowOverrides: { [id]: value } })
      setStatus(next)
    })
    setSavingModel(null)
  }, [contextDrafts, run])

  const resetContextWindow = useCallback(async (id: string) => {
    setSavingModel(id)
    await run('context', async () => {
      const next = await post<OpenCodeZenStatusDto>('/settings', { contextWindowOverrides: { [id]: null } })
      setStatus(next)
    })
    setSavingModel(null)
  }, [run])

  const resetAllContextWindows = useCallback(async () => {
    const ids = Object.keys(status?.contextWindowOverrides ?? {})
    if (ids.length === 0) return
    const patch: Record<string, null> = {}
    for (const id of ids) patch[id] = null
    await update({ contextWindowOverrides: patch })
  }, [status, update])

  const resetCache = useCallback(async () => {
    await run('cache', async () => { const next = await post<OpenCodeZenStatusDto>('/cache/reset', {}); setStatus(next) })
  }, [run])

  const setContextDraft = useCallback((id: string, value: string) => {
    setContextDrafts(current => ({ ...current, [id]: value }))
  }, [])

  return useMemo(() => ({
    status, loading, busy, error, connection, keyValue, contextDrafts, savingModel,
    setKeyValue, setContextDraft, refresh, update, saveKey, removeKey, testConnection,
    refreshModels, setDefaultEffort, toggleModel, setAllModels, setModelGroup, saveContextWindow,
    resetContextWindow, resetAllContextWindows, resetCache,
  }), [status, loading, busy, error, connection, keyValue, contextDrafts, savingModel,
    setContextDraft, refresh, update, saveKey, removeKey, testConnection, refreshModels,
    setDefaultEffort, toggleModel, setAllModels, setModelGroup, saveContextWindow, resetContextWindow,
    resetAllContextWindows, resetCache])
}
