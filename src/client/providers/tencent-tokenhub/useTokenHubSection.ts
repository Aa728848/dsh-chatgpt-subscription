import { useCallback, useEffect, useState } from 'react'
import type {
  TokenHubCacheStatsDto,
  TokenHubConnectionDto,
  TokenHubImageDetail,
  TokenHubDeployment,
  TokenHubQuotaDto,
  TokenHubReasoningEffort,
  TokenHubSettingsUpdateDto,
  TokenHubStatusDto,
} from '../../../shared/tencent-tokenhub-contracts.ts'
import { contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { parsePositiveCapacity } from '../../common/format.ts'
import { nextGroupSelection } from '../../common/model-vendors.ts'
import { get, messageOf, post, request } from './api.ts'

export interface TokenHubSectionProps { onModelChange?: () => void }

/** A hit rate whose denominator is zero is unknown, not 0%. */
export function tokenhubCacheHitRatio(stats: TokenHubCacheStatsDto | null): number | null {
  if (stats === null) return null
  const denominator = stats.cacheReadTokens + stats.missedInputTokens + stats.cacheWriteTokens
  return Number.isFinite(denominator) && denominator > 0 ? stats.cacheReadTokens / denominator : null
}

/** The fullest window a deployment is on, or null when the deployment is not readable. */
export function tokenhubQuotaPeak(quota: TokenHubQuotaDto | null): number | null {
  if (quota === null || quota.windows.length === 0) return null
  return Math.max(...quota.windows.map(window => window.usedPercent))
}

export function useTokenHubSection({ onModelChange }: TokenHubSectionProps = {}) {
  const [status, setStatus] = useState<TokenHubStatusDto | null>(null)
  const [quota, setQuota] = useState<TokenHubQuotaDto | null>(null)
  const [quotaLoading, setQuotaLoading] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<TokenHubConnectionDto | null>(null)
  const [keyValue, setKeyValue] = useState('')
  const [secretId, setSecretId] = useState('')
  const [secretKey, setSecretKeySecret] = useState('')
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const adopt = useCallback((next: TokenHubStatusDto) => {
    setStatus(next)
    setContextDrafts(contextDraftsFor(next))
  }, [])
  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    try { adopt(await get<TokenHubStatusDto>('/status')) }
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
  const refreshQuota = useCallback(async () => {
    setQuotaLoading(true)
    try { setQuota(await get<TokenHubQuotaDto | null>('/quota')) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setQuotaLoading(false) }
  }, [])
  const update = useCallback(async (patch: TokenHubSettingsUpdateDto, label = 'settings') => {
    setBusy(label); setError(null)
    try {
      const next = await post<TokenHubStatusDto>('/settings', patch)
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
      const body: Record<string, string> = { apiKey }
      if (secretId.trim() !== '' || secretKey.trim() !== '') {
        body.secretId = secretId.trim()
        body.secretKey = secretKey.trim()
      }
      adopt(await request<TokenHubStatusDto>('/credentials', { method: 'PUT', body: JSON.stringify(body) }))
      setKeyValue(''); setSecretId(''); setSecretKeySecret(''); setConnection(null); onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [secretId, secretKey, adopt, keyValue, onModelChange])
  const saveSecretKey = useCallback(async () => {
    if (status?.authenticated !== true) { setError('先保存套餐 API Key，再单独保存 SecretKey。'); return }
    if (secretId.trim() === '' || secretKey.trim() === '') {
      setError('SecretKey ID 与 Secret 必须成对填写。'); return
    }
    setBusy('access-key'); setError(null)
    try {
      // The stored inference key is re-sent unread: the route writes the whole credential.
      adopt(await post<TokenHubStatusDto>('/secret-key', { secretId: secretId.trim(), secretKey: secretKey.trim() }))
      setSecretId(''); setSecretKeySecret('')
      await refreshQuota()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [secretId, secretKey, adopt, refreshQuota])
  const resetCache = useCallback(async () => {
    setBusy('cache'); setError(null)
    try { adopt(await post<TokenHubStatusDto>('/cache/reset', {})) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt])
  const removeKey = useCallback(async () => {
    setBusy('remove-key'); setError(null)
    try {
      adopt(await request<TokenHubStatusDto>('/credentials', { method: 'DELETE' }))
      setConnection(null); setQuota(null); onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [adopt, onModelChange])
  const testConnection = useCallback(async () => {
    setBusy('connection'); setError(null)
    try { setConnection(await post<TokenHubConnectionDto>('/connection', {})) }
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
    status, quota, quotaLoading, loading, busy, error, connection, keyValue,
    secretId, secretKey, contextDrafts, savingModel,
    setKeyValue, setSecretId, setSecretKeySecret,
    setContextDraft: (id: string, draft: string) => setContextDrafts(current => ({ ...current, [id]: draft })),
    loadStatus, refreshQuota, saveKey, saveSecretKey, resetCache, removeKey, testConnection, update,
    toggleModel, setAllModels, setModelGroup,
    saveContextWindow, resetContextWindow, resetAllContextWindows,
    setDefaultEffort: (defaultReasoningEffort: TokenHubReasoningEffort | null) => update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: TokenHubImageDetail) => update({ imageDetail }, 'vision'),
    setDeployment: (deployment: TokenHubDeployment) => update({ deployment }, 'deployment').then(() => refreshQuota()).catch(() => undefined),
  }
}
