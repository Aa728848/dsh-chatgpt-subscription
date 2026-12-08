import type { LongcatCacheStatsDto } from '../../../shared/longcat-contracts.ts'
import { createBasicCacheStats, type BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export type LongcatCacheUsage = BasicCacheUsage
const stats = createBasicCacheStats<LongcatCacheStatsDto>()
export const { record: recordLongcatCacheUsage, read: readLongcatCacheStats, reset: resetLongcatCacheStats, promptTokens: longcatPromptTokens } = stats
