import { QIANFAN_TOKEN_PLAN_PROVIDER_ID, type QianfanCacheStatsDto, type QianfanStatusDto } from '../../../shared/qianfan-token-plan-contracts.ts'
import { createCacheBadgeSelector, createSlotComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_QIANFAN, zh } from './locales.ts'
import { qianfanCacheHitRatio } from './useQianfanSection.ts'

/** Qianfan publishes no plan quota to a key, so the badge shows only measured cache hit rate. */
export const selectQianfanBadgeFacts = createCacheBadgeSelector<QianfanStatusDto, QianfanCacheStatsDto, typeof zh>(
  zh, qianfanCacheHitRatio,
)

export const QianfanComposerQuota = createSlotComposerQuota<typeof NS_QIANFAN, QianfanStatusDto, typeof zh>(
  QIANFAN_TOKEN_PLAN_PROVIDER_ID, () => get<QianfanStatusDto>('/status'), zh, selectQianfanBadgeFacts,
)
