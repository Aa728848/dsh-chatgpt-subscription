/** Qoder（订阅）设置卡片的状态、副作用与动作。能力与文案由 host 目录提供，PAT 仅在提交体中短暂出现并立即清空。 */
import { useCallback, useRef } from 'react'
import {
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
  state: OAuthPoolStateBase<QoderStatusDto, QoderConnectionDto, QoderAdoptResultDto> & { region: QoderRegion }
  derived: OAuthPoolDerivedBase<QoderAccountSummaryDto, QoderModelOption, QoderLoginFlowStatus, NonNullable<QoderStatusDto['quota']>> & {
    cache: QoderCacheStats | null
    cacheHitRatio: number | null
  }
  actions: OAuthPoolActionsBase<QoderRegion> & {
    setRegion(region: QoderRegion): void
    setModelGroup(ids: string[], enabled: boolean): void
    setDefaultReasoningEffort(effort: QoderReasoningEffort | null): Promise<void>
    setCheckinEnabled(enabled: boolean): Promise<void>
    setCheckinAutoClaim(enabled: boolean): Promise<void>
    setSotaModelsRequireCredits(enabled: boolean): Promise<void>
  }
}

export function useQoderSection({ onModelChange }: QoderSectionProps = {}): QoderSectionView {
  const t: Translate = fallbackTranslate
  // One-shot quiet catalog refresh when the initial cached status reports `catalogRefreshing`.
  const catalogPullAttempted = useRef(false)
  const adoptRef = useRef<(next: QoderStatusDto) => void>(() => undefined)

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

  const cache = readCacheStats(pool.state.status)

  return {
    state: { ...pool.state, region: pool.selector },
    derived: {
      ...pool.derived,
      accounts: qoderAccounts(pool.state.status, pool.selector),
      poolLabels: pickAccountPoolLabels(t),
      cache,
      cacheHitRatio: cacheHitRatio(cache),
    },
    actions: {
      ...pool.actions,
      setRegion: pool.setSelector,
      setModelGroup: pool.setModelGroup,
      setDefaultReasoningEffort: (effort) => pool.postStatus('effort', '/settings', { defaultReasoningEffort: effort }),
      setCheckinEnabled: (enabled) => pool.postStatus('checkin', '/settings', { checkinEnabled: enabled }),
      setCheckinAutoClaim: (enabled) => pool.postStatus('checkin', '/settings', { checkinAutoClaim: enabled }),
      setSotaModelsRequireCredits: (enabled) => pool.postStatus('sota', '/settings', { sotaModelsRequireCredits: enabled }, true),
    },
  }
}
