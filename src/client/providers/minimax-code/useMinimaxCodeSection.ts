/** The MiniMax Code card's state, effects and actions. The view reads one named shape — see
 * `MinimaxCodeSectionView` — so the contract between the two is visible here rather than inferred
 * from the JSX.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AccountPoolStatusDto,
  AccountRotationStrategy,
} from '../../../shared/account-pool-contracts.ts'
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
import { contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { formatCapacity, parsePositiveCapacity } from '../../common/format.ts'
import { createQuotaFollowUp, type QuotaFollowUp } from '../../common/quota-follow-up.ts'
import { fetchResetCards, get, messageOf, post, useResetCard } from './api.ts'
import { zh } from './locales.ts'

/** The pool slice the status card renders, absent when the line has no pool. */
export type MinimaxCodePoolStatus = Pick<AccountPoolStatusDto, 'accounts' | 'rotationStrategy'> & {
  activeAccountId?: string
}

/** The keys this card renders. This card must do the same: its keys are not a subset of the hub's,
 * so using the hub's seat resolves the overlap to ChatGPT wording ("使用 ChatGPT 登录" on the MiniMax
 * tab) and every other key to the literal key text.
 */
export type Translate = (key: keyof typeof zh) => string

/** The card's own dictionary; stable identity keeps effect dependencies intact. */
export const fallbackTranslate: Translate = (key) => zh[key]

/** The shared pool card's labels, resolved through this card's dictionary. The sibling tabs hand
 * the shared card their raw `zh` object, which works because they render `zh` directly. It is
 * derived from the shared ZH label object's own keys, so a label added to the shared card cannot
 * be silently missed — the `satisfies` below turns that into a compile error.
 */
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
    expires: t('expiresAt'),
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

/** One reset-card panel read, defensively shaped.
 * An unexpected answer (a stale host or a 404 body the reader already raised) must not turn into a render crash on `cards.length`.
 */
export function normalizeResetCards(
  value: MinimaxCodeResetCardsDto | null | undefined,
): MinimaxCodeResetCardsDto {
  return {
    cards: Array.isArray(value?.cards) ? value.cards : [],
    flows: Array.isArray(value?.flows) ? value.flows : [],
    fetchedAtMs: typeof value?.fetchedAtMs === 'number' && Number.isFinite(value.fetchedAtMs)
      ? value.fetchedAtMs
      : 0,
  }
}

/** What the card tells the user after a spend, one sentence per outcome. Two are certain ("done"),
 * two are refusals (the card is consumed or invalid — re-read the list), and two are `I did not find out`: the
 * service de-duplicates on the card's own key, so retrying THE SAME card costs nothing while
 * picking another one really does spend a second card.
 */
export function resetOutcomeNotice(outcome: MinimaxCodeResetOutcome, t: Translate): string {
  switch (outcome) {
    case 'SUCCESS':
      return t('resetOutcomeSuccess')
    case 'REPLAYED':
      return t('resetOutcomeReplayed')
    case 'LOCK_BUSY':
    case 'RETRYABLE_FAIL':
      return t('resetOutcomeUncertain')
    case 'EXPIRED':
      return t('resetOutcomeExpired')
    case 'NOT_FOUND':
      return t('resetOutcomeNotFound')
  }
}

/** Whether an outcome leaves the spent card's fate decided. False for the two uncertain ones —
 * refreshing there would drop the very row the sentence tells the user to retry with. True for
 * the four outcomes that will not change if the user waits: the card is consumed or it is not
 * usable.
 */
export function outcomeIsDecided(outcome: MinimaxCodeResetOutcome): boolean {
  return outcome !== 'LOCK_BUSY' && outcome !== 'RETRYABLE_FAIL'
}

/** Device-code poll cadence. The host owns the real expiry. */
const LOGIN_POLL_INTERVAL_MS = 2_000

/** `/login/poll` answer, exactly as the frozen route table defines it. */
interface LoginPollResult {
  status: 'pending' | 'authenticated' | 'expired' | 'denied'
  account?: MinimaxCodeAccount
}

/** `/login/start` answer: `{ ok: true, login }` per the frozen route table. */
interface LoginStartResult {
  ok?: boolean
  login?: MinimaxCodeWebLogin
}

/** `/test` answer: `{ ok, model?, error? }` per the frozen route table. */
interface ConnectionTestResult {
  ok?: boolean
  model?: string
  error?: string
}

/** Props this card accepts. The card does not take the hub's `settings.section` runtime seat or
 * its locale seat, because it renders its own dictionary (see below) and needs none of that
 * scope's other props.
 */
export interface MinimaxCodeSectionProps {
  onModelChange?: () => void
}

/** Everything the card's view consumes, grouped by kind. Returned as one named shape instead of
 * one status blob: a reader can see at a glance what the hook tracks, what it computes from a
 * status answer, and what the view is allowed to ask it to do.
 */
export interface MinimaxCodeSectionView {

  state: {

    status: MinimaxCodeWebStatus | null

    loading: boolean

    busy: string | null

    error: string | null
    /** The device-code flow being polled, when one is running. */
    flow: MinimaxCodeWebLogin | null
    /** Whether the user code was just copied, so the button can say so. */
    copied: boolean
    /** Result of the last explicit connection test, as one sentence. */
    connectionNotice: string | null

    contextDrafts: Record<string, string>

    savingModel: string | null
    /** The pool slice read beside the status; undefined when the line has no pool. */
    pool: MinimaxCodePoolStatus | undefined
    /** The reset-card panel: cards still held plus the last 30 days of flow. A read that fails is not
     * an error the user can act on, so it renders as an explanation rather than a banner. Null until
     * the first read settles.
     */
    resetCards: MinimaxCodeResetCardsDto | null
    /** Sentence describing the last spend, kept until the next one replaces it. */
    resetNotice: string | null
    /** The card the user picked but has not spent yet; null when none is. */
    selectedResetCardId: string | null
  }

  derived: {
    /** Whether the line holds a usable credential. */
    authenticated: boolean
    /** The signed-in account, when the host reports one. */
    account: MinimaxCodeAccount | undefined
    /** The displayed account's usage snapshot, when the host has one. */
    quota: MinimaxCodeQuota | undefined
    /** Every catalog row, in catalog order. */
    models: MinimaxCodeModelOption[]

    contextModels: MinimaxCodeModelOption[]

    overrideCount: number
    /** The cards the panel read, already normalised to a list. */
    resetCardList: MinimaxCodeResetCardsDto['cards']
    /** The 30-day flow the panel read, already normalised to a list. */
    resetCardFlows: MinimaxCodeResetCardsDto['flows']
    /** The line's label set, handed to the shared pool card as one object. The hook resolves it for
     * its own sentences too, so the view takes the assembled labels from here rather than reaching
     * for a second binding.
     */
    poolLabels: AccountPoolLabels
  }

  actions: {

    login(): Promise<void>
    cancelLogin(): Promise<void>
    /** Copy the flow's user code; the button says so for two seconds. */
    copyCode(): Promise<void>
    logout(): Promise<void>

    poolAction(
      action: 'set-primary' | 'delete' | 'clear-cooldown' | 'relogin',
      accountId: string,
    ): Promise<void>
    setStrategy(strategy: AccountRotationStrategy): Promise<void>
    toggleModel(modelId: string, checked: boolean): void
    setAllModels(selectAll: boolean): void
    /** Flip the check-in scheduler's own switch. */
    setCheckinEnabled(enabled: boolean): Promise<void>

    runCheckinNow(): Promise<void>
    updateEffort(effort: MinimaxCodeReasoningEffort | null): Promise<void>
    saveContextWindow(modelId: string): Promise<void>
    resetContextWindow(modelId: string): Promise<void>
    resetAllContextWindows(): Promise<void>
    refreshQuota(): Promise<void>
    /** Re-read the reset-card panel on demand. */
    refreshResetCards(): Promise<void>
    /** Pick (or clear) the card the use button would spend. */
    selectResetCard(cardId: string | null): void
    /** Confirm, spend the selected card, then re-read the panel and the usage. */
    useResetCard(cardId: string): Promise<void>
    testConnection(): Promise<void>

    updateContextDraft(modelId: string, draft: string): void
  }
}

export function useMinimaxCodeSection({ onModelChange }: MinimaxCodeSectionProps): MinimaxCodeSectionView {
  const t: Translate = fallbackTranslate
  const [status, setStatus] = useState<MinimaxCodeWebStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [flow, setFlow] = useState<MinimaxCodeWebLogin | null>(null)
  const [copied, setCopied] = useState(false)
  // The explicit connection test keeps its result visible; a silent success is indistinguishable from a click that did nothing.
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null)
  // Free-text context-window drafts, keyed by model id, so a half-typed value
  // does not round-trip to the host on every keystroke.
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  // The pool slice, read beside the status. Absent until the first read answers,
  // and absent for a host that has no pool installed at all.
  const [pool, setPool] = useState<MinimaxCodePoolStatus | undefined>(undefined)
  // The reset-card panel. Kept whole rather than as two lists so a read that
  // fails clears both at once and the section cannot show cards beside flows
  // from two different moments.
  const [resetCards, setResetCards] = useState<MinimaxCodeResetCardsDto | null>(null)
  // The spend sentence survives every re-render and is only replaced by the next
  // spend: an uncertain outcome must stay readable while the user retries.
  const [resetNotice, setResetNotice] = useState<string | null>(null)
  const [selectedResetCardId, setSelectedResetCardId] = useState<string | null>(null)

  // A follow-up poll fills the usage read the host runs behind its answer, so the first paint does not wait a full tick for numbers.
  const quotaFollowUp = useRef<QuotaFollowUp | undefined>(undefined)

  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    try {
      const next = await get<MinimaxCodeWebStatus>('/status')
      setStatus(next)
      setContextDrafts(contextDraftsFor(next))
      quotaFollowUp.current ??= createQuotaFollowUp()
      quotaFollowUp.current.observe(next.quotaRefreshing === true, () => { void loadStatus(true) })
    } catch (cause) {
      if (!quiet) setError(messageOf(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadStatus()
    void loadPool()
    const refreshWhenVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void loadStatus(true)
        void loadPool()
      }
    }
    document.addEventListener('visibilitychange', refreshWhenVisible)
    const timer = window.setInterval(refreshWhenVisible, 60_000)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      quotaFollowUp.current?.cancel()
    }
  }, [loadStatus])

  const loginId = flow?.loginId

  // Authorization happens in a browser this card does not control, so the host
  // owns the device-code exchange and the card polls the host for its verdict.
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
          // A failed poll is transient; the next tick retries.
        }
      })()
    }, LOGIN_POLL_INTERVAL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [loginId, loadStatus, onModelChange, t])

  // Kept above the loading early-return because the effect below needs them and hooks must run first.
  const authenticated = status?.authenticated === true
  const quotaRequested = useRef(false)
  /** Fetch the usage snapshot once the card first sees a signed-in account without one.
   * The status route refreshes usage behind its answer, so the first paint has no snapshot;
   * this read fills it without waiting for the next poll.
   */
  useEffect(() => {
    if (quotaRequested.current || !authenticated || status?.quota !== undefined) return
    quotaRequested.current = true
    void (async () => {
      try {
        setStatus(await post<MinimaxCodeWebStatus>('/quota'))
      } catch {
        // Silent by design - see above.
      }
    })()
  }, [authenticated, status?.quota])

  /** Read the reset-card panel. Silent on failure, exactly like the pool read: this feature is
   * absent on accounts that never earned a card, and a settings card must not raise an error banner
   * for a route that has nothing to say.
   */
  const loadResetCards = useCallback(async (): Promise<void> => {
    try {
      setResetCards(normalizeResetCards(await fetchResetCards()))
    } catch {
      setResetCards(null)
    }
  }, [])

  /** The panel is read once the card knows there is an account to read it for. Reads before sign-in
   * answer with a refusal, which is not a state the user can act on, so the read waits for a
   * signed-in account exactly as the usage read below does.
   */
  useEffect(() => {
    if (!authenticated) return
    void loadResetCards()
  }, [authenticated, loadResetCards])

  const refreshResetCards = async (): Promise<void> => {
    await loadResetCards()
  }

  const selectResetCard = (cardId: string | null): void => {
    setSelectedResetCardId(cardId)
  }

  /** Spend one card, behind the confirmation the official client asks for. The confirmation lives
   * here rather than in the view because "cancel" must mean no request at all: the card may not
   * even be sent when the user says no.
   */
  const spendResetCard = async (cardId: string): Promise<void> => {
    if (typeof window !== 'undefined' && !window.confirm(t('resetConfirm'))) return
    try {
      setBusy('reset-card')
      setError(null)
      const result = await useResetCard(cardId)
      setResetCards(normalizeResetCards(result.cards))
      setResetNotice(resetOutcomeNotice(result.outcome, t))
      setSelectedResetCardId(null)
      if (!outcomeIsDecided(result.outcome)) return
      await loadResetCards()
      // The official client re-reads usage after a reset; it never resends the
      // conversation, and neither does this.
      await refreshQuota()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const login = async (): Promise<void> => {
    try {
      setBusy('login')
      setError(null)
      setConnectionNotice(null)
      setCopied(false)
      const started = await post<LoginStartResult>('/login/start')
      // `login` is the frozen shape; a host that answers with the login object
      // itself is still read, because the card loses nothing by accepting it.
      const next = started.login ?? (typeof (started as { loginId?: unknown }).loginId === 'string'
        ? started as unknown as MinimaxCodeWebLogin
        : undefined)
      if (next === undefined) {
        setError(t('loginFailed'))
        return
      }
      setFlow(next)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const cancelLogin = async (): Promise<void> => {
    const pending = flow
    setFlow(null)
    if (pending === null) return
    try {
      await post('/login/cancel', { loginId: pending.loginId })
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  const copyCode = async (): Promise<void> => {
    const code = flow?.userCode
    if (code === undefined || code === '') return
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2_000)
    } catch {
      // Clipboard access can be denied; the code stays on screen to copy by hand.
    }
  }

  const logout = async (): Promise<void> => {
    try {
      setBusy('logout')
      setError(null)
      setConnectionNotice(null)
      setFlow(null)
      // The host refuses to sign out a credential the desktop app owns; that
      // refusal is a successful, expected answer rather than an error, so it is
      // surfaced as a notice and the status is re-read either way.
      const result = await post<{ ok?: boolean; native?: boolean; error?: string }>('/logout')
      if (result.native === true) {
        setConnectionNotice(result.error ?? t('logoutOwnedByApp'))
      }
      await loadStatus(true)
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
      await loadStatus(true)
    } finally {
      setBusy(null)
    }
  }

  /** Re-read the pool slice, which lives beside the status on its own route. */
  const loadPool = useCallback(async (): Promise<void> => {
    try {
      const next = await get<MinimaxCodePoolStatus>('/accounts')
      setPool(next)
    } catch {
      // A host without a pool answers with an error here; the section simply does
      // not render rather than reporting a failure the user cannot act on.
      setPool(undefined)
    }
  }, [])

  /** Run one account action, then re-read both the pool and the status. */
  const poolAction = async (
    action: 'set-primary' | 'delete' | 'clear-cooldown' | 'relogin',
    accountId: string,
  ): Promise<void> => {
    try {
      setBusy(action)
      setError(null)
      await post('/accounts', { action, accountId })
      await loadPool()
      await loadStatus(true)
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const setStrategy = async (strategy: AccountRotationStrategy): Promise<void> => {
    try {
      setBusy('strategy')
      setError(null)
      await post('/accounts', { action: 'strategy', strategy })
      await loadPool()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  /** Apply one model-selection patch through `/models`; the host answers with the whole fresh status. */
  const applyEnabled = async (enabledModelIds: string[]): Promise<void> => {
    try {
      setError(null)
      const updated = await post<MinimaxCodeWebStatus>('/models', { enabledModelIds })
      setStatus(updated)
      // A model that was just checked has no draft yet; the context-window
      // section only renders enabled models.
      setContextDrafts(contextDraftsFor(updated))
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  /** Flip the check-in scheduler's own switch, through the same settings route. */
  const setCheckinEnabled = async (enabled: boolean): Promise<void> => {
    try {
      setBusy('checkin')
      setError(null)
      const updated = await post<MinimaxCodeWebStatus>('/settings', { checkin: { enabled } })
      setStatus(updated)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  /** Run one check-in pass now: the toggle and the retry cap are bypassed. */
  const runCheckinNow = async (): Promise<void> => {
    try {
      setBusy('checkin')
      setError(null)
      const updated = await post<MinimaxCodeWebStatus>('/checkin/now')
      setStatus(updated)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const toggleModel = (modelId: string, checked: boolean): void => {
    if (status === null) return
    const current = status.models.filter((model) => model.enabled).map((model) => model.id)
    const next = checked ? [...new Set([...current, modelId])] : current.filter((id) => id !== modelId)
    void applyEnabled(next)
  }

  const setAllModels = (selectAll: boolean): void => {
    if (status === null || status.models.length === 0) return
    void applyEnabled(selectAll ? status.models.map((model) => model.id) : [])
  }

  const updateEffort = async (effort: MinimaxCodeReasoningEffort | null): Promise<void> => {
    try {
      setError(null)
      const updated = await post<MinimaxCodeWebStatus>('/settings', { defaultReasoningEffort: effort })
      setStatus(updated)
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  const saveContextWindow = async (modelId: string): Promise<void> => {
    const raw = contextDrafts[modelId] ?? ''
    const parsed = parsePositiveCapacity(raw)
    if (parsed === null) {
      setError(t('invalidCapacity').replace('{value}', raw))
      return
    }
    try {
      setSavingModel(modelId)
      setError(null)
      const updated = await post<MinimaxCodeWebStatus>('/settings', { contextWindowOverrides: { [modelId]: parsed } })
      setStatus(updated)
      setContextDrafts((prev) => ({ ...prev, [modelId]: formatCapacity(parsed) }))
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setSavingModel(null)
    }
  }

  const resetContextWindow = async (modelId: string): Promise<void> => {
    try {
      setSavingModel(modelId)
      setError(null)
      // `null` is the wire spelling of "drop this override": the host deletes the
      // key so the catalog default applies again.
      const updated = await post<MinimaxCodeWebStatus>('/settings', { contextWindowOverrides: { [modelId]: null } })
      setStatus(updated)
      const model = updated.models.find((entry) => entry.id === modelId)
      if (model !== undefined) {
        setContextDrafts((prev) => ({ ...prev, [modelId]: formatCapacity(model.defaultContextWindow) }))
      }
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setSavingModel(null)
    }
  }

  const resetAllContextWindows = async (): Promise<void> => {
    const ids = Object.keys(status?.contextWindowOverrides ?? {})
    if (ids.length === 0) return
    try {
      setError(null)
      const updated = await post<MinimaxCodeWebStatus>('/settings', {
        contextWindowOverrides: Object.fromEntries(ids.map((id) => [id, null])),
      })
      setStatus(updated)
      setContextDrafts(contextDraftsFor(updated))
      onModelChange?.()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  /** Force one usage read through `/quota` and render the fresh status. */
  const refreshQuota = async (): Promise<void> => {
    try {
      setBusy('quota')
      setError(null)
      setStatus(await post<MinimaxCodeWebStatus>('/quota'))
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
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

  const updateContextDraft = (modelId: string, draft: string): void => {
    setContextDrafts((prev) => ({ ...prev, [modelId]: draft }))
  }

  const account = status?.account
  const quota = status?.quota
  const models = status?.models ?? []
  // Only enabled models have a context window to override: an unchecked model is
  // not offered to a conversation, so a capacity for it would be dead settings.
  const contextModels = status?.models.filter((model) => model.enabled) ?? []
  const overrideCount = Object.keys(status?.contextWindowOverrides ?? {}).length

  return {
    state: {
      status,
      loading,
      busy,
      error,
      flow,
      copied,
      connectionNotice,
      contextDrafts,
      savingModel,
      pool,
      resetCards,
      resetNotice,
      selectedResetCardId,
    },
    derived: {
      authenticated,
      account,
      quota,
      models,
      contextModels,
      overrideCount,
      resetCardList: resetCards?.cards ?? [],
      resetCardFlows: resetCards?.flows ?? [],
      poolLabels: accountPoolLabelsFor(t),
    },
    actions: {
      login,
      cancelLogin,
      copyCode,
      logout,
      poolAction,
      setStrategy,
      toggleModel,
      setAllModels,
      setCheckinEnabled,
      runCheckinNow,
      updateEffort,
      saveContextWindow,
      resetContextWindow,
      resetAllContextWindows,
      refreshQuota,
      refreshResetCards,
      selectResetCard,
      useResetCard: spendResetCard,
      testConnection,
      updateContextDraft,
    },
  }
}
