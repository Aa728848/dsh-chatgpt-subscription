import { TENCENT_TOKENHUB_PROVIDER_ID, type TokenHubCacheStatsDto, type TokenHubQuotaDto, type TokenHubStatusDto } from '../../../shared/tencent-tokenhub-contracts.ts'
import { createQuotaOrCacheBadgeSelector, createSlotComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_TOKENHUB, zh } from './locales.ts'
import { tokenhubCacheHitRatio, tokenhubQuotaPeak } from './useTokenHubSection.ts'

/** Prefers the fullest deployment window and falls back to the measured cache hit rate. */
export const selectTokenHubBadgeFacts = createQuotaOrCacheBadgeSelector<TokenHubStatusDto, TokenHubCacheStatsDto, TokenHubQuotaDto, typeof zh>(
  zh, tokenhubQuotaPeak, tokenhubCacheHitRatio, 'direct', 'direct',
)

export const TokenHubComposerQuota = createSlotComposerQuota<typeof NS_TOKENHUB, TokenHubStatusDto, typeof zh>(
  TENCENT_TOKENHUB_PROVIDER_ID, () => get<TokenHubStatusDto>('/status'), zh, (status, lookup) => selectTokenHubBadgeFacts(status, null, lookup),
)
