import type { AtpCacheStatsDto } from '../../../shared/alibaba-token-plan-contracts.ts'
import { createBasicCacheStats, type BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export type AtpCacheUsage = BasicCacheUsage
const stats = createBasicCacheStats<AtpCacheStatsDto>()
export const { record: recordAtpCacheUsage, read: readAtpCacheStats, reset: resetAtpCacheStats, promptTokens: atpPromptTokens } = stats
