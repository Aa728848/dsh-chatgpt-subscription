import type { QianwenCacheStatsDto } from '../../../shared/qianwen-token-plan-contracts.ts'
import { createExtendedCacheStats, type ExtendedCacheUsage } from '../../common/cache-stats-tracker.ts'

export type QianwenCacheUsage = ExtendedCacheUsage
const stats = createExtendedCacheStats<QianwenCacheStatsDto>()
export const { record: recordQianwenCacheUsage, read: readQianwenCacheStats, reset: resetQianwenCacheStats, promptTokens: qianwenPromptTokens } = stats
