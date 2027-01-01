
export {
  CACHE_WARMUP_DEFAULTS,
  CacheWarmupStoreError,
  parseStructuredResultRows,
} from './contracts.ts'
export type {
  CacheWarmupErrorCode,
  CacheWarmupUsage,
  PreviewBudget,
  ProjectionMetrics,
  ProjectionResult,
  ProjectionStrategy,
  ProjectToolResultInput,
  ResultPage,
  ResultPageOmitted,
  ResultPageQuery,
  ResultPutInput,
  ResultReferenceStore,
  StoredResultReference,
  StructuredResultRows,
  ToolResultBlock,
  ToolResultContent,
} from './contracts.ts'

export {
  FileResultReferenceStore,
  defaultResultStoreRootDir,
  formatResultRefId,
  parseResultRefId,
  RESULT_REFERENCE_PREFIX,
} from './store.ts'
export type { FileResultReferenceStoreOptions } from './store.ts'

export { projectToolResult, defaultPreviewBudget } from './projection.ts'

export { cacheWarmupBudget, cacheWarmupSnapshot } from './budget.ts'
export type { CacheWarmupDurableHint, CacheWarmupSnapshot, CacheWarmupUsageTotals } from './budget.ts'

export { acpPreviewBudget, clearAcpCounters, observeAcpCounters, resetAcpCountersForTests } from './acp-counters.ts'
export type { AcpCounterSample, AcpCounterStatus, AcpCounterTurnContext } from './acp-counters.ts'

export {
  cacheWarmupHitRatio,
  cacheWarmupUsageReports,
  cacheWarmupUsageSessions,
  cacheWarmupUsageVersion,
  clearCacheWarmupUsage,
  consecutiveWarmupHits,
  isWarmupHitReport,
  recordCacheWarmupUsage,
  resetCacheWarmupForTests,
} from './usage.ts'
export type { CacheWarmupUsageSessionSummary, CacheWarmupUsageState } from './usage.ts'
