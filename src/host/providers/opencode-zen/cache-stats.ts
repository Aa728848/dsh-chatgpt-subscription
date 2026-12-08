import type { OpenCodeZenCacheStatsDto } from '../../../shared/opencode-zen-contracts.ts'
import { createBasicCacheStats, type BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export type OpenCodeZenCacheUsage = BasicCacheUsage
const stats = createBasicCacheStats<OpenCodeZenCacheStatsDto>()
export const { record: recordOpenCodeZenCacheUsage, read: readOpenCodeZenCacheStats, reset: resetOpenCodeZenCacheStats, promptTokens: openCodeZenPromptTokens } = stats
