/** The Claude card's state, effects and actions, exposed as `ClaudeSectionView`. */
import { useEffect, useState } from 'react'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type {
  ClaudeAccountQuota,
  ClaudeAccountSummaryDto,
  ClaudeCacheTtl,
  ClaudeConnectionDto,
  ClaudeLoginFlowDto,
  ClaudeModelOption,
  ClaudeQuotaWindow,
  ClaudeReasoningEffort,
  ClaudeWebStatus,
} from '../../../shared/claude-contracts.ts'
import { formatCapacity, parsePositiveCapacity } from '../../common/format.ts'
import { createLineApi } from '../../common/line-api.ts'
import { useLineDict } from '../../common/line-locale.ts'
import {
  openAuthUrl,
  useSubscriptionPoolSection,
  type SubscriptionPoolSectionProps,
} from '../../common/useSubscriptionPoolSection.ts'
import { NS_CLAUDE, zh } from './locales.ts'

const API = '/claude/api'
const api = createLineApi(API, 'Claude')

/** Pending sign-in poll cadence; the plugin uses polling instead of SSE so stalled flows stay visible. */
const LOGIN_POLL_MS = 2000

/** The seats the settings hub hands the card; both optional, so a bare render works. */
export interface ClaudeSectionProps extends SubscriptionPoolSectionProps {}

export interface ClaudeSectionView {
  state: {
    status: ClaudeWebStatus | null
    loading: boolean
    busy: string | null
    error: string | null
    flow: ClaudeLoginFlowDto | null
    connection: ClaudeConnectionDto | null
    pasteValue: string
    contextDrafts: Record<string, string>
    savingModel: string | null
    maxTokensDrafts: Record<string, string>
  }
  derived: {
    accounts: ClaudeAccountSummaryDto[]
    hasAdopted: boolean
    contextModels: ClaudeModelOption[]
    overrideCount: number
    maxTokensOverrideCount: number
    quota: ClaudeAccountQuota | null | undefined
    windows: ClaudeQuotaWindow[]
    poolLabels: typeof zh
  }
  actions: {
    /** Start a sign-in; opens the authorize page when the flow carries one. */
    login(): Promise<void>
    cancelLogin(): Promise<void>
    submitPaste(): Promise<void>
    /** Add the local Claude Code sign-in as a snapshot. */
    adopt(): Promise<void>
    /** Forget every imported snapshot, or one of them. */
    stopImporting(accountId?: string): Promise<void>
    accountAction(
      action: 'set-primary' | 'delete' | 'clear-cooldown',
      accountId: string,
    ): Promise<void>
    setStrategy(strategy: AccountRotationStrategy): Promise<void>
    /** Re-authorize ONE account; the returned flow drives the polling loop. */
    relogin(accountId: string): void
    refreshQuota(): Promise<void>
    refreshCatalog(): Promise<void>
    testConnection(): Promise<void>
    toggleModel(modelId: string, checked: boolean): void
    setAllModels(selectAll: boolean): void
    updateEffort(effort: ClaudeReasoningEffort | null): Promise<void>
    updateCacheTtl(ttl: ClaudeCacheTtl | null): Promise<void>
    updateSubagentCacheTtl(ttl: ClaudeCacheTtl | null): Promise<void>
    updateFastMode(checked: boolean): Promise<void>
    updateCacheKeepalive(checked: boolean): Promise<void>
    updateAutoCompactSubagents(checked: boolean): Promise<void>
    updateAutoCompactAfterTasks(checked: boolean): Promise<void>
    saveContextWindow(modelId: string): Promise<void>
    resetContextWindow(modelId: string): Promise<void>
    resetAllContextWindows(): Promise<void>
    updateMaxTokensDraft(modelId: string, draft: string): void
    saveMaxTokens(modelId: string): Promise<void>
    resetMaxTokens(modelId: string): Promise<void>
    resetAllMaxTokens(): Promise<void>
    updateContextDraft(modelId: string, draft: string): void
    setPasteValue(value: string): void
  }
}

export function useClaudeSection({ onModelChange, loadModelDirectory }: ClaudeSectionProps): ClaudeSectionView {
  const t = useLineDict(NS_CLAUDE, zh)
  const base = useSubscriptionPoolSection<ClaudeWebStatus, ClaudeConnectionDto, ClaudeModelOption>({
    api,
    onModelChange,
    loadModelDirectory,
    modelsPath: '/models',
    clearErrorOnModelChange: false,
    skipEmptySelectAll: true,
    clearConnectionBeforeTest: true,
    // Connection probe exercises the live account, so follow it with a quiet quota reload.
    reloadStatusAfterTest: true,
    reloadStatusOnQuotaError: true,
    invalidContextMessage: (raw) => t.contextWindowInvalid.replace('{value}', raw),
    resetAllContextConfirm: t.contextWindowResetAllConfirm,
  })
  const { status, loadStatus, notifyChange, reportError, setError, runBusy, mutateStatus } = base

  const [flow, setFlow] = useState<ClaudeLoginFlowDto | null>(null)
  const [pasteValue, setPasteValue] = useState('')
  const [maxTokensDrafts, setMaxTokensDrafts] = useState<Record<string, string>>({})

  // Reset drafts only when a saved override or catalog default actually changes.
  const maxTokensKey = JSON.stringify([
    status?.maxTokensOverrides ?? {},
    (status?.models ?? []).map((model) => [model.id, model.defaultMaxTokens]),
  ])
  useEffect(() => {
    const [overrides, defaults] = JSON.parse(maxTokensKey) as [Record<string, number>, [string, number][]]
    setMaxTokensDrafts(Object.fromEntries(defaults.map(([id, fallback]) => [id, formatCapacity(overrides[id] ?? fallback)])))
  }, [maxTokensKey])

  // Drive every sign-in entry point (fresh login or per-account relogin) through one poll loop.
  useEffect(() => {
    // Keep polling through `exchanging` so the card cannot stall after the host finishes token exchange.
    if (flow?.status !== 'pending' && flow?.status !== 'exchanging') return
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const poll = await api.request<ClaudeLoginFlowDto>('/login/status')
          setFlow(poll)
          if (poll.status === 'complete') {
            setPasteValue('')
            await loadStatus()
            notifyChange()
          } else if (poll.status === 'error') {
            setError(poll.error || t.loginFailed)
          }
        } catch {
          // Transient poll failure; the next tick retries.
        }
      })()
    }, LOGIN_POLL_MS)
    return () => window.clearInterval(timer)
  }, [flow?.status, loadStatus, notifyChange, setError, t.loginFailed])

  const startLogin = (busyKey: string, body: Record<string, string>) => runBusy(busyKey, async () => {
    setPasteValue('')
    const next = await api.request<ClaudeLoginFlowDto>('/login', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    setFlow(next)
    openAuthUrl(next.authUrl)
  })

  const login = () => startLogin('login', {})

  /** Re-authorize one account in place, preserving its alias and rotation slot. */
  const relogin = (accountId: string): void => {
    void startLogin(`relogin-${accountId}`, { accountId })
  }

  const cancelLogin = async () => {
    try {
      setFlow(await api.request<ClaudeLoginFlowDto>('/login/cancel', { method: 'POST' }))
    } catch (err) {
      reportError(err)
    }
  }

  const submitPaste = async () => {
    if (pasteValue.trim() === '') return
    await mutateStatus('/login/input', {
      busy: 'login-input',
      body: { input: pasteValue },
      syncDrafts: true,
      notify: true,
      onSuccess: () => {
        setFlow({ status: 'idle' })
        setPasteValue('')
      },
    })
  }

  const adopt = async () => {
    await mutateStatus('/adopt', { busy: 'adopt', syncDrafts: true, notify: true })
  }

  /** Forget every imported snapshot, or one of them; Claude Code's own file stays untouched. */
  const stopImporting = async (accountId?: string) => {
    await mutateStatus('/adopt/disable', {
      busy: accountId === undefined ? 'adopt-disable' : `adopt-disable-${accountId}`,
      body: accountId === undefined ? {} : { accountId },
      notify: true,
    })
  }

  const accountAction = async (
    action: 'set-primary' | 'delete' | 'clear-cooldown',
    accountId: string,
  ) => {
    await mutateStatus('/accounts', {
      busy: `${action}-${accountId}`,
      body: { action, accountId },
      notify: true,
    })
  }

  const setStrategy = async (strategy: AccountRotationStrategy) => {
    await mutateStatus('/accounts', {
      busy: 'strategy',
      body: { action: 'strategy', strategy },
    })
  }

  const patchSetting = async (body: Record<string, unknown>) => {
    await mutateStatus('/settings', { body, clearError: false, notify: true })
  }

  const postMaxTokens = async (patch: Record<string, number | null>, modelId: string | null) => {
    await mutateStatus('/settings', {
      ...(modelId === null ? { busy: 'maxTokens' } : { savingModel: modelId }),
      body: { maxTokensOverrides: patch },
      notify: true,
    })
  }

  const saveMaxTokens = async (modelId: string) => {
    const raw = maxTokensDrafts[modelId] || ''
    const parsed = parsePositiveCapacity(raw)
    if (parsed === null) {
      setError(t.maxTokensInvalid.replace('{value}', raw))
      return
    }
    await postMaxTokens({ [modelId]: parsed }, modelId)
  }

  /** `null` restores the model's own limit; the host deletes the saved value. */
  const resetMaxTokens = (modelId: string) => postMaxTokens({ [modelId]: null }, modelId)

  const resetAllMaxTokens = async () => {
    const models = Object.keys(status?.maxTokensOverrides ?? {})
    if (models.length === 0) return
    if (typeof window !== 'undefined' && !window.confirm(t.maxTokensResetAllConfirm)) return
    await postMaxTokens(Object.fromEntries(models.map((model) => [model, null])), null)
  }

  const updateMaxTokensDraft = (modelId: string, draft: string): void => {
    setMaxTokensDrafts((prev) => ({ ...prev, [modelId]: draft }))
  }

  const accounts = (status?.accounts ?? []) as ClaudeAccountSummaryDto[]
  const quota = status?.quota

  return {
    state: {
      status,
      loading: base.loading,
      busy: base.busy,
      error: base.error,
      flow,
      connection: base.connection,
      pasteValue,
      contextDrafts: base.contextDrafts,
      maxTokensDrafts,
      savingModel: base.savingModel,
    },
    derived: {
      accounts,
      hasAdopted: accounts.some((account) => account.adopted === true || account.removable === false),
      contextModels: base.contextModels,
      overrideCount: base.overrideCount,
      maxTokensOverrideCount: Object.keys(status?.maxTokensOverrides ?? {}).length,
      quota,
      windows: quota?.windows ?? [],
      poolLabels: t,
    },
    actions: {
      login,
      cancelLogin,
      submitPaste,
      adopt,
      stopImporting,
      accountAction,
      setStrategy,
      relogin,
      refreshQuota: base.refreshQuota,
      refreshCatalog: base.refreshCatalog,
      testConnection: base.testConnection,
      toggleModel: (modelId, checked) => { void base.toggleModel(modelId, checked) },
      setAllModels: (selectAll) => { void base.setAllModels(selectAll) },
      updateEffort: (effort) => patchSetting({ defaultReasoningEffort: effort }),
      updateCacheTtl: (ttl) => patchSetting({ cacheTtl: ttl }),
      updateSubagentCacheTtl: (ttl) => patchSetting({ subagentCacheTtl: ttl }),
      updateFastMode: (checked) => patchSetting({ fastMode: checked }),
      updateCacheKeepalive: (checked) => patchSetting({ cacheKeepalive: checked }),
      updateAutoCompactSubagents: (checked) => patchSetting({ autoCompactSubagents: checked }),
      updateAutoCompactAfterTasks: (checked) => patchSetting({ autoCompactAfterTasks: checked }),
      saveContextWindow: base.saveContextWindow,
      resetContextWindow: base.resetContextWindow,
      resetAllContextWindows: base.resetAllContextWindows,
      updateMaxTokensDraft,
      saveMaxTokens,
      resetMaxTokens,
      resetAllMaxTokens,
      updateContextDraft: base.updateContextDraft,
      setPasteValue,
    },
  }
}
