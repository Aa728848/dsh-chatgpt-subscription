/** The WorkBuddy card's state, effects and actions, exposed as `WorkBuddySectionView`. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type {
  WorkBuddyAccount,
  WorkBuddyAccountQuota,
  WorkBuddyAccountSummaryDto,
  WorkBuddyAutomationTaskSnapshot,
  WorkBuddyCheckinSettings,
  WorkBuddyFeatureSettings,
  WorkBuddyGuardrailsDto,
  WorkBuddyModelOption,
  WorkBuddyModelRule,
  WorkBuddyModelProtocol,
  WorkBuddyOutboundSetting,
  WorkBuddyReasoningEffort,
  WorkBuddyWebStatus,
} from '../../../shared/workbuddy-contracts.ts'
import { WORKBUDDY_REASONING_EFFORTS } from '../../../shared/workbuddy-contracts.ts'
import type { AccountProtocolMode, ProtocolMode } from '../../../shared/protocol-preference.ts'
import { accountPoolZh, type AccountPoolLabels } from '../../common/account-pool-labels.ts'
import { createLineApi } from '../../common/line-api.ts'
import { useLineDict } from '../../common/line-locale.ts'
import {
  openAuthUrl,
  useSubscriptionPoolSection,
  type SubscriptionPoolSectionProps,
} from '../../common/useSubscriptionPoolSection.ts'
import { NS_WORKBUDDY, zh } from './locales.ts'

const API = '/workbuddy/api'
const LOGIN_POLL_MS = 1500
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const api = createLineApi(API, 'WorkBuddy')

/** The seats the settings hub hands the card; both optional, so a bare render works. */
export interface WorkBuddySectionProps extends SubscriptionPoolSectionProps {}

function accountPoolLabels(t: typeof zh): AccountPoolLabels {
  return {
    ...accountPoolZh,
    noAccounts: t.noAccounts,
    // A WorkBuddy identity reads as a nickname, not an e-mail address.
    email: t.nickname,
  }
}

interface LoginPollStatus {
  status: 'idle' | 'pending' | 'complete' | 'error'
  region?: 'cn' | 'intl'
  authUrl?: string
  progress?: string
  accountId?: string
  error?: string
}

interface ConnectionPayload {
  connected: boolean
  account: WorkBuddyAccount | null
  latencyMs: number
  model: string
  checkedAt: number
}

/** One selectable default reasoning level, with the models that declare it. */
export interface ReasoningEffortChoice {
  value: WorkBuddyReasoningEffort
  /** Model names that accept this level, in catalog order. */
  models: string[]
}

/**
 * Reasoning levels offered by the global default control, derived from the union of levels
 * the account's catalog models actually declare rather than the full shipped enum.
 */
export function reasoningEffortChoices(models: WorkBuddyModelOption[]): ReasoningEffortChoice[] {
  const declared = new Map<string, string[]>()
  for (const model of models) {
    for (const effort of model.reasoningEfforts ?? []) {
      const names = declared.get(effort)
      if (names === undefined) declared.set(effort, [model.name])
      else names.push(model.name)
    }
  }
  return WORKBUDDY_REASONING_EFFORTS
    .filter((effort) => declared.has(effort))
    .map((effort) => ({ value: effort, models: declared.get(effort)! }))
}

/** Return the saved default effort when no model on this account accepts it (so it would be dropped). */
export function unsupportedReasoningEffort(
  configured: WorkBuddyReasoningEffort | null | undefined,
  models: WorkBuddyModelOption[],
): WorkBuddyReasoningEffort | null {
  if (configured === null || configured === undefined) return null
  const supported = models.some((model) => (model.reasoningEfforts ?? []).includes(configured))
  return supported ? null : configured
}

/** Defend against a response that omits the arrays the card renders. */
function normalizeStatus(data: WorkBuddyWebStatus): WorkBuddyWebStatus {
  return {
    ...data,
    models: Array.isArray(data?.models) ? data.models : [],
    contextWindowOverrides: data?.contextWindowOverrides ?? {},
    accounts: Array.isArray(data?.accounts) ? data.accounts : [],
    protocol: data?.protocol ?? 'auto',
    accountProtocols: data?.accountProtocols ?? {},
  }
}

export interface WorkBuddySectionView {
  state: {
    status: WorkBuddyWebStatus | null
    loading: boolean
    busy: string | null
    error: string | null
    connection: ConnectionPayload | null
    /** Line the host reports while a regional sign-in is being polled. */
    loginProgress: string | null
    contextDrafts: Record<string, string>
    savingModel: string | null
    taskSnapshot: WorkBuddyAutomationTaskSnapshot | null
    taskError: string | null
    taskLoading: boolean
  }
  derived: {
    poolAccounts: WorkBuddyAccountSummaryDto[]
    /** Levels this account's models declare, each with the models behind it. */
    effortChoices: ReasoningEffortChoice[]
    /** Every catalog model, enabled or not; the effort labels count them. */
    allModels: WorkBuddyModelOption[]
    /** A saved default no current model declares, when there is one. */
    strayEffort: WorkBuddyReasoningEffort | null
    contextModels: WorkBuddyModelOption[]
    overrideCount: number
    quota: WorkBuddyAccountQuota | null | undefined
    /** Whether a credential is signed in; every authenticated control reads it. */
    authenticated: boolean
    /** A failed status read with no fallback answer, distinct from "no credential found". */
    unreachable: boolean
    poolLabels: AccountPoolLabels
  }
  actions: {
    /** Start a regional sign-in; its flow is polled until it settles. */
    login(region: 'cn' | 'intl'): Promise<void>
    /** Re-read the credentials the host can find on this machine. */
    rescan(): Promise<void>
    /** Dispatch a pool or credential account action on the host route. */
    accountAction(action: string, accountId: string): Promise<void>
    /** Delete one plugin-owned credential, after the user confirms. */
    deleteAccount(accountId: string): Promise<void>
    setStrategy(strategy: AccountRotationStrategy): Promise<void>
    testConnection(): Promise<void>
    refreshQuota(): Promise<void>
    /** Run the daily check-in for every eligible account, now. */
    checkinNow(): Promise<void>
    /** Patch the check-in preference; omitted fields keep their stored value. */
    updateCheckin(checkin: Partial<WorkBuddyCheckinSettings>): Promise<void>
    toggleModel(modelId: string, enabled: boolean): Promise<void>
    setAllModels(enabled: boolean): Promise<void>
    setModelGroup(ids: string[], enabled: boolean): Promise<void>
    updateEffort(effort: WorkBuddyReasoningEffort | null): Promise<void>
    refreshCatalog(): Promise<void>
    saveContextWindow(modelId: string): Promise<void>
    resetContextWindow(modelId: string): Promise<void>
    resetAllContextWindows(): Promise<void>
    updateContextDraft(modelId: string, draft: string): void
    updateOutboundIdentity(setting: WorkBuddyOutboundSetting): Promise<void>
    /** Change the line-wide API protocol; `auto` follows each model's route. */
    updateProtocol(protocol: ProtocolMode<WorkBuddyModelProtocol>): Promise<void>
    /** Change one account's protocol override, or make it inherit or follow the model again. */
    updateAccountProtocol(accountId: string, protocol: AccountProtocolMode<WorkBuddyModelProtocol>): Promise<void>
    updateGuardrails(guardrails: Partial<WorkBuddyGuardrailsDto>): Promise<void>
    /** Patch the reward-automation and tool switches; omitted ones keep their value. */
    updateFeatures(features: Partial<WorkBuddyFeatureSettings>): Promise<void>
    /** Run today's reward automations for every account, now. */
    runAutomation(): Promise<void>
    loadTasks(force?: boolean): Promise<void>
    saveModelRule(rule: WorkBuddyModelRule): Promise<boolean>
    deleteModelRule(ruleId: string): Promise<void>
    updatePreferExpiringCredits(enabled: boolean): Promise<void>
    /** Store the desktop client's at-rest key so sealed credentials can be read. */
    saveAtRestKey(key: string): Promise<void>
    /** Forget that key; sealed accounts become unreadable again. */
    clearAtRestKey(): Promise<void>
  }
}

export function useWorkBuddySection({ onModelChange, loadModelDirectory }: WorkBuddySectionProps): WorkBuddySectionView {
  const t = useLineDict(NS_WORKBUDDY, zh)
  const base = useSubscriptionPoolSection<WorkBuddyWebStatus, ConnectionPayload, WorkBuddyModelOption>({
    api,
    onModelChange,
    loadModelDirectory,
    normalizeStatus,
    modelsPath: '/settings',
    modelBusy: (modelId) => `model:${modelId}`,
    allModelsBusy: 'models-all',
    invalidContextMessage: (raw) => `Invalid context capacity: ${raw}`,
    resetAllContextConfirm: t.contextWindowResetAllConfirm,
  })
  const { status, setBusy, setError, reportError, loadStatus, notifyChange, mutateStatus } = base

  const [loginProgress, setLoginProgress] = useState<string | null>(null)
  const [taskSnapshot, setTaskSnapshot] = useState<WorkBuddyAutomationTaskSnapshot | null>(null)
  const [taskError, setTaskError] = useState<string | null>(null)
  const [taskLoading, setTaskLoading] = useState(false)
  const loginIntervalRef = useRef<number | null>(null)
  const loginTimeoutRef = useRef<number | null>(null)

  const clearLoginTimers = useCallback(() => {
    if (loginIntervalRef.current !== null) window.clearInterval(loginIntervalRef.current)
    if (loginTimeoutRef.current !== null) window.clearTimeout(loginTimeoutRef.current)
    loginIntervalRef.current = null
    loginTimeoutRef.current = null
  }, [])

  const finishLoginPoll = useCallback(() => {
    clearLoginTimers()
    setBusy(null)
    setLoginProgress(null)
  }, [clearLoginTimers, setBusy])

  useEffect(() => clearLoginTimers, [clearLoginTimers])

  const effortChoices = useMemo(
    () => reasoningEffortChoices(status?.models ?? []),
    [status?.models],
  )
  const allModels = status?.models ?? []
  const poolAccounts = useMemo<WorkBuddyAccountSummaryDto[]>(
    () => (Array.isArray(status?.accounts) ? status.accounts : []),
    [status?.accounts],
  )
  const strayEffort = unsupportedReasoningEffort(status?.defaultReasoningEffort, allModels)

  useEffect(() => {
    if (status?.automation?.tasks !== undefined) setTaskSnapshot(status.automation.tasks)
  }, [status?.automation?.tasks])

  const loadTasks = useCallback(async (force = false) => {
    setTaskLoading(true)
    setTaskError(null)
    try {
      const value = await api.request<WorkBuddyAutomationTaskSnapshot>(
        force ? '/automation/tasks/refresh' : '/automation/tasks',
        force ? { method: 'POST' } : undefined,
      )
      setTaskSnapshot(value)
    } catch (error) {
      setTaskError(error instanceof Error ? error.message : String(error))
    } finally {
      setTaskLoading(false)
    }
  }, [])

  const login = async (region: 'cn' | 'intl') => {
    try {
      setBusy(`login:${region}`)
      setError(null)
      setLoginProgress(t.loginWaiting)
      const flow = await api.request<LoginPollStatus>('/accounts/login', {
        method: 'POST',
        body: JSON.stringify({ region }),
      })
      // Open once from the start response so polling ticks never stack extra tabs.
      openAuthUrl(flow.authUrl)
      clearLoginTimers()
      loginIntervalRef.current = window.setInterval(() => {
        void (async () => {
          try {
            const poll = await api.request<LoginPollStatus>('/accounts/login/status')
            if (poll.progress) setLoginProgress(poll.progress)
            if (poll.status === 'complete') {
              finishLoginPoll()
              if (poll.accountId) {
                await api.request<WorkBuddyWebStatus>('/settings', {
                  method: 'POST',
                  body: JSON.stringify({ selectedAccountId: poll.accountId }),
                })
              }
              await loadStatus()
              notifyChange()
            } else if (poll.status === 'error') {
              finishLoginPoll()
              setError(poll.error || t.loginFailed)
            }
          } catch {
            // Transient polling failure; the next interval retries.
          }
        })()
      }, LOGIN_POLL_MS)
      loginTimeoutRef.current = window.setTimeout(finishLoginPoll, LOGIN_TIMEOUT_MS)
    } catch (err) {
      setBusy(null)
      setLoginProgress(null)
      reportError(err)
    }
  }

  const accountAction = async (action: string, accountId: string) => {
    await mutateStatus('/accounts/action', {
      busy: `${action}:${accountId}`,
      body: { action, accountId },
      notify: true,
    })
  }

  const deleteAccount = async (accountId: string) => {
    if (!window.confirm(t.deleteConfirm)) return
    await accountAction('delete', accountId)
  }

  return {
    state: {
      status,
      loading: base.loading,
      busy: base.busy,
      error: base.error,
      connection: base.connection,
      loginProgress,
      contextDrafts: base.contextDrafts,
      savingModel: base.savingModel,
      taskSnapshot,
      taskError,
      taskLoading,
    },
    derived: {
      poolAccounts,
      effortChoices,
      allModels,
      strayEffort,
      contextModels: base.contextModels,
      overrideCount: base.overrideCount,
      quota: status?.quota,
      authenticated: status?.authenticated === true,
      unreachable: base.unreachable,
      poolLabels: accountPoolLabels(t),
    },
    actions: {
      login,
      rescan: async () => { await mutateStatus('/rescan', { busy: 'rescan', notify: true }) },
      accountAction,
      deleteAccount,
      setStrategy: async (strategy) => {
        await mutateStatus('/accounts/strategy', { busy: 'strategy', body: { strategy } })
      },
      testConnection: base.testConnection,
      refreshQuota: base.refreshQuota,
      checkinNow: async () => { await mutateStatus('/checkin/now', { busy: 'checkin' }) },
      updateCheckin: async (checkin) => {
        await mutateStatus('/settings', { busy: 'checkin', body: { checkin } })
      },
      toggleModel: base.toggleModel,
      setAllModels: base.setAllModels,
      setModelGroup: base.setModelGroup,
      updateEffort: async (effort) => {
        await mutateStatus('/settings', {
          busy: 'effort',
          body: { defaultReasoningEffort: effort },
          notify: true,
        })
      },
      refreshCatalog: base.refreshCatalog,
      saveContextWindow: base.saveContextWindow,
      resetContextWindow: base.resetContextWindow,
      resetAllContextWindows: base.resetAllContextWindows,
      updateContextDraft: base.updateContextDraft,
      updateOutboundIdentity: async (outboundIdentity) => {
        await mutateStatus('/settings', { busy: 'outbound', body: { outboundIdentity } })
      },
      updateProtocol: async (protocol) => {
        await mutateStatus('/settings', { busy: 'protocol', body: { protocol } })
      },
      updateAccountProtocol: async (accountId, protocol) => {
        await mutateStatus('/settings', { busy: `protocol:${accountId}`, body: { accountProtocols: { [accountId]: protocol } } })
      },
      updateGuardrails: async (guardrails) => {
        await mutateStatus('/settings', { busy: 'guardrails', body: { guardrails } })
      },
      updateFeatures: async (features) => {
        await mutateStatus('/settings', { busy: 'features', body: { features } })
      },
      runAutomation: async () => { await mutateStatus('/automation/now', { busy: 'automation' }) },
      loadTasks,
      saveModelRule: async (rule) => {
        const current = status?.modelRules ?? []
        const modelRules = [...current.filter((candidate) => candidate.id !== rule.id), rule]
        const updated = await mutateStatus('/settings', { busy: 'model-rules', body: { modelRules } })
        return updated !== null
      },
      deleteModelRule: async (ruleId) => {
        const modelRules = (status?.modelRules ?? []).filter((candidate) => candidate.id !== ruleId)
        await mutateStatus('/settings', { busy: 'model-rules', body: { modelRules } })
      },
      updatePreferExpiringCredits: async (preferExpiringCredits) => {
        await mutateStatus('/settings', { busy: 'expiring-credits', body: { preferExpiringCredits } })
      },
      saveAtRestKey: async (key) => {
        await mutateStatus('/at-rest-key', { busy: 'atrest', body: { key } })
      },
      clearAtRestKey: async () => {
        await mutateStatus('/at-rest-key', { busy: 'atrest', method: 'DELETE' })
      },
    },
  }
}
