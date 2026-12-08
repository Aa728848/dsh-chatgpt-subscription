import type { QianfanCacheStatsDto } from '../../../shared/qianfan-token-plan-contracts.ts'
import { createBasicCacheStats, type BasicCacheUsage } from '../../common/cache-stats-tracker.ts'

export type QianfanCacheUsage = BasicCacheUsage
const stats = createBasicCacheStats<QianfanCacheStatsDto>()
export const { record: recordQianfanCacheUsage, read: readQianfanCacheStats, reset: resetQianfanCacheStats, promptTokens: qianfanPromptTokens } = stats
