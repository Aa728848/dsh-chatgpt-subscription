/** Shared state, polling, login flow, account-pool CRUD, model selection and context-window editors for OAuth account-pool lines. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { AccountRotationStrategy } from '../../shared/account-pool-contracts.ts'
import { accountPoolZh, type AccountPoolLabels } from './account-pool-labels.ts'
import { contextDraftsFor } from './ContextWindowEditor.tsx'
import { formatCapacity, parsePositiveCapacity } from './format.ts'
import { nextGroupSelection } from './model-vendors.ts'
import { createQuotaFollowUp, type QuotaFollowUp } from './quota-follow-up.ts'

const LOGIN_POLL_INTERVAL_MS = 2_000
const STATUS_POLL_INTERVAL_MS = 60_000

export type OAuthPoolAccountAction = 'set-primary' | 'delete' | 'clear-cooldown' | 'relogin'

export interface OAuthPoolStateBase<Status, Connection, AdoptResult> {
  status: Status | null
  loading: boolean
  busy: string | null
  error: string | null
  connection: Connection | null
  adoptResult: AdoptResult | null
  pasteValue: string
  pasteOpen: boolean
  contextDrafts: Record<string, string>
  savingModel: string | null
}

export interface OAuthPoolDerivedBase<Account, Model, Login, Quota> {
  accounts: Account[]
  models: Model[]
  contextModels: Model[]
  overrideCount: number
  login: Login | null
  quota: Quota | null
  authenticated: boolean
  poolLabels: AccountPoolLabels
}

export interface OAuthPoolActionsBase<Selector extends string> {
  login(target: Selector): Promise<void>
  cancelLogin(): Promise<void>
  submitPaste(): Promise<void>
  setPasteValue(value: string): void
  togglePaste(): void
  adopt(): Promise<void>
  clearAdoptResult(): void
  accountAction(action: OAuthPoolAccountAction, accountId: string): Promise<void>
  setStrategy(strategy: AccountRotationStrategy): Promise<void>
  toggleModel(modelId: string, enabled: boolean): void
  setAllModels(enabled: boolean): void
  saveContextWindow(modelId: string): Promise<void>
  resetContextWindow(modelId: string): Promise<void>
  resetAllContextWindows(): Promise<void>
  updateContextDraft(modelId: string, draft: string): void
  refreshQuota(): Promise<void>
  refreshCatalog(): Promise<void>
  testConnection(): Promise<void>
}

export interface OAuthPoolApi {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: object): Promise<T>
  messageOf(cause: unknown): string
}

export interface OAuthLoginFlowLike {
  status?: string
  authorizeUrl?: string
  error?: string
  loginId?: string
}

export interface OAuthPoolModelLike {
  id: string
  enabled: boolean
  defaultContextWindow: number
}

export interface OAuthPoolStatusLike<
  Model extends OAuthPoolModelLike = OAuthPoolModelLike,
  Login extends OAuthLoginFlowLike = OAuthLoginFlowLike,
  Quota = unknown,
> {
  authenticated?: boolean
  models: Model[]
  contextWindowOverrides: Record<string, number>
  login?: Login | null
  quota?: Quota | null
  quotaRefreshing?: boolean
}

export interface UseOAuthPoolSectionOptions<
  Status extends OAuthPoolStatusLike<Model, Login, Quota>,
  Model extends OAuthPoolModelLike,
  Login extends OAuthLoginFlowLike,
  Quota,
  Selector extends string,
> {
  api: OAuthPoolApi
  initialSelector: Selector
  readSelector: (status: Status) => Selector | undefined
  loginBody: (selector: Selector) => object
  pasteBody: (selector: Selector, trimmed: string) => object
  cancelBody?: (selector: Selector) => object
  adoptBody?: (selector: Selector) => object
  /** When true, clears `pasteValue` even if `/login/manual` rejects (for PAT/API-key inputs). */
  clearPasteOnError?: boolean
  /** Route used to persist `enabledModelIds` (defaults to `'/settings'`). */
  modelsPath?: string
  /** When false, skips the built-in `/login/status` poll so callers with custom flow states can own polling. */
  pollLogin?: boolean
  /** When true, context-window save/reset refreshes all drafts from the returned status and clears normalized overrides. */
  syncDraftsOnSettings?: boolean
  /** Optional side read fired alongside the initial status read and each visible poll tick. */
  onPollTick?: () => void
  onModelChange?: () => void
  onStatusLoaded?: (next: Status) => void
  messages: {
    loginError: string
    manualPasteEmpty: string
    invalidCapacity: string
  }
}

/** Looks up every key of `AccountPoolLabels` through a line's typed translator; missing keys stay a compile error. */
export function pickAccountPoolLabels(t: (key: keyof AccountPoolLabels) => string): AccountPoolLabels {
  const out = {} as Record<keyof AccountPoolLabels, string>
  for (const key of Object.keys(accountPoolZh) as (keyof AccountPoolLabels)[]) {
    out[key] = t(key)
  }
  return out
}

export function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Hit ratio = read / (read + missed); returns null when the denominator is 0 so the UI draws a placeholder instead of 0%. */
export function oauthCacheHitRatio(
  stats: { cacheReadTokens: number; missedInputTokens: number } | null,
): number | null {
  if (stats === null) return null
  const denominator = stats.cacheReadTokens + stats.missedInputTokens
  if (!Number.isFinite(denominator) || denominator <= 0) return null
  return stats.cacheReadTokens / denominator
}

export function useOAuthPoolSection<
  Status extends OAuthPoolStatusLike<Model, Login, Quota>,
  Model extends OAuthPoolModelLike,
  Login extends OAuthLoginFlowLike,
  Quota,
  Connection,
  AdoptResult extends { adopted: boolean },
  Selector extends string,
>(options: UseOAuthPoolSectionOptions<Status, Model, Login, Quota, Selector>) {
  const { api, onModelChange, messages } = options
  const optsRef = useRef(options)
  optsRef.current = options

  const [status, setStatus] = useState<Status | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<Connection | null>(null)
  const [adoptResult, setAdoptResult] = useState<AdoptResult | null>(null)
  const [pasteValue, setPasteValue] = useState('')
  const [pasteOpen, setPasteOpen] = useState(false)
  const [selector, setSelectorState] = useState<Selector>(options.initialSelector)
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)

  // Selector tracks host status until the user explicitly chooses one, so 60 s background refreshes do not overwrite it.
  const selectorTouched = useRef(false)
  const quotaFollowUp = useRef<QuotaFollowUp | undefined>(undefined)

  const adoptSnapshot = useCallback((next: Status) => {
    setStatus(next)
    setContextDrafts(contextDraftsFor(next))
  }, [])

  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    try {
      const next = await optsRef.current.api.get<Status>('/status')
      setStatus(next)
      setContextDrafts(contextDraftsFor(next))
      if (!selectorTouched.current) {
        const nextSelector = optsRef.current.readSelector(next)
        if (nextSelector !== undefined) setSelectorState(nextSelector)
      }
      quotaFollowUp.current ??= createQuotaFollowUp()
      quotaFollowUp.current.observe(next.quotaRefreshing === true, () => { void loadStatus(true) })
      optsRef.current.onStatusLoaded?.(next)
    } catch (cause) {
      if (!quiet) setError(optsRef.current.api.messageOf(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadStatus()
    optsRef.current.onPollTick?.()
    const refreshWhenVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void loadStatus(true)
        optsRef.current.onPollTick?.()
      }
    }
    document.addEventListener('visibilitychange', refreshWhenVisible)
    const timer = window.setInterval(refreshWhenVisible, STATUS_POLL_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      quotaFollowUp.current?.cancel()
    }
  }, [loadStatus])

  const loginStatus = status?.login?.status
  const loginErrorMessage = messages.loginError
  const pollLogin = options.pollLogin !== false
  useEffect(() => {
    if (!pollLogin || loginStatus !== 'pending') return
    let stopped = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const poll = await optsRef.current.api.get<Login>('/login/status')
          if (stopped) return
          if (poll.status === 'complete') {
            setPasteValue('')
            await loadStatus()
            onModelChange?.()
          } else if (poll.status === 'error') {
            setError(poll.error ?? loginErrorMessage)
          }
        } catch {
          // Transient poll failures stay pending and retry on the next tick.
        }
      })()
    }, LOGIN_POLL_INTERVAL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [pollLogin, loginStatus, loadStatus, onModelChange, loginErrorMessage])

  useEffect(() => {
    setPasteOpen(loginStatus === 'pending' || loginStatus === 'error')
  }, [loginStatus])

  const setSelector = useCallback((next: Selector) => {
    selectorTouched.current = true
    setSelectorState(next)
  }, [])

  const postStatus = async (
    busyLabel: string,
    path: string,
    body: object,
    notifyModelChange = false,
    syncDrafts = false,
  ): Promise<void> => {
    try {
      setBusy(busyLabel)
      setError(null)
      const next = await api.post<Status>(path, body)
      if (syncDrafts) adoptSnapshot(next)
      else setStatus(next)
      if (notifyModelChange) onModelChange?.()
    } catch (cause) {
      setError(api.messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const login = async (target: Selector): Promise<void> => {
    try {
      setBusy(`login:${target}`)
      setError(null)
      setConnection(null)
      setPasteValue('')
      const flow = await api.post<Login>('/login/start', optsRef.current.loginBody(target))
      await loadStatus(true)
      if (flow.authorizeUrl !== undefined && flow.authorizeUrl !== '') {
        try {
          window.open(flow.authorizeUrl, '_blank', 'noopener,noreferrer')
        } catch {
          // Hosts without window.open ignore this; the rendered authorize link remains clickable.
        }
      }
    } catch (cause) {
      setError(api.messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const cancelLogin = async (): Promise<void> => {
    try {
      setBusy('login:cancel')
      setError(null)
      const body = optsRef.current.cancelBody ? optsRef.current.cancelBody(selector) : {}
      await api.post<Login>('/login/cancel', body)
      await loadStatus(true)
    } catch (cause) {
      setError(api.messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const submitPaste = async (): Promise<void> => {
    const trimmed = pasteValue.trim()
    if (trimmed === '') {
      setError(messages.manualPasteEmpty)
      return
    }
    try {
      setBusy('login-manual')
      setError(null)
      setStatus(await api.post<Status>('/login/manual', optsRef.current.pasteBody(selector, trimmed)))
      setPasteValue('')
      onModelChange?.()
    } catch (cause) {
      setError(api.messageOf(cause))
    } finally {
      if (optsRef.current.clearPasteOnError) setPasteValue('')
      setBusy(null)
    }
  }

  const adopt = async (): Promise<void> => {
    try {
      setBusy('adopt')
      setError(null)
      const body = optsRef.current.adoptBody ? optsRef.current.adoptBody(selector) : {}
      const result = await api.post<AdoptResult>('/adopt', body)
      setAdoptResult(result)
      await loadStatus(true)
      if (result.adopted) onModelChange?.()
    } catch (cause) {
      setError(api.messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const accountAction = (action: OAuthPoolAccountAction, accountId: string): Promise<void> =>
    postStatus(`account:${action}:${accountId}`, '/accounts', { action, accountId }, true)

  const setStrategy = (strategy: AccountRotationStrategy): Promise<void> =>
    postStatus('strategy', '/accounts', { action: 'strategy', strategy })

  const applyEnabledModels = async (enabledModelIds: string[]): Promise<void> => {
    try {
      setError(null)
      const updated = await api.post<Status>(optsRef.current.modelsPath ?? '/settings', { enabledModelIds })
      setStatus(updated)
      setContextDrafts(contextDraftsFor(updated))
      onModelChange?.()
    } catch (cause) {
      setError(api.messageOf(cause))
    }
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
    if (parsed === null) {
      setError(messages.invalidCapacity.replace('{value}', raw))
      return
    }
    try {
      setSavingModel(modelId)
      setError(null)
      const updated = await api.post<Status>('/settings', { contextWindowOverrides: { [modelId]: parsed } })
      if (optsRef.current.syncDraftsOnSettings) adoptSnapshot(updated)
      else setStatus(updated)
      const draft = optsRef.current.syncDraftsOnSettings && updated.contextWindowOverrides[modelId] === undefined
        ? (contextDraftsFor(updated)[modelId] ?? '')
        : formatCapacity(parsed)
      setContextDrafts((previous) => ({ ...previous, [modelId]: draft }))
      onModelChange?.()
    } catch (cause) {
      setError(api.messageOf(cause))
    } finally {
      setSavingModel(null)
    }
  }

  const resetContextWindow = async (modelId: string): Promise<void> => {
    try {
      setSavingModel(modelId)
      setError(null)
      const updated = await api.post<Status>('/settings', { contextWindowOverrides: { [modelId]: null } })
      if (optsRef.current.syncDraftsOnSettings) adoptSnapshot(updated)
      else setStatus(updated)
      const model = updated.models.find((entry) => entry.id === modelId)
      if (model !== undefined) {
        setContextDrafts((previous) => ({ ...previous, [modelId]: formatCapacity(model.defaultContextWindow) }))
      }
      onModelChange?.()
    } catch (cause) {
      setError(api.messageOf(cause))
    } finally {
      setSavingModel(null)
    }
  }

  const resetAllContextWindows = async (): Promise<void> => {
    const ids = Object.keys(status?.contextWindowOverrides ?? {})
    if (ids.length === 0) return
    try {
      setError(null)
      const updated = await api.post<Status>('/settings', {
        contextWindowOverrides: Object.fromEntries(ids.map((id) => [id, null])),
      })
      setStatus(updated)
      setContextDrafts(contextDraftsFor(updated))
      onModelChange?.()
    } catch (cause) {
      setError(api.messageOf(cause))
    }
  }

  const refreshQuota = (): Promise<void> => postStatus('quota', '/quota', {})
  const refreshCatalog = (): Promise<void> => postStatus('catalog', '/catalog/refresh', {})

  const testConnection = async (): Promise<void> => {
    try {
      setBusy('connection')
      setError(null)
      setConnection(await api.post<Connection>('/connection/test', {}))
    } catch (cause) {
      setError(api.messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const models = status?.models ?? []
  const contextModels = models.filter((model) => model.enabled)

  return {
    state: {
      status,
      loading,
      busy,
      error,
      connection,
      adoptResult,
      pasteValue,
      pasteOpen,
      contextDrafts,
      savingModel,
    },
    selector,
    setSelector,
    setStatus,
    setBusy,
    setError,
    setConnection,
    loadStatus,
    adoptSnapshot,
    postStatus,
    derived: {
      models,
      contextModels,
      overrideCount: Object.keys(status?.contextWindowOverrides ?? {}).length,
      login: status?.login ?? null,
      quota: status?.quota ?? null,
      authenticated: status?.authenticated === true,
    },
    actions: {
      login,
      cancelLogin,
      submitPaste,
      setPasteValue,
      togglePaste: () => setPasteOpen((previous) => !previous),
      adopt,
      clearAdoptResult: () => setAdoptResult(null),
      accountAction,
      setStrategy,
      toggleModel,
      setAllModels,
      saveContextWindow,
      resetContextWindow,
      resetAllContextWindows,
      updateContextDraft: (modelId: string, draft: string) => {
        setContextDrafts((previous) => ({ ...previous, [modelId]: draft }))
      },
      refreshQuota,
      refreshCatalog,
      testConnection,
    },
    setModelGroup,
  }
}
