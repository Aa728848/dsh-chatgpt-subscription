import {
  VERCEL_TOKEN_PASS_PROVIDER_ID,
  type VercelTokenPassCacheStatsDto,
  type VercelTokenPassStatusDto,
} from '../../../shared/vercel-token-pass-contracts.ts'
import { createCacheBadgeSelector, createSlotComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_VERCEL_TOKEN_PASS, zh } from './locales.ts'
import { vercelTokenPassCacheHitRatio } from './useVercelTokenPassSection.ts'

/** Token Pass meters live only in the Vercel dashboard, so the badge carries measured cache hit rate alone. */
export const selectVercelTokenPassBadgeFacts = createCacheBadgeSelector<VercelTokenPassStatusDto, VercelTokenPassCacheStatsDto, typeof zh>(
  zh, vercelTokenPassCacheHitRatio, 'cacheLabel',
)

export const VercelTokenPassComposerQuota = createSlotComposerQuota<typeof NS_VERCEL_TOKEN_PASS, VercelTokenPassStatusDto, typeof zh>(
  VERCEL_TOKEN_PASS_PROVIDER_ID, () => get<VercelTokenPassStatusDto>('/status'), zh, selectVercelTokenPassBadgeFacts,
)
