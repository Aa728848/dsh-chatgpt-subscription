/** MiniMax Code settings card state, effects and actions, built atop `useOAuthPoolSection`. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { AccountPoolStatusDto, AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type {
  MinimaxCodeAccount,
  MinimaxCodeModelOption,
  MinimaxCodeQuota,
  MinimaxCodeReasoningEffort,
  MinimaxCodeResetCardsDto,
  MinimaxCodeResetOutcome,
  MinimaxCodeWebLogin,
  MinimaxCodeWebStatus,
} from '../../../shared/minimax-code-contracts.ts'
import type { AccountPoolLabels } from '../../common/AccountPoolSection.tsx'
import {
  pickAccountPoolLabels,
  useOAuthPoolSection,
  type OAuthLoginFlowLike,
  type OAuthPoolAccountAction,
} from '../../common/useOAuthPoolSection.ts'
import * as api from './api.ts'
import { fetchResetCards, get, messageOf, post, useResetCard } from './api.ts'
import { zh } from './locales.ts'

/** The pool slice the status card renders, absent when the line has no pool. */
export type MinimaxCodePoolStatus = Pick<AccountPoolStatusDto, 'accounts' | 'rotationStrategy'> & {
  activeAccountId?: string
}

export type Translate = (key: keyof typeof zh) => string
export const fallbackTranslate: Translate = (key) => zh[key]

/** Defensively normalizes a reset-card panel response so missing fields never crash rendering. */
export function normalizeResetCards(value: MinimaxCodeResetCardsDto | null | undefined): MinimaxCodeResetCardsDto {
  return {
    cards: Array.isArray(value?.cards) ? value.cards : [],
    flows: Array.isArray(value?.flows) ? value.flows : [],
    fetchedAtMs: typeof value?.fetchedAtMs === 'number' && Number.isFinite(value.fetchedAtMs) ? value.fetchedAtMs : 0,
  }
}

/** User-facing notice for each reset-card spend outcome; uncertain outcomes tell the user to retry the same card. */
export function resetOutcomeNotice(outcome: MinimaxCodeResetOutcome, t: Translate): string {
  switch (outcome) {
    case 'SUCCESS': return t('resetOutcomeSuccess')
    case 'REPLAYED': return t('resetOutcomeReplayed')
    case 'LOCK_BUSY':
    case 'RETRYABLE_FAIL': return t('resetOutcomeUncertain')
    case 'EXPIRED': return t('resetOutcomeExpired')
    case 'NOT_FOUND': return t('resetOutcomeNotFound')
  }
}

/** False for uncertain outcomes so the row stays available for idempotent retry. */
export function outcomeIsDecided(outcome: MinimaxCodeResetOutcome): boolean {
  return outcome !== 'LOCK_BUSY' && outcome !== 'RETRYABLE_FAIL'
}

const LOGIN_POLL_INTERVAL_MS = 2_000
const NOOP_BODY = (): object => ({})

interface LoginPollResult { status: 'pending' | 'authenticated' | 'expired' | 'denied'; account?: MinimaxCodeAccount }
interface LoginStartResult { ok?: boolean; login?: MinimaxCodeWebLogin }
interface ConnectionTestResult { ok?: boolean; model?: string; error?: string }

export interface MinimaxCodeSectionProps { onModelChange?: () => void }

export interface MinimaxCodeSectionView {
  state: {
    status: MinimaxCodeWebStatus | null
    loading: boolean
    busy: string | null
    error: string | null
    flow: MinimaxCodeWebLogin | null
    copied: boolean
    connectionNotice: string | null
    contextDrafts: Record<string, string>
    savingModel: string | null
    pool: MinimaxCodePoolStatus | undefined
    resetCards: MinimaxCodeResetCardsDto | null
    resetNotice: string | null
    selectedResetCardId: string | null
  }
  derived: {
    authenticated: boolean
    account: MinimaxCodeAccount | undefined
    quota: MinimaxCodeQuota | undefined
    models: MinimaxCodeModelOption[]
    contextModels: MinimaxCodeModelOption[]
    overrideCount: number
    resetCardList: MinimaxCodeResetCardsDto['cards']
    resetCardFlows: MinimaxCodeResetCardsDto['flows']
    poolLabels: AccountPoolLabels
  }
  actions: {
    login(): Promise<void>
    cancelLogin(): Promise<void>
    copyCode(): Promise<void>
    logout(): Promise<void>
    poolAction(action: OAuthPoolAccountAction, accountId: string): Promise<void>
    setStrategy(strategy: AccountRotationStrategy): Promise<void>
    toggleModel(modelId: string, checked: boolean): void
    setAllModels(selectAll: boolean): void
    setCheckinEnabled(enabled: boolean): Promise<void>
    setImageToolsEnabled(enabled: boolean): Promise<void>
    runCheckinNow(): Promise<void>
    updateEffort(effort: MinimaxCodeReasoningEffort | null): Promise<void>
    saveContextWindow(modelId: string): Promise<void>
    resetContextWindow(modelId: string): Promise<void>
    resetAllContextWindows(): Promise<void>
    refreshQuota(): Promise<void>
    refreshResetCards(): Promise<void>
    selectResetCard(cardId: string | null): void
    useResetCard(cardId: string): Promise<void>
    testConnection(): Promise<void>
    updateContextDraft(modelId: string, draft: string): void
  }
}

export function useMinimaxCodeSection({ onModelChange }: MinimaxCodeSectionProps): MinimaxCodeSectionView {
  const t: Translate = fallbackTranslate
  const [flow, setFlow] = useState<MinimaxCodeWebLogin | null>(null)
  const [copied, setCopied] = useState(false)
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null)
  const [pool, setPool] = useState<MinimaxCodePoolStatus | undefined>(undefined)
  const [resetCards, setResetCards] = useState<MinimaxCodeResetCardsDto | null>(null)
  const [resetNotice, setResetNotice] = useState<string | null>(null)
  const [selectedResetCardId, setSelectedResetCardId] = useState<string | null>(null)

  const loadPool = useCallback(async (): Promise<void> => {
    try { setPool(await get<MinimaxCodePoolStatus>('/accounts')) }
    catch { setPool(undefined) }
  }, [])

  const shared = useOAuthPoolSection<
    MinimaxCodeWebStatus, MinimaxCodeModelOption, OAuthLoginFlowLike, MinimaxCodeQuota,
    ConnectionTestResult, { adopted: boolean }, 'default'
  >({
    api,
    initialSelector: 'default',
    readSelector: () => undefined,
    loginBody: NOOP_BODY,
    pasteBody: NOOP_BODY,
    modelsPath: '/models',
    onPollTick: () => { void loadPool() },
    onModelChange,
    messages: { loginError: t('loginFailed'), manualPasteEmpty: '', invalidCapacity: t('invalidCapacity') },
  })
  const { status, loading, busy, error, contextDrafts, savingModel } = shared.state
  const { setStatus, setBusy, setError, loadStatus, postStatus } = shared

  const runBusy = async (label: string, work: () => Promise<void>): Promise<void> => {
    try {
      setBusy(label)
      setError(null)
      await work()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  // Device-code exchange runs on the host via `/login/poll` with explicit `loginId`.
  const loginId = flow?.loginId
  useEffect(() => {
    if (loginId === undefined) return
    let stopped = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const poll = await post<LoginPollResult>('/login/poll', { loginId })
          if (stopped || poll.status === 'pending') return
          stopped = true
          window.clearInterval(timer)
          setFlow(null)
          if (poll.status === 'authenticated') {
            await loadStatus()
            onModelChange?.()
            return
          }
          setError(poll.status === 'expired' ? t('loginExpired') : t('loginDenied'))
        } catch {
          // Transient poll failure: retry on next tick.
        }
      })()
    }, LOGIN_POLL_INTERVAL_MS)
    return () => { stopped = true; window.clearInterval(timer) }
  }, [loginId, loadStatus, onModelChange, setError, t])

  // Fetch usage snapshot once on first signed-in render when status has none yet.
  const authenticated = shared.derived.authenticated
  const quotaRequested = useRef(false)
  useEffect(() => {
    if (quotaRequested.current || !authenticated || status?.quota !== undefined) return
    quotaRequested.current = true
    void post<MinimaxCodeWebStatus>('/quota').then(setStatus).catch(() => undefined)
  }, [authenticated, setStatus, status?.quota])

  const loadResetCards = useCallback(async (): Promise<void> => {
    try { setResetCards(normalizeResetCards(await fetchResetCards())) }
    catch { setResetCards(null) }
  }, [])

  useEffect(() => {
    if (authenticated) void loadResetCards()
  }, [authenticated, loadResetCards])

  const spendResetCard = async (cardId: string): Promise<void> => {
    if (typeof window !== 'undefined' && !window.confirm(t('resetConfirm'))) return
    await runBusy('reset-card', async () => {
      const result = await useResetCard(cardId)
      setResetCards(normalizeResetCards(result.cards))
      setResetNotice(resetOutcomeNotice(result.outcome, t))
      setSelectedResetCardId(null)
      if (!outcomeIsDecided(result.outcome)) return
      await loadResetCards()
      await shared.actions.refreshQuota()
    })
  }

  const login = (): Promise<void> => runBusy('login', async () => {
    setConnectionNotice(null)
    setCopied(false)
    const started = await post<LoginStartResult>('/login/start')
    const next = started.login ?? (typeof (started as { loginId?: unknown }).loginId === 'string'
      ? started as unknown as MinimaxCodeWebLogin
      : undefined)
    if (next === undefined) { setError(t('loginFailed')); return }
    setFlow(next)
  })

  const cancelLogin = async (): Promise<void> => {
    const pending = flow
    setFlow(null)
    if (pending === null) return
    try { await post('/login/cancel', { loginId: pending.loginId }) }
    catch (cause) { setError(messageOf(cause)) }
  }

  const copyCode = async (): Promise<void> => {
    const code = flow?.userCode
    if (code === undefined || code === '') return
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2_000)
    } catch {
      // Clipboard denial leaves the code visible for manual copy.
    }
  }

  const logout = async (): Promise<void> => {
    try {
      setBusy('logout')
      setError(null)
      setConnectionNotice(null)
      setFlow(null)
      const result = await post<{ ok?: boolean; native?: boolean; error?: string }>('/logout')
      if (result.native === true) setConnectionNotice(result.error ?? t('logoutOwnedByApp'))
      await loadStatus(true)
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
      await loadStatus(true)
    } finally {
      setBusy(null)
    }
  }

  const poolAction = (action: OAuthPoolAccountAction, accountId: string): Promise<void> =>
    runBusy(action, async () => {
      await post('/accounts', { action, accountId })
      await loadPool()
      await loadStatus(true)
      onModelChange?.()
    })

  const setStrategy = (strategy: AccountRotationStrategy): Promise<void> =>
    runBusy('strategy', async () => {
      await post('/accounts', { action: 'strategy', strategy })
      await loadPool()
    })

  const updateEffort = async (effort: MinimaxCodeReasoningEffort | null): Promise<void> => {
    try {
      setError(null)
      setStatus(await post<MinimaxCodeWebStatus>('/settings', { defaultReasoningEffort: effort }))
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  const testConnection = async (): Promise<void> => {
    try {
      setBusy('test')
      setError(null)
      setConnectionNotice(null)
      const result = await post<ConnectionTestResult>('/test')
      if (result.ok === true) {
        setConnectionNotice(result.model === undefined || result.model === ''
          ? t('testSuccess')
          : t('testSuccessModel').replace('{model}', result.model))
        return
      }
      setConnectionNotice(result.error === undefined || result.error === ''
        ? t('testFailed')
        : `${t('testFailed')}：${result.error}`)
    } catch (cause) {
      setConnectionNotice(`${t('testFailed')}：${messageOf(cause)}`)
    } finally {
      setBusy(null)
    }
  }

  return {
    state: {
      status, loading, busy, error, flow, copied, connectionNotice, contextDrafts, savingModel,
      pool, resetCards, resetNotice, selectedResetCardId,
    },
    derived: {
      authenticated,
      account: status?.account,
      quota: status?.quota,
      models: shared.derived.models,
      contextModels: shared.derived.contextModels,
      overrideCount: shared.derived.overrideCount,
      resetCardList: resetCards?.cards ?? [],
      resetCardFlows: resetCards?.flows ?? [],
      poolLabels: pickAccountPoolLabels((key) => t(key === 'expires' ? 'expiresAt' : key)),
    },
    actions: {
      login,
      cancelLogin,
      copyCode,
      logout,
      poolAction,
      setStrategy,
      toggleModel: shared.actions.toggleModel,
      setAllModels: shared.actions.setAllModels,
      setCheckinEnabled: (enabled) => postStatus('checkin', '/settings', { checkin: { enabled } }),
      setImageToolsEnabled: (enabled) => postStatus('image-tools', '/settings', { imageTools: enabled }),
      runCheckinNow: () => postStatus('checkin', '/checkin/now', {}),
      updateEffort,
      saveContextWindow: shared.actions.saveContextWindow,
      resetContextWindow: shared.actions.resetContextWindow,
      resetAllContextWindows: shared.actions.resetAllContextWindows,
      refreshQuota: shared.actions.refreshQuota,
      refreshResetCards: () => loadResetCards(),
      selectResetCard: setSelectedResetCardId,
      useResetCard: spendResetCard,
      testConnection,
      updateContextDraft: shared.actions.updateContextDraft,
    },
  }
}
