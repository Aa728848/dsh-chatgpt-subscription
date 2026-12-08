import type { TokenHubCacheStatsDto } from '../../../shared/tencent-tokenhub-contracts.ts'
import { createBasicCacheStats, type BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export type TokenHubCacheUsage = BasicCacheUsage
const stats = createBasicCacheStats<TokenHubCacheStatsDto>()
export const { record: recordTokenHubCacheUsage, read: readTokenHubCacheStats, reset: resetTokenHubCacheStats, promptTokens: tokenhubPromptTokens } = stats
