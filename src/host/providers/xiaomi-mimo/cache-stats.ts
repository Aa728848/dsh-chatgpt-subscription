import type { XiaomiMimoCacheStatsDto } from '../../../shared/xiaomi-mimo-contracts.ts'
import { createExtendedCacheStats, type ExtendedCacheUsage } from '../../common/cache-stats-tracker.ts'

export type XiaomiMimoCacheUsage = ExtendedCacheUsage
const stats = createExtendedCacheStats<XiaomiMimoCacheStatsDto>()
export const { record: recordXiaomiMimoCacheUsage, read: readXiaomiMimoCacheStats, reset: resetXiaomiMimoCacheStats, promptTokens: xiaomiMimoPromptTokens } = stats
