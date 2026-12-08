import { LONGCAT_PROVIDER_ID, type LongcatCacheStatsDto, type LongcatStatusDto } from '../../../shared/longcat-contracts.ts'
import { createCacheBadgeSelector, createSlotComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_LONGCAT, zh } from './locales.ts'
import { longcatCacheHitRatio } from './useLongcatSection.ts'

/** LongCat publishes no plan windows, so the badge carries only measured cache hit rate. */
export const selectLongcatBadgeFacts = createCacheBadgeSelector<LongcatStatusDto, LongcatCacheStatsDto, typeof zh>(
  zh, longcatCacheHitRatio, 'cacheLabel',
)

export const LongcatComposerQuota = createSlotComposerQuota<typeof NS_LONGCAT, LongcatStatusDto, typeof zh>(
  LONGCAT_PROVIDER_ID, () => get<LongcatStatusDto>('/status'), zh, selectLongcatBadgeFacts,
)
