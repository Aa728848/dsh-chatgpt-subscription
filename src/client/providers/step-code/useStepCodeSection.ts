/** Step Code（Step Plan 订阅）设置卡片的状态、副作用与动作。能力与文案由 host 目录提供，额度凭据仅在请求体中一次性提交并清空。 */
import { useState } from 'react'
import {
  STEP_CODE_CACHE_WRITE_NOTE,
  isStepCodeProfile,
  stepCodeRegionOf,
  type StepCodeAccountSummaryDto,
  type StepCodeAdoptResultDto,
  type StepCodeCampaignStatusDto,
  type StepCodeConnectionDto,
  type StepCodeLoginFlowStatus,
  type StepCodeModelOption,
  type StepCodeProfile,
  type StepCodeQuotaCredentialStatusDto,
  type StepCodeQuotaSnapshotDto,
  type StepCodeReasoningEffort,
  type StepCodeStatusDto,
} from '../../../shared/step-code-contracts.ts'
import {
  finiteNumber,
  oauthCacheHitRatio,
  pickAccountPoolLabels,
  useOAuthPoolSection,
  type OAuthPoolAccountAction,
  type OAuthPoolActionsBase,
  type OAuthPoolDerivedBase,
  type OAuthPoolStateBase,
} from '../../common/useOAuthPoolSection.ts'
import * as api from './api.ts'
import { zh } from './locales.ts'

export type Translate = (key: keyof typeof zh) => string
export const fallbackTranslate: Translate = (key) => zh[key]

function stepCodeAccounts(status: StepCodeStatusDto | null, fallbackProfile: StepCodeProfile): StepCodeAccountSummaryDto[] {
  type Extra = Partial<Pick<StepCodeAccountSummaryDto, 'profile' | 'region' | 'accountName'>>
  return (status?.accounts ?? []).map((account) => {
    const extra = account as typeof account & Extra
    const profile = isStepCodeProfile(extra.profile) ? extra.profile : fallbackProfile
    return {
      ...account,
      profile,
      region: extra.region === 'cn' || extra.region === 'intl' ? extra.region : stepCodeRegionOf(profile),
      ...(extra.accountName === undefined ? {} : { accountName: extra.accountName }),
    }
  })
}

export interface StepCodeCacheStats {
  cacheReadTokens: number
  missedInputTokens: number
  cacheWriteTokens: number
  requests: number | null
}

const CACHE_STATS_KEYS = ['cacheStats', 'cache'] as const

function cacheTokenPair(value: unknown): { read: number; missed: number } | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as Record<string, unknown>
  const read = finiteNumber(candidate.cacheReadTokens) ?? finiteNumber(candidate.cachedTokens)
  const missed = finiteNumber(candidate.missedInputTokens)
    ?? finiteNumber(candidate.freshTokens)
    ?? finiteNumber(candidate.inputTokens)
  return read === null || missed === null ? null : { read, missed }
}

/** Reads token-only cache stats from `cacheStats` or `cache`, returning null when unmeasured. */
export function readCacheStats(status: StepCodeStatusDto | null): StepCodeCacheStats | null {
  if (status === null) return null
  const carrier = status as unknown as Record<string, unknown>
  for (const key of CACHE_STATS_KEYS) {
    const candidate = carrier[key]
    const pair = cacheTokenPair(candidate)
    if (pair !== null) {
      const fields = candidate as Record<string, unknown>
      return {
        cacheReadTokens: pair.read,
        missedInputTokens: pair.missed,
        cacheWriteTokens: finiteNumber(fields.cacheWriteTokens) ?? 0,
        requests: finiteNumber(fields.requests) ?? finiteNumber(fields.requestCount),
      }
    }
  }
  return null
}

export function cacheHitRatio(stats: StepCodeCacheStats | null): number | null {
  return oauthCacheHitRatio(stats)
}

export const CACHE_WRITE_NOTE = STEP_CODE_CACHE_WRITE_NOTE

export interface StepCodeSectionProps { onModelChange?: () => void }
export type StepCodeAccountAction = OAuthPoolAccountAction
export type StepCodeQuotaCredentialMode = 'password' | 'manual' | 'clear'

export interface StepCodeSectionView {
  state: OAuthPoolStateBase<StepCodeStatusDto, StepCodeConnectionDto, StepCodeAdoptResultDto> & {
    profile: StepCodeProfile
    quotaAccount: string
    quotaPassword: string
    quotaToken: string
  }
  derived: OAuthPoolDerivedBase<StepCodeAccountSummaryDto, StepCodeModelOption, StepCodeLoginFlowStatus, StepCodeQuotaSnapshotDto> & {
    cache: StepCodeCacheStats | null
    cacheHitRatio: number | null
    quotaCredential: StepCodeQuotaCredentialStatusDto | null
    campaign: StepCodeCampaignStatusDto | null
  }
  actions: OAuthPoolActionsBase<StepCodeProfile> & {
    setProfile(profile: StepCodeProfile): void
    setDefaultReasoningEffort(effort: StepCodeReasoningEffort | null): Promise<void>
    setCacheRequestParams(enabled: boolean): Promise<void>
    setAutoClaimCampaigns(enabled: boolean): Promise<void>
    checkCampaign(): Promise<void>
    setQuotaAccount(value: string): void
    setQuotaPassword(value: string): void
    setQuotaToken(value: string): void
    submitQuotaPassword(): Promise<void>
    submitQuotaToken(): Promise<void>
    clearQuotaCredential(): Promise<void>
  }
}

export function useStepCodeSection({ onModelChange }: StepCodeSectionProps = {}): StepCodeSectionView {
  const t: Translate = fallbackTranslate
  const [quotaAccount, setQuotaAccount] = useState('')
  const [quotaPassword, setQuotaPassword] = useState('')
  const [quotaToken, setQuotaToken] = useState('')

  const pool = useOAuthPoolSection<
    StepCodeStatusDto, StepCodeModelOption, StepCodeLoginFlowStatus, StepCodeQuotaSnapshotDto,
    StepCodeConnectionDto, StepCodeAdoptResultDto, StepCodeProfile
  >({
    api,
    initialSelector: 'step_plan',
    readSelector: (next) => (isStepCodeProfile(next.profile) ? next.profile : undefined),
    loginBody: (profile) => ({ profile }),
    pasteBody: (profile, apiKey) => ({ profile, apiKey }),
    clearPasteOnError: true,
    onModelChange,
    messages: { loginError: t('loginError'), manualPasteEmpty: t('manualPasteEmpty'), invalidCapacity: t('invalidCapacity') },
  })

  const submitQuotaCredential = async (mode: StepCodeQuotaCredentialMode): Promise<void> => {
    const password = quotaPassword
    const token = quotaToken
    const account = quotaAccount.trim()
    if (mode === 'password' && account === '') { pool.setError(t('quotaCredentialAccountEmpty')); return }
    if (mode === 'password' && password === '') { pool.setError(t('quotaCredentialPasswordEmpty')); return }
    if (mode === 'manual' && token === '') { pool.setError(t('quotaCredentialTokenEmpty')); return }
    try {
      const body = mode === 'password' ? { mode, account, password } : mode === 'manual' ? { mode, token } : { mode }
      await pool.postStatus(`quota-credential:${mode}`, '/quota/credential', body)
    } finally {
      // Secrets leave React state immediately after submission regardless of outcome.
      setQuotaPassword('')
      setQuotaToken('')
    }
  }

  const cache = readCacheStats(pool.state.status)

  return {
    state: { ...pool.state, profile: pool.selector, quotaAccount, quotaPassword, quotaToken },
    derived: {
      ...pool.derived,
      accounts: stepCodeAccounts(pool.state.status, pool.selector),
      poolLabels: pickAccountPoolLabels(t),
      cache,
      cacheHitRatio: cacheHitRatio(cache),
      quotaCredential: pool.state.status?.quotaCredential ?? null,
      campaign: pool.state.status?.campaign ?? null,
    },
    actions: {
      ...pool.actions,
      setProfile: pool.setSelector,
      setDefaultReasoningEffort: (effort) => pool.postStatus('effort', '/settings', { defaultReasoningEffort: effort }),
      setCacheRequestParams: (enabled) => pool.postStatus('cache-params', '/settings', { cacheRequestParams: enabled }),
      setAutoClaimCampaigns: (enabled) => pool.postStatus('campaign-setting', '/settings', { autoClaimCampaigns: enabled }),
      checkCampaign: () => pool.postStatus('campaign-check', '/campaign/check', {}),
      setQuotaAccount,
      setQuotaPassword,
      setQuotaToken,
      submitQuotaPassword: () => submitQuotaCredential('password'),
      submitQuotaToken: () => submitQuotaCredential('manual'),
      clearQuotaCredential: () => submitQuotaCredential('clear'),
    },
  }
}
