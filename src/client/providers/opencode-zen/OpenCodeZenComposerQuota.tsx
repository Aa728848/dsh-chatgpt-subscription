import { OPENCODE_ZEN_PROVIDER_ID, type OpenCodeZenCacheStatsDto, type OpenCodeZenStatusDto } from '../../../shared/opencode-zen-contracts.ts'
import { createCacheBadgeSelector, createDictComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_ZEN, zh } from './locales.ts'
import { zenCacheHitRatio } from './useZenSection.ts'

/** Reports measured cache hit rate; a keyless install with no measurement returns null. */
export const selectZenBadgeFacts = createCacheBadgeSelector<OpenCodeZenStatusDto, OpenCodeZenCacheStatsDto, typeof zh>(
  zh, zenCacheHitRatio,
)

export const OpenCodeZenComposerQuota = createDictComposerQuota<OpenCodeZenStatusDto, typeof zh>(
  NS_ZEN, OPENCODE_ZEN_PROVIDER_ID, () => get<OpenCodeZenStatusDto>('/status'), zh, selectZenBadgeFacts, 'cacheSection',
)
