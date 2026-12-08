import { QIANWEN_TOKEN_PLAN_PROVIDER_ID, type QianwenCacheStatsDto, type QianwenStatusDto } from '../../../shared/qianwen-token-plan-contracts.ts'
import { createCacheBadgeSelector, createSlotComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_QIANWEN, zh } from './locales.ts'
import { qianwenCacheHitRatio } from './useQianwenSection.ts'

export const selectQianwenBadgeFacts = createCacheBadgeSelector<QianwenStatusDto, QianwenCacheStatsDto, typeof zh>(
  zh, qianwenCacheHitRatio,
)

export const QianwenComposerQuota = createSlotComposerQuota<typeof NS_QIANWEN, QianwenStatusDto, typeof zh>(
  QIANWEN_TOKEN_PLAN_PROVIDER_ID, () => get<QianwenStatusDto>('/status'), zh, selectQianwenBadgeFacts,
)
