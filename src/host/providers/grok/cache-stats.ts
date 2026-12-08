import type { GrokCacheStatsDto } from '../../../shared/grok-contracts.ts'
import { createBasicCacheStats, type BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export type GrokCacheUsage = BasicCacheUsage
const stats = createBasicCacheStats<GrokCacheStatsDto>()
export const { record: recordGrokCacheUsage, read: readGrokCacheStats, reset: resetGrokCacheStats, promptTokens: grokPromptTokens } = stats
