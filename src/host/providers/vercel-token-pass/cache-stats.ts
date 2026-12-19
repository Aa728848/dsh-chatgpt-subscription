import type { VercelTokenPassCacheStatsDto } from '../../../shared/vercel-token-pass-contracts.ts'
import { createBasicCacheStats, type BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export type VercelTokenPassCacheUsage = BasicCacheUsage
const stats = createBasicCacheStats<VercelTokenPassCacheStatsDto>()
export const { record: recordVercelTokenPassCacheUsage, read: readVercelTokenPassCacheStats, reset: resetVercelTokenPassCacheStats, promptTokens: vercelTokenPassPromptTokens } = stats
