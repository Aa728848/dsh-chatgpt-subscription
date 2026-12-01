import { useCallback, useEffect, useState } from 'react'
import type {
  QianfanCacheStatsDto,
  QianfanConnectionDto,
  QianfanDeploymentId,
  QianfanImageDetail,
  QianfanReasoningEffort,
  QianfanSettingsUpdateDto,
  QianfanStatusDto,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import { contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { parsePositiveCapacity } from '../../common/format.ts'
import { nextGroupSelection } from '../../common/model-vendors.ts'
import { get, messageOf, post, request } from './api.ts'

export interface QianfanSectionProps { onModelChange?: () => void }

/** A hit rate whose denominator is zero is unknown, not 0%. */
export function qianfanCacheHitRatio(stats: QianfanCacheStatsDto | null): number | null {
  if (stats === null) return null
  const denominator = stats.cacheReadTokens + stats.missedInputTokens + stats.cacheWriteTokens
  return Number.isFinite(denominator) && denominator > 0 ? stats.cacheReadTokens / denominator : null
}

export function useQianfanSection({ onModelChange }: QianfanSectionProps = {}) {
  const [status, setStatus] = useState<QianfanStatusDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<QianfanConnectionDto | null>(null)
  const [keyValue, setKeyValue] = useState('')
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const adopt = useCallback((next: QianfanStatusDto) => {
    setStatus(next)
    setContextDrafts(contextDraftsFor(next))
  }, [])
  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    try { adopt(await get<QianfanStatusDto>('/status')) }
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
  const update = useCallback(async (patch: QianfanSettingsUpdateDto, label = 'settings') => {
    setBusy(label); setError(null)
    try {
      const next = await post<QianfanStatusDto>('/settings', patch)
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
      adopt(await request<QianfanStatusDto>('/credentials', { method: 'PUT', body: JSON.stringify({ apiKey }) }))
      setKeyValue(''); setConnection(null); onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt, keyValue, onModelChange])
  const resetCache = useCallback(async () => {
    setBusy('cache'); setError(null)
    try { adopt(await post<QianfanStatusDto>('/cache/reset', {})) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt])
  const removeKey = useCallback(async () => {
    setBusy('remove-key'); setError(null)
    try {
      adopt(await request<QianfanStatusDto>('/credentials', { method: 'DELETE' }))
      setConnection(null); onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt, onModelChange])
  const testConnection = useCallback(async () => {
    setBusy('connection'); setError(null)
    try { setConnection(await post<QianfanConnectionDto>('/connection', {})) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [])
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
    const raw = contextDrafts[id] ?? ''
    const parsed = parsePositiveCapacity(raw)
    if (parsed === null) { setError('Invalid capacity: ' + raw); return }
    setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: parsed } }, 'context:' + id) }
    catch { /* update already exposed the error */ }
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
    setKeyValue,
    setContextDraft: (id: string, draft: string) => setContextDrafts(current => ({ ...current, [id]: draft })),
    loadStatus, saveKey, resetCache, removeKey, testConnection, update,
    toggleModel, setAllModels, setModelGroup,
    saveContextWindow, resetContextWindow, resetAllContextWindows,
    setDefaultEffort: (defaultReasoningEffort: QianfanReasoningEffort | null) => update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: QianfanImageDetail) => update({ imageDetail }, 'vision'),
    setDeployment: (deployment: QianfanDeploymentId) => update({ deployment }, 'deployment'),
  }
}
