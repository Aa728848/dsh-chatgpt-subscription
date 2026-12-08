import { XIAOMI_MIMO_PROVIDER_ID, type XiaomiMimoCacheStatsDto, type XiaomiMimoStatusDto } from '../../../shared/xiaomi-mimo-contracts.ts'
import { createCacheBadgeSelector, createSlotComposerQuota } from '../../common/ApiKeyComposerQuota.tsx'
import { get } from './api.ts'
import { NS_XIAOMI_MIMO, zh } from './locales.ts'
import { xiaomiMimoCacheHitRatio } from './useMimoSection.ts'

export const selectXiaomiMimoBadgeFacts = createCacheBadgeSelector<XiaomiMimoStatusDto, XiaomiMimoCacheStatsDto, typeof zh>(
  zh, xiaomiMimoCacheHitRatio,
)

export const XiaomiMimoComposerQuota = createSlotComposerQuota<typeof NS_XIAOMI_MIMO, XiaomiMimoStatusDto, typeof zh>(
  XIAOMI_MIMO_PROVIDER_ID, () => get<XiaomiMimoStatusDto>('/status'), zh, selectXiaomiMimoBadgeFacts,
)
