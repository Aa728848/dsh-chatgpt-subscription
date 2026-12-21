import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DiaConnectionDto,
  DiaLoginBeginDto,
  DiaLoginCompleteDto,
  DiaModelId,
  DiaReasoningEffort,
  DiaSettingsUpdateDto,
  DiaStatusDto,
} from '../../../shared/dia-contracts.ts'
import { contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { formatCapacity, parsePositiveCapacity } from '../../common/format.ts'
import { nextGroupSelection } from '../../common/model-vendors.ts'
import * as api from './api.ts'
import type { DiaLocaleKey } from './locales.ts'

export interface DiaSectionProps { onModelChange?: () => void }
export type DiaAction = 'status' | 'settings' | 'enabled' | 'models' | 'effort' | 'context' | 'login-begin' | 'login-complete' | 'logout' | 'quota' | 'connection'
export interface DiaNotice { key?: DiaLocaleKey; text?: string }
export interface DiaLoginCompleteResult { ok: boolean; message: string; status?: DiaStatusDto }

function enabledIds(status: DiaStatusDto | null): DiaModelId[] {
  return status === null ? [] : status.models.filter(model => model.enabled).map(model => model.id)
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const set = new Set(right)
  return left.every(id => set.has(id))
}

/** Owns the DIA card state; every mutation replaces local state with the host's answer. */
export function useDiaSection(options: DiaSectionProps = {}) {
  const [status, setStatus] = useState<DiaStatusDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<DiaAction | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [errorKey, setErrorKey] = useState<DiaLocaleKey | null>(null)
  const [notice, setNotice] = useState<DiaNotice | null>(null)
  const [modelDraft, setModelDraft] = useState<DiaModelId[] | null>(null)
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [email, setEmailState] = useState('')
  const [loginFlow, setLoginFlow] = useState<DiaLoginBeginDto | null>(null)
  const [loginInput, setLoginInput] = useState('')
  const [connection, setConnection] = useState<DiaConnectionDto | null>(null)
  const mounted = useRef(true)
  const optsRef = useRef(options)
  optsRef.current = options

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const accept = useCallback((next: DiaStatusDto) => {
    if (mounted.current) setStatus(next)
  }, [])

  const notifyChange = useCallback(() => {
    optsRef.current.onModelChange?.()
  }, [])

  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet && mounted.current) {
      setLoading(true)
      setError(null)
      setErrorKey(null)
    }
    try {
      const next = await api.get<DiaStatusDto>('/status')
      if (mounted.current) setStatus(next)
    } catch (cause) {
      if (mounted.current && !quiet) setError(api.messageOf(cause))
    } finally {
      if (mounted.current && !quiet) setLoading(false)
    }
  }, [])

  useEffect(() => { void loadStatus() }, [loadStatus])

  useEffect(() => {
    if (status === null) return
    setContextDrafts(contextDraftsFor({
      models: status.models.map(model => ({ id: model.id, defaultContextWindow: model.contextWindow })),
      contextWindowOverrides: status.contextWindowOverrides ?? {},
    }))
  }, [status])

  const run = useCallback(async <T,>(action: DiaAction, operation: () => Promise<T>): Promise<T | undefined> => {
    if (mounted.current) {
      setBusy(action)
      setError(null)
      setErrorKey(null)
      setNotice(null)
    }
    try {
      return await operation()
    } catch (cause) {
      if (mounted.current) setError(api.messageOf(cause))
      return undefined
    } finally {
      if (mounted.current) setBusy(null)
    }
  }, [])

  const failValidation = useCallback((key: DiaLocaleKey) => {
    setNotice(null)
    setError(null)
    setErrorKey(key)
  }, [])

  const savePatch = useCallback(async (
    patch: DiaSettingsUpdateDto,
    action: DiaAction,
    noticeKey: DiaLocaleKey,
  ): Promise<DiaStatusDto | undefined> => run(action, async () => {
    const next = await api.post<DiaStatusDto>('/settings', patch)
    accept(next)
    if (mounted.current) setNotice({ key: noticeKey })
    notifyChange()
    return next
  }), [run, accept, notifyChange])

  const serverIds = useMemo(() => enabledIds(status), [status])
  const selectedModelIds = modelDraft ?? serverIds
  const modelsDirty = modelDraft !== null && !sameIds(modelDraft, serverIds)

  const setEnabled = useCallback((enabled: boolean) => savePatch({ enabled }, 'enabled', 'enabledSaved'), [savePatch])

  const toggleModel = useCallback((id: string, enabled: boolean) => {
    if (status === null) return
    const model = status.models.find(item => item.id === id)
    if (model === undefined) return
    const current = modelDraft ?? enabledIds(status)
    setModelDraft(enabled
      ? (current.includes(model.id) ? current : [...current, model.id])
      : current.filter(item => item !== model.id))
  }, [status, modelDraft])

  const toggleAllModels = useCallback((enabled: boolean) => {
    if (status === null) return
    setModelDraft(enabled ? status.models.map(model => model.id) : [])
  }, [status])

  const toggleGroupModels = useCallback((ids: string[], enabled: boolean) => {
    if (status === null) return
    const allowed = status.models.map(model => model.id)
    const next = nextGroupSelection(modelDraft ?? enabledIds(status), ids, enabled)
    setModelDraft(next.filter((id): id is DiaModelId => allowed.includes(id as DiaModelId)))
  }, [status, modelDraft])

  const saveModels = useCallback(async () => {
    if (status === null) return
    const enabledModelIds = modelDraft ?? enabledIds(status)
    const next = await savePatch({ enabledModelIds }, 'models', 'savedModels')
    if (next !== undefined && mounted.current) setModelDraft(null)
  }, [status, modelDraft, savePatch])

  const setDefaultEffort = useCallback(async (effort: DiaReasoningEffort | null) => {
    await savePatch({ defaultReasoningEffort: effort }, 'effort', 'effortSaved')
  }, [savePatch])

  const setContextDraft = useCallback((id: string, draft: string) => {
    setContextDrafts(previous => ({ ...previous, [id]: draft }))
  }, [])

  const saveContextWindow = useCallback(async (id: string) => {
    const raw = contextDrafts[id] ?? ''
    const parsed = parsePositiveCapacity(raw)
    if (parsed === null) { failValidation('invalidCapacity'); return }
    await savePatch({ contextWindowOverrides: { [id]: parsed } }, 'context', 'contextSaved')
    if (mounted.current) setContextDrafts(previous => ({ ...previous, [id]: formatCapacity(parsed) }))
  }, [contextDrafts, savePatch, failValidation])

  const resetContextWindow = useCallback(async (id: string) => {
    const next = await savePatch({ contextWindowOverrides: { [id]: null } }, 'context', 'contextReset')
    const model = next?.models.find(candidate => candidate.id === id)
    if (model !== undefined && mounted.current) setContextDrafts(previous => ({ ...previous, [id]: formatCapacity(model.contextWindow) }))
  }, [savePatch])

  const resetAllContextWindows = useCallback(async () => {
    if (status === null) return
    const ids = Object.keys(status.contextWindowOverrides ?? {})
    if (ids.length === 0) return
    await savePatch({ contextWindowOverrides: Object.fromEntries(ids.map(id => [id, null])) }, 'context', 'contextResetAll')
  }, [status, savePatch])

  const refreshStatus = useCallback(async () => {
    await run('status', async () => {
      const next = await api.get<DiaStatusDto>('/status')
      accept(next)
      if (mounted.current) setNotice({ key: 'statusRefreshed' })
    })
  }, [run, accept])

  const refreshQuota = useCallback(async () => {
    await run('quota', async () => {
      const next = await api.post<DiaStatusDto>('/quota', {})
      accept(next)
      if (mounted.current && next.quota !== null && next.quota.error === undefined) setNotice({ key: 'quotaRefreshed' })
    })
  }, [run, accept])

  const setEmail = useCallback((value: string) => {
    setEmailState(value)
    setLoginFlow(current => current !== null && current.email !== value.trim() ? null : current)
  }, [])

  const beginLogin = useCallback(async () => {
    const address = email.trim()
    if (address === '') { failValidation('emailRequired'); return }
    await run('login-begin', async () => {
      const next = await api.post<DiaLoginBeginDto>('/login/begin', { email: address })
      if (mounted.current) {
        setEmailState(next.email)
        setLoginFlow(next)
        setLoginInput('')
      }
      return next
    })
  }, [email, run, failValidation])

  const completeLogin = useCallback(async () => {
    const address = (loginFlow?.email ?? email).trim()
    const input = loginInput.trim()
    if (address === '') { failValidation('emailRequired'); return }
    if (input === '') { failValidation('loginInputRequired'); return }
    await run('login-complete', async () => {
      const body: DiaLoginCompleteDto = { email: address, input, ...(loginFlow?.state ? { state: loginFlow.state } : {}) }
      const result = await api.post<DiaLoginCompleteResult>('/login/complete', body)
      if (!result.ok) {
        if (mounted.current) {
          if (result.message.trim() !== '') setError(result.message)
          else setErrorKey('loginFailed')
        }
        return
      }
      const next = result.status ?? await api.get<DiaStatusDto>('/status')
      if (mounted.current) {
        accept(next)
        setModelDraft(null)
        setLoginFlow(null)
        setLoginInput('')
        setNotice(result.message.trim() !== '' ? { text: result.message } : { key: 'loginComplete' })
        notifyChange()
      }
    })
  }, [email, loginFlow, loginInput, run, failValidation, accept, notifyChange])

  const logout = useCallback(async () => {
    await run('logout', async () => {
      await api.post<unknown>('/logout', {})
      const next = await api.get<DiaStatusDto>('/status')
      if (mounted.current) {
        accept(next)
        setModelDraft(null)
        setLoginFlow(null)
        setLoginInput('')
        setConnection(null)
        setNotice({ key: 'loggedOut' })
        notifyChange()
      }
    })
  }, [run, accept, notifyChange])

  const testConnection = useCallback(async () => {
    await run('connection', async () => {
      if (mounted.current) setConnection(null)
      const result = await api.post<DiaConnectionDto>('/connection/test', {})
      if (mounted.current) {
        setConnection(result)
        if (!result.ok) {
          if (result.message.trim() !== '') setError(result.message)
          else setErrorKey('connectionFailed')
          try { accept(await api.get<DiaStatusDto>('/status')) } catch { /* keep the original connection error visible */ }
        }
      }
    })
  }, [run])

  return {
    status,
    loading,
    busy,
    error,
    errorKey,
    notice,
    connection,
    email,
    setEmail,
    loginFlow,
    loginInput,
    setLoginInput,
    selectedModelIds,
    modelsDirty,
    contextDrafts,
    setContextDraft,
    saveContextWindow,
    resetContextWindow,
    resetAllContextWindows,
    setDefaultEffort,
    refreshStatus,
    refreshQuota,
    setEnabled,
    toggleModel,
    toggleAllModels,
    toggleGroupModels,
    saveModels,
    beginLogin,
    completeLogin,
    logout,
    testConnection,
  }
}

export type DiaSectionView = ReturnType<typeof useDiaSection>
