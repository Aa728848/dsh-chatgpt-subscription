import { VOLCENGINE_ARK_PROVIDER_ID, type ArkCacheStatsDto, type ArkQuotaDto, type ArkStatusDto } from '../../../shared/volcengine-ark-contracts.ts'
import { createQuotaOrCacheBadgeSelector, createSlotComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_ARK, zh } from './locales.ts'
import { arkCacheHitRatio, arkQuotaPeak } from './useArkSection.ts'

/** Prefers the fullest plan window (graded by remaining share) and falls back to an ungraded cache hit rate. */
export const selectArkBadgeFacts = createQuotaOrCacheBadgeSelector<ArkStatusDto, ArkCacheStatsDto, ArkQuotaDto, typeof zh>(
  zh, arkQuotaPeak, arkCacheHitRatio, 'remaining-clamped', 'normal',
)

export const ArkComposerQuota = createSlotComposerQuota<typeof NS_ARK, ArkStatusDto, typeof zh>(
  VOLCENGINE_ARK_PROVIDER_ID, () => get<ArkStatusDto>('/status'), zh, (status, lookup) => selectArkBadgeFacts(status, null, lookup),
)
