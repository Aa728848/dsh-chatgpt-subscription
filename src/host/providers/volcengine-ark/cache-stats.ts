import type { ArkCacheStatsDto } from '../../../shared/volcengine-ark-contracts.ts'
import { createBasicCacheStats, type BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export type ArkCacheUsage = BasicCacheUsage
const stats = createBasicCacheStats<ArkCacheStatsDto>()
export const { record: recordArkCacheUsage, read: readArkCacheStats, reset: resetArkCacheStats, promptTokens: arkPromptTokens } = stats
