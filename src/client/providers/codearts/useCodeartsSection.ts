import { useCallback, useEffect, useState } from 'react'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type {
  CodeartsAccountSummaryDto,
  CodeartsConnectionDto,
  CodeartsLoginFlowStatus,
  CodeartsModelOption,
  CodeartsSettingsUpdateDto,
  CodeartsStatusDto,
} from '../../../shared/codearts-contracts.ts'
import type { AccountPoolLabels } from '../../common/AccountPoolSection.tsx'
import { contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { formatCapacity, parsePositiveCapacity } from '../../common/format.ts'
import { nextGroupSelection } from '../../common/model-vendors.ts'
import { get, messageOf, post } from './api.ts'
import { zh } from './locales.ts'

const LOGIN_POLL_INTERVAL_MS = 2_000
export type Translate = (key: keyof typeof zh) => string
export const fallbackTranslate: Translate = (key) => zh[key]

function accountPoolLabelsFor(t: Translate): AccountPoolLabels {
  return {
    accountPool: t('accountPool'),
    addAccount: t('addAccount'),
    accountCount: t('accountCount'),
    primaryAccount: t('primaryAccount'),
    activeAccount: t('activeAccount'),
    setPrimary: t('setPrimary'),
    deleteAccount: t('deleteAccount'),
    cooling: t('cooling'),
    cooldownLeft: t('cooldownLeft'),
    cooldownRemaining: t('cooldownRemaining'),
    cooldownRemainingSeconds: t('cooldownRemainingSeconds'),
    clearCooldown: t('clearCooldown'),
    needsRelogin: t('needsRelogin'),
    relogin: t('relogin'),
    rotationStrategy: t('rotationStrategy'),
    strategySequential: t('strategySequential'),
    strategyRoundRobin: t('strategyRoundRobin'),
    strategySticky: t('strategySticky'),
    noAccounts: t('noAccounts'),
    email: t('email'),
    expires: t('expires'),
    lastUsed: t('lastUsed'),
    accountId: t('accountId'),
    accountQuota: t('accountQuota'),
    quotaNone: t('quotaNone'),
    quotaSnapshot: t('quotaSnapshot'),
    quotaResets: t('quotaResets'),
    quotaExhausted: t('quotaExhausted'),
    quotaWindow: t('quotaWindow'),
    quotaUsed: t('quotaUsed'),
    quotaFactsScope: t('quotaFactsScope'),
    composerLabel: t('composerLabel'),
  }
}

export interface CodeartsSectionProps { onModelChange?: () => void }
export type CodeartsAccountAction = 'set-primary' | 'delete' | 'clear-cooldown' | 'relogin'

export interface CodeartsSectionView {
  state: {
    status: CodeartsStatusDto | null
    loading: boolean
    busy: string | null
    error: string | null
    connection: CodeartsConnectionDto | null
    callbackUrl: string
    contextDrafts: Record<string, string>
    savingModel: string | null
  }
  derived: {
    accounts: CodeartsAccountSummaryDto[]
    models: CodeartsModelOption[]
    contextModels: CodeartsModelOption[]
    overrideCount: number
    login: CodeartsLoginFlowStatus | null
    authenticated: boolean
    poolLabels: AccountPoolLabels
  }
  actions: {
    login(): Promise<void>
    cancelLogin(): Promise<void>
    setCallbackUrl(value: string): void
    submitCallback(): Promise<void>
    accountAction(action: CodeartsAccountAction, accountId: string): Promise<void>
    setStrategy(strategy: AccountRotationStrategy): Promise<void>
    toggleModel(modelId: string, enabled: boolean): void
    setAllModels(enabled: boolean): void
    setModelGroup(ids: string[], enabled: boolean): void
    saveContextWindow(modelId: string): Promise<void>
    resetContextWindow(modelId: string): Promise<void>
    resetAllContextWindows(): Promise<void>
    updateContextDraft(modelId: string, draft: string): void
    refreshQuota(): Promise<void>
    refreshCatalog(): Promise<void>
    testConnection(): Promise<void>
  }
}

function codeartsAccounts(status: CodeartsStatusDto | null): CodeartsAccountSummaryDto[] {
  return (status?.accounts ?? []).map((account) => account as CodeartsAccountSummaryDto)
}

export function useCodeartsSection({ onModelChange }: CodeartsSectionProps = {}): CodeartsSectionView {
  const t: Translate = fallbackTranslate
  const [status, setStatus] = useState<CodeartsStatusDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<CodeartsConnectionDto | null>(null)
  const [callbackUrl, setCallbackUrl] = useState('')
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)

  const adopt = useCallback((next: CodeartsStatusDto) => {
    setStatus(next)
    setContextDrafts(contextDraftsFor(next))
  }, [])

  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    try { adopt(await get<CodeartsStatusDto>('/status')) }
    catch (cause) { if (!quiet) setError(messageOf(cause)) }
    finally { setLoading(false) }
  }, [adopt])

  useEffect(() => {
    void loadStatus()
    const refreshWhenVisible = (): void => {
      if (document.visibilityState === 'visible') void loadStatus(true)
    }
    document.addEventListener('visibilitychange', refreshWhenVisible)
    const timer = window.setInterval(refreshWhenVisible, 60_000)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [loadStatus])

  const loginStatus = status?.login.status
  useEffect(() => {
    if (loginStatus !== 'pending') return
    let stopped = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const flow = await get<CodeartsLoginFlowStatus>('/login/status')
          if (stopped) return
          setStatus((previous) => previous === null ? previous : { ...previous, login: flow })
          if (flow.status === 'complete') {
            setCallbackUrl('')
            await loadStatus(true)
            onModelChange?.()
          }
        } catch {
          // A transient poll failure stays pending; the next tick retries.
        }
      })()
    }, LOGIN_POLL_INTERVAL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [loginStatus, loadStatus, onModelChange])

  const login = async (): Promise<void> => {
    try {
      setBusy('login:start')
      setError(null)
      setConnection(null)
      setCallbackUrl('')
      const flow = await post<CodeartsLoginFlowStatus>('/login/start', {})
      setStatus((previous) => previous === null ? previous : { ...previous, login: flow })
      await loadStatus(true)
      if (flow.authorizeUrl !== undefined && flow.authorizeUrl !== '') {
        try { window.open(flow.authorizeUrl, '_blank', 'noopener,noreferrer') } catch { /* the URL stays clickable */ }
      }
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }

  const cancelLogin = async (): Promise<void> => {
    try {
      setBusy('login:cancel')
      setError(null)
      const flow = await post<CodeartsLoginFlowStatus>('/login/cancel', {})
      setStatus((previous) => previous === null ? previous : { ...previous, login: flow })
      await loadStatus(true)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }

  const submitCallback = async (): Promise<void> => {
    const value = callbackUrl.trim()
    if (value === '') { setError(t('manualCallbackEmpty')); return }
    try {
      setBusy('login:callback')
      setError(null)
      const flow = await post<CodeartsLoginFlowStatus>('/login/callback', { callbackUrl: value })
      setStatus((previous) => previous === null ? previous : { ...previous, login: flow })
      setCallbackUrl('')
      if (flow.status === 'complete') {
        await loadStatus(true)
        onModelChange?.()
      }
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }

  const updateSettings = async (patch: CodeartsSettingsUpdateDto): Promise<CodeartsStatusDto> => {
    const next = await post<CodeartsStatusDto>('/settings', patch)
    adopt(next)
    return next
  }

  const accountAction = async (action: CodeartsAccountAction, accountId: string): Promise<void> => {
    try {
      setBusy(`account:${action}:${accountId}`)
      setError(null)
      adopt(await post<CodeartsStatusDto>('/accounts', { action, accountId }))
      onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }

  const setStrategy = async (strategy: AccountRotationStrategy): Promise<void> => {
    try {
      setBusy('strategy')
      setError(null)
      adopt(await post<CodeartsStatusDto>('/accounts', { action: 'strategy', strategy }))
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }

  const applyEnabledModels = async (enabledModelIds: string[]): Promise<void> => {
    try {
      setError(null)
      await updateSettings({ enabledModelIds })
      onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
  }

  const toggleModel = (modelId: string, enabled: boolean): void => {
    if (status === null) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    const next = enabled ? [...new Set([...current, modelId])] : current.filter((id) => id !== modelId)
    void applyEnabledModels(next)
  }

  const setAllModels = (enabled: boolean): void => {
    if (status === null || status.models.length === 0) return
    void applyEnabledModels(enabled ? status.models.map((model) => model.id) : [])
  }

  const setModelGroup = (ids: string[], enabled: boolean): void => {
    if (status === null || ids.length === 0) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    void applyEnabledModels(nextGroupSelection(current, ids, enabled))
  }

  const saveContextWindow = async (modelId: string): Promise<void> => {
    const raw = contextDrafts[modelId] ?? ''
    const parsed = parsePositiveCapacity(raw)
    if (parsed === null) { setError(t('invalidCapacity').replace('{value}', raw)); return }
    try {
      setSavingModel(modelId)
      setError(null)
      const next = await updateSettings({ contextWindowOverrides: { [modelId]: parsed } })
      setContextDrafts((previous) => ({ ...previous, [modelId]: formatCapacity(parsed) }))
      if (next.contextWindowOverrides[modelId] === undefined) {
        setContextDrafts((previous) => ({ ...previous, [modelId]: contextDraftsFor(next)[modelId] ?? '' }))
      }
      onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setSavingModel(null) }
  }

  const resetContextWindow = async (modelId: string): Promise<void> => {
    try {
      setSavingModel(modelId)
      setError(null)
      const next = await updateSettings({ contextWindowOverrides: { [modelId]: null } })
      const model = next.models.find((entry) => entry.id === modelId)
      if (model !== undefined) {
        setContextDrafts((previous) => ({ ...previous, [modelId]: formatCapacity(model.defaultContextWindow) }))
      }
      onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setSavingModel(null) }
  }

  const resetAllContextWindows = async (): Promise<void> => {
    const ids = Object.keys(status?.contextWindowOverrides ?? {})
    if (ids.length === 0) return
    try {
      setError(null)
      adopt(await post<CodeartsStatusDto>('/settings', {
        contextWindowOverrides: Object.fromEntries(ids.map((id) => [id, null])),
      }))
      onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
  }

  const refreshQuota = async (): Promise<void> => {
    try {
      setBusy('quota')
      setError(null)
      adopt(await post<CodeartsStatusDto>('/quota/refresh', {}))
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }

  const refreshCatalog = async (): Promise<void> => {
    try {
      setBusy('catalog')
      setError(null)
      adopt(await post<CodeartsStatusDto>('/catalog/refresh', {}))
      onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }

  const testConnection = async (): Promise<void> => {
    try {
      setBusy('connection')
      setError(null)
      setConnection(await post<CodeartsConnectionDto>('/connection/test', {}))
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }

  const models = status?.models ?? []
  return {
    state: { status, loading, busy, error, connection, callbackUrl, contextDrafts, savingModel },
    derived: {
      accounts: codeartsAccounts(status),
      models,
      contextModels: models.filter((model) => model.enabled),
      overrideCount: Object.keys(status?.contextWindowOverrides ?? {}).length,
      login: status?.login ?? null,
      authenticated: status?.authenticated === true,
      poolLabels: accountPoolLabelsFor(t),
    },
    actions: {
      login, cancelLogin, setCallbackUrl, submitCallback, accountAction, setStrategy,
      toggleModel, setAllModels, setModelGroup, saveContextWindow, resetContextWindow, resetAllContextWindows,
      updateContextDraft: (modelId: string, draft: string) => {
        setContextDrafts((previous) => ({ ...previous, [modelId]: draft }))
      },
      refreshQuota, refreshCatalog, testConnection,
    },
  }
}
