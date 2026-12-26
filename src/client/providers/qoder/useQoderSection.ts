/** Qoder（订阅）设置卡片的状态、副作用与动作。能力与文案由 host 目录提供，PAT 仅在提交体中短暂出现并立即清空。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  QODER_MAX_OUTPUT_TOKENS_CEILING,
  isQoderRegion,
  type QoderAccountSummaryDto,
  type QoderAdoptResultDto,
  type QoderConnectionDto,
  type QoderLoginFlowStatus,
  type QoderModelOption,
  type QoderReasoningEffort,
  type QoderRegion,
  type QoderStatusDto,
} from '../../../shared/qoder-contracts.ts'
import { formatCapacity, parsePositiveCapacity } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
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
import { NS_QODER, zh } from './locales.ts'

export type Translate = (key: keyof typeof zh) => string
export const fallbackTranslate: Translate = (key) => zh[key]

function qoderAccounts(status: QoderStatusDto | null, fallbackRegion: QoderRegion): QoderAccountSummaryDto[] {
  type Extra = Partial<Pick<QoderAccountSummaryDto, 'region' | 'origin' | 'accountName'>>
  return (status?.accounts ?? []).map((account) => {
    const extra = account as typeof account & Extra
    const region = isQoderRegion(extra.region) ? extra.region : fallbackRegion
    return {
      ...account,
      region,
      origin: extra.origin === 'device' || extra.origin === 'pat' || extra.origin === 'adopt' ? extra.origin : 'device',
      ...(extra.accountName === undefined ? {} : { accountName: extra.accountName }),
    }
  })
}

/** Cache counts are token-only: Qoder publishes no token price, so no currency figure is invented. */
export interface QoderCacheObservation {
  at: number
  model: string
  account: string
  session: string
  system: string
  tools: string
  messages: number
  bodyChars: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface QoderCacheStats {
  cacheReadTokens: number
  missedInputTokens: number
  cacheWriteTokens: number
  requests: number | null
  recent?: QoderCacheObservation[]
}

export function readCacheStats(status: QoderStatusDto | null): QoderCacheStats | null {
  const carrier = status?.cacheStats
  if (carrier === undefined || carrier === null) return null
  const read = finiteNumber(carrier.cacheReadTokens)
  const missed = finiteNumber(carrier.missedInputTokens)
  if (read === null || missed === null) return null
  const recent: QoderCacheObservation[] = []
  if (Array.isArray(carrier.recent)) {
    for (const item of carrier.recent) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as unknown as Record<string, unknown>
      const at = finiteNumber(row['at'])
      const model = typeof row['model'] === 'string' ? row['model'] : undefined
      if (at === null || model === undefined) continue
      recent.push({
        at,
        model,
        account: typeof row['account'] === 'string' ? row['account'] : '-',
        session: typeof row['session'] === 'string' ? row['session'] : '-',
        system: typeof row['system'] === 'string' ? row['system'] : '-',
        tools: typeof row['tools'] === 'string' ? row['tools'] : '-',
        messages: finiteNumber(row['messages']) ?? 0,
        bodyChars: finiteNumber(row['bodyChars']) ?? 0,
        inputTokens: finiteNumber(row['inputTokens']) ?? 0,
        cacheReadTokens: finiteNumber(row['cacheReadTokens']) ?? 0,
        cacheWriteTokens: finiteNumber(row['cacheWriteTokens']) ?? 0,
      })
    }
  }
  return {
    cacheReadTokens: read,
    missedInputTokens: missed,
    cacheWriteTokens: finiteNumber(carrier.cacheWriteTokens) ?? 0,
    requests: finiteNumber(carrier.requests),
    recent,
  }
}

export function cacheHitRatio(stats: QoderCacheStats | null): number | null {
  return oauthCacheHitRatio(stats)
}

export interface QoderSectionProps { onModelChange?: () => void }
export type QoderAccountAction = OAuthPoolAccountAction

export interface QoderSectionView {
  state: OAuthPoolStateBase<QoderStatusDto, QoderConnectionDto, QoderAdoptResultDto> & {
    region: QoderRegion
    maxTokensDrafts: Record<string, string>
    savingMaxTokensModel: string | null
  }
  derived: OAuthPoolDerivedBase<QoderAccountSummaryDto, QoderModelOption, QoderLoginFlowStatus, NonNullable<QoderStatusDto['quota']>> & {
    cache: QoderCacheStats | null
    cacheHitRatio: number | null
    maxTokensOverrideCount: number
  }
  actions: OAuthPoolActionsBase<QoderRegion> & {
    setRegion(region: QoderRegion): void
    setModelGroup(ids: string[], enabled: boolean): void
    setDefaultReasoningEffort(effort: QoderReasoningEffort | null): Promise<void>
    setCheckinEnabled(enabled: boolean): Promise<void>
    setCheckinAutoClaim(enabled: boolean): Promise<void>
    setSotaModelsRequireCredits(enabled: boolean): Promise<void>
    updateMaxTokensDraft(modelId: string, draft: string): void
    saveMaxTokens(modelId: string): Promise<void>
    resetMaxTokens(modelId: string): Promise<void>
    resetAllMaxTokens(): Promise<void>
  }
}

export function useQoderSection({ onModelChange }: QoderSectionProps = {}): QoderSectionView {
  const dict = useLineDict(NS_QODER, zh)
  const t: Translate = (key) => dict[key]
  // One-shot quiet catalog refresh when the initial cached status reports `catalogRefreshing`.
  const catalogPullAttempted = useRef(false)
  const adoptRef = useRef<(next: QoderStatusDto) => void>(() => undefined)
  const [maxTokensDrafts, setMaxTokensDrafts] = useState<Record<string, string>>({})
  const [savingMaxTokensModel, setSavingMaxTokensModel] = useState<string | null>(null)

  const pullCatalogQuietly = useCallback(async (): Promise<void> => {
    if (catalogPullAttempted.current) return
    catalogPullAttempted.current = true
    try { adoptRef.current(await api.post<QoderStatusDto>('/catalog/refresh', {})) }
    catch { /* keep bundled models when the live catalog is unreachable */ }
  }, [])

  const pool = useOAuthPoolSection<
    QoderStatusDto, QoderModelOption, QoderLoginFlowStatus, NonNullable<QoderStatusDto['quota']>,
    QoderConnectionDto, QoderAdoptResultDto, QoderRegion
  >({
    api,
    initialSelector: 'global',
    readSelector: (next) => (isQoderRegion(next.region) ? next.region : undefined),
    loginBody: (region) => ({ region }),
    pasteBody: (region, token) => ({ region, token }),
    clearPasteOnError: true,
    onModelChange,
    onStatusLoaded: (next) => { if (next.catalogRefreshing === true) void pullCatalogQuietly() },
    messages: { loginError: t('loginError'), manualPasteEmpty: t('manualPasteEmpty'), invalidCapacity: t('invalidCapacity') },
  })
  adoptRef.current = pool.adoptSnapshot

  const maxTokensKey = JSON.stringify([
    pool.state.status?.maxTokensOverrides ?? {},
    (pool.state.status?.models ?? []).map((model) => [model.id, model.baseMaxTokens ?? model.defaultMaxTokens]),
  ])
  useEffect(() => {
    const [overrides, bases] = JSON.parse(maxTokensKey) as [Record<string, number>, [string, number][]]
    setMaxTokensDrafts(Object.fromEntries(
      bases.map(([id, base]) => [id, formatCapacity(overrides[id] ?? base)]),
    ))
  }, [maxTokensKey])

  const postMaxTokens = async (patch: Record<string, number | null>, modelId: string | null): Promise<void> => {
    if (modelId === null) {
      await pool.postStatus('maxTokens', '/settings', { maxTokensOverrides: patch }, true)
      return
    }
    try {
      setSavingMaxTokensModel(modelId)
      pool.setError(null)
      pool.setStatus(await api.post<QoderStatusDto>('/settings', { maxTokensOverrides: patch }))
      onModelChange?.()
    } catch (cause) {
      pool.setError(api.messageOf(cause))
    } finally {
      setSavingMaxTokensModel(null)
    }
  }

  const saveMaxTokens = async (modelId: string): Promise<void> => {
    const raw = maxTokensDrafts[modelId] ?? ''
    const parsed = parsePositiveCapacity(raw)
    if (parsed === null || parsed > QODER_MAX_OUTPUT_TOKENS_CEILING) {
      pool.setError(t('maxTokensInvalid').replace('{value}', raw))
      return
    }
    await postMaxTokens({ [modelId]: parsed }, modelId)
  }

  /** `null` removes the saved override and falls back to env / catalog / QCS / default. */
  const resetMaxTokens = (modelId: string): Promise<void> => postMaxTokens({ [modelId]: null }, modelId)

  const resetAllMaxTokens = async (): Promise<void> => {
    const models = Object.keys(pool.state.status?.maxTokensOverrides ?? {})
    if (models.length === 0) return
    if (typeof window !== 'undefined' && !window.confirm(t('maxTokensResetAllConfirm'))) return
    await postMaxTokens(Object.fromEntries(models.map((model) => [model, null])), null)
  }

  const updateMaxTokensDraft = (modelId: string, draft: string): void => {
    setMaxTokensDrafts((prev) => ({ ...prev, [modelId]: draft }))
  }

  const cache = readCacheStats(pool.state.status)

  return {
    state: { ...pool.state, region: pool.selector, maxTokensDrafts, savingMaxTokensModel },
    derived: {
      ...pool.derived,
      accounts: qoderAccounts(pool.state.status, pool.selector),
      poolLabels: pickAccountPoolLabels(t),
      cache,
      cacheHitRatio: cacheHitRatio(cache),
      maxTokensOverrideCount: Object.keys(pool.state.status?.maxTokensOverrides ?? {}).length,
    },
    actions: {
      ...pool.actions,
      setRegion: pool.setSelector,
      setModelGroup: pool.setModelGroup,
      setDefaultReasoningEffort: (effort) => pool.postStatus('effort', '/settings', { defaultReasoningEffort: effort }),
      setCheckinEnabled: (enabled) => pool.postStatus('checkin', '/settings', { checkinEnabled: enabled }),
      setCheckinAutoClaim: (enabled) => pool.postStatus('checkin', '/settings', { checkinAutoClaim: enabled }),
      setSotaModelsRequireCredits: (enabled) => pool.postStatus('sota', '/settings', { sotaModelsRequireCredits: enabled }, true),
      updateMaxTokensDraft,
      saveMaxTokens,
      resetMaxTokens,
      resetAllMaxTokens,
    },
  }
}
