import { ALIBABA_TOKEN_PLAN_PROVIDER_ID, type AtpCacheStatsDto, type AtpQuotaDto, type AtpStatusDto } from '../../../shared/alibaba-token-plan-contracts.ts'
import { createQuotaOrCacheBadgeSelector, createSlotComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_ATP, zh } from './locales.ts'
import { atpCacheHitRatio, atpQuotaPeak } from './useAtpSection.ts'

/** Prefers the fullest deployment window and falls back to the measured cache hit rate. */
export const selectAtpBadgeFacts = createQuotaOrCacheBadgeSelector<AtpStatusDto, AtpCacheStatsDto, AtpQuotaDto, typeof zh>(
  zh, atpQuotaPeak, atpCacheHitRatio, 'remaining', 'remaining',
)

export const AtpComposerQuota = createSlotComposerQuota<typeof NS_ATP, AtpStatusDto, typeof zh>(
  ALIBABA_TOKEN_PLAN_PROVIDER_ID, () => get<AtpStatusDto>('/status'), zh, (status, lookup) => selectAtpBadgeFacts(status, null, lookup),
)
