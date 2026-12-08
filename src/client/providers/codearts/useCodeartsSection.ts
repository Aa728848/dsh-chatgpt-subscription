/** State, effects, and actions for the Huawei CodeArts OAuth account-pool settings card. */
import { useCallback, useEffect, useState } from 'react'
import type {
  CodeartsAccountSummaryDto,
  CodeartsConnectionDto,
  CodeartsLoginFlowStatus,
  CodeartsModelOption,
  CodeartsStatusDto,
} from '../../../shared/codearts-contracts.ts'
import {
  pickAccountPoolLabels,
  useOAuthPoolSection,
  type OAuthPoolAccountAction,
  type OAuthPoolActionsBase,
  type OAuthPoolDerivedBase,
  type OAuthPoolStateBase,
} from '../../common/useOAuthPoolSection.ts'
import * as api from './api.ts'
import { zh } from './locales.ts'

const LOGIN_POLL_INTERVAL_MS = 2_000
export type Translate = (key: keyof typeof zh) => string
export const fallbackTranslate: Translate = (key) => zh[key]

export interface CodeartsSectionProps { onModelChange?: () => void }
export type CodeartsAccountAction = OAuthPoolAccountAction

export interface CodeartsSectionView {
  state: Omit<OAuthPoolStateBase<CodeartsStatusDto, CodeartsConnectionDto, { adopted: boolean }>, 'adoptResult' | 'pasteValue' | 'pasteOpen'> & {
    callbackUrl: string
  }
  derived: Omit<OAuthPoolDerivedBase<CodeartsAccountSummaryDto, CodeartsModelOption, CodeartsLoginFlowStatus, unknown>, 'quota'>
  actions: Omit<OAuthPoolActionsBase<'default'>, 'login' | 'submitPaste' | 'setPasteValue' | 'togglePaste' | 'adopt' | 'clearAdoptResult'> & {
    login(): Promise<void>
    setCallbackUrl(value: string): void
    submitCallback(): Promise<void>
    setModelGroup(ids: string[], enabled: boolean): void
  }
}

export function useCodeartsSection({ onModelChange }: CodeartsSectionProps = {}): CodeartsSectionView {
  const t: Translate = fallbackTranslate
  const [callbackUrl, setCallbackUrl] = useState('')
  const pool = useOAuthPoolSection<
    CodeartsStatusDto, CodeartsModelOption, CodeartsLoginFlowStatus, unknown,
    CodeartsConnectionDto, { adopted: boolean }, 'default'
  >({
    api,
    initialSelector: 'default',
    readSelector: () => undefined,
    loginBody: () => ({}),
    pasteBody: () => ({}),
    // CodeArts merges live `/login/status` snapshots into `status.login` and keeps flow errors inside the flow box.
    pollLogin: false,
    syncDraftsOnSettings: true,
    onModelChange,
    messages: { loginError: t('loginError'), manualPasteEmpty: '', invalidCapacity: t('invalidCapacity') },
  })

  const { state, derived, actions, setStatus, setBusy, setError, setConnection, loadStatus, postStatus } = pool
  const mergeLogin = useCallback((flow: CodeartsLoginFlowStatus) => {
    setStatus((previous) => previous === null ? previous : { ...previous, login: flow })
  }, [setStatus])

  const loginStatus = state.status?.login.status
  useEffect(() => {
    if (loginStatus !== 'pending') return
    let stopped = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const flow = await api.get<CodeartsLoginFlowStatus>('/login/status')
          if (stopped) return
          mergeLogin(flow)
          if (flow.status === 'complete') {
            setCallbackUrl('')
            await loadStatus(true)
            onModelChange?.()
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
  }, [loginStatus, loadStatus, mergeLogin, onModelChange])

  const login = async (): Promise<void> => {
    try {
      setBusy('login:start')
      setError(null)
      setConnection(null)
      setCallbackUrl('')
      const flow = await api.post<CodeartsLoginFlowStatus>('/login/start', {})
      mergeLogin(flow)
      await loadStatus(true)
      if (flow.authorizeUrl !== undefined && flow.authorizeUrl !== '') {
        try { window.open(flow.authorizeUrl, '_blank', 'noopener,noreferrer') } catch { /* the URL stays clickable */ }
      }
    } catch (cause) { setError(api.messageOf(cause)) }
    finally { setBusy(null) }
  }

  const cancelLogin = async (): Promise<void> => {
    try {
      setBusy('login:cancel')
      setError(null)
      mergeLogin(await api.post<CodeartsLoginFlowStatus>('/login/cancel', {}))
      await loadStatus(true)
    } catch (cause) { setError(api.messageOf(cause)) }
    finally { setBusy(null) }
  }

  const submitCallback = async (): Promise<void> => {
    const value = callbackUrl.trim()
    if (value === '') { setError(t('manualCallbackEmpty')); return }
    try {
      setBusy('login:callback')
      setError(null)
      const flow = await api.post<CodeartsLoginFlowStatus>('/login/callback', { callbackUrl: value })
      mergeLogin(flow)
      setCallbackUrl('')
      if (flow.status === 'complete') {
        await loadStatus(true)
        onModelChange?.()
      }
    } catch (cause) { setError(api.messageOf(cause)) }
    finally { setBusy(null) }
  }

  return {
    state: {
      status: state.status,
      loading: state.loading,
      busy: state.busy,
      error: state.error,
      connection: state.connection,
      callbackUrl,
      contextDrafts: state.contextDrafts,
      savingModel: state.savingModel,
    },
    derived: {
      accounts: (state.status?.accounts ?? []).map((account) => account as CodeartsAccountSummaryDto),
      models: derived.models,
      contextModels: derived.contextModels,
      overrideCount: derived.overrideCount,
      login: derived.login,
      authenticated: derived.authenticated,
      poolLabels: pickAccountPoolLabels(t),
    },
    actions: {
      login,
      cancelLogin,
      setCallbackUrl,
      submitCallback,
      accountAction: (action, accountId) => postStatus(`account:${action}:${accountId}`, '/accounts', { action, accountId }, true, true),
      setStrategy: (strategy) => postStatus('strategy', '/accounts', { action: 'strategy', strategy }, false, true),
      toggleModel: actions.toggleModel,
      setAllModels: actions.setAllModels,
      setModelGroup: pool.setModelGroup,
      saveContextWindow: actions.saveContextWindow,
      resetContextWindow: actions.resetContextWindow,
      resetAllContextWindows: actions.resetAllContextWindows,
      updateContextDraft: actions.updateContextDraft,
      refreshQuota: () => postStatus('quota', '/quota/refresh', {}, false, true),
      refreshCatalog: () => postStatus('catalog', '/catalog/refresh', {}, true, true),
      testConnection: actions.testConnection,
    },
  }
}
