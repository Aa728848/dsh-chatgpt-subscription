/**
 * Side-effect-free wire DTOs and option literals shared between host and client
 * for adaptive scaffolding, runtime meter, polling guard, and context breakdown.
 */

export type ScaffoldingMode = 'adaptive' | 'full' | 'minimal'
export type ModelStateAnchorSetting = 'auto' | 'recovery' | 'full' | 'off'

export function normalizeModelStateAnchorSetting(value: unknown): ModelStateAnchorSetting {
  return value === 'off' || value === 'recovery' || value === 'full' ? value : 'auto'
}


export type RuntimeMeterMode = 'auto' | 'always' | 'off'

export type ModelCapabilityTier = 'frontier' | 'standard' | 'lightweight'

export type CompactionWatermarkStatus =
  | 'normal'
  | 'soft-milestone'
  | 'soft-cache-expiring'
  | 'hard-limit'

export const SCAFFOLDING_MODES: readonly ScaffoldingMode[] = Object.freeze([
  'adaptive',
  'full',
  'minimal',
])

export const RUNTIME_METER_MODES: readonly RuntimeMeterMode[] = Object.freeze([
  'auto',
  'always',
  'off',
])

export const DEFAULT_SCAFFOLDING_MODE: ScaffoldingMode = 'adaptive'

export const DEFAULT_RUNTIME_METER_MODE: RuntimeMeterMode = 'auto'

export const RUNTIME_CONTEXT_BREAKDOWN_PATH = '/api/dsh-chatgpt-subscription/runtime/context-breakdown'

export const COMPACT_HANDOFF_NOTES_MAX_CHARS = 4000

export interface RuntimeMeterSnapshot {
  readonly sessionId: string
  readonly provider?: string
  readonly model?: string
  readonly contextTokens?: number
  readonly contextWindow?: number
  readonly contextPercent?: number
  /** Reserved completion tokens (explicit request maxTokens or adapter defaultMaxTokens). */
  readonly reservedOutputTokens?: number
  /** Effective DSH compaction threshold ceiling after output reservation and headroom. */
  readonly compactionCeiling?: number
  /** Known cache hit ratio in [0, 1]; omitted when denominator is zero or unavailable. */
  readonly cacheHitRatio?: number
  readonly driftCause?: string
  readonly step: number
  readonly elapsedMs: number
  readonly at: number
}

export type ContextBreakdownBucketKind = 'system' | 'conversation' | 'tool-results' | 'images'

export interface ContextBreakdownBucketDto {
  readonly kind: ContextBreakdownBucketKind
  readonly estimatedTokens: number
  readonly chars: number
  /** Share of estimated total context in [0, 1]. */
  readonly share: number
}

export interface ContextBreakdownToolEntryDto {
  readonly toolName: string
  readonly callId?: string
  readonly target?: string
  readonly estimatedTokens: number
  readonly chars: number
  readonly seq?: number
}

export interface ContextBreakdownSessionSummaryDto {
  readonly sessionId: string
  readonly title?: string
  readonly provider?: string
  readonly model?: string
  readonly capabilityTier?: ModelCapabilityTier
  readonly estimatedContextTokens: number
  readonly contextWindow?: number
  readonly contextPercent?: number
  readonly reservedOutputTokens?: number
  readonly compactionCeiling?: number
  readonly compactionPercent?: number
  readonly cacheHitRatio?: number
  readonly driftCause?: string
  readonly watermarkStatus?: CompactionWatermarkStatus
  readonly compactPhase?: 'off' | 'armed' | 'compacting'
  readonly handoffNotes?: string
  readonly updatedAt: number
}

/** Successful, measurable local replacements since plugin load. Counts exclude the untouched tail. */
export interface CompactionStatsDto {
  readonly count: number
  readonly rollingCount: number
  readonly lastInputTokens: number
  readonly lastSummaryTokens: number
  readonly lastRetainedTokens: number
  readonly lastIntervalMs?: number
}

export interface ContextBreakdownToolResultLimitsDto {
  readonly thresholdChars: number
  readonly headChars: number
  readonly tailChars: number
}

/** Extra fields from the latest compaction/summary record; absent on older events. */
export interface ContextBreakdownSummaryDiagnosticsDto {
  readonly summaryEventSeq?: number
  readonly omittedCount?: number
  /** Sorted, deduplicated omitted sequence numbers (bounded to MAX_CONTEXT_OMITTED_STORED). */
  readonly omittedSeqs?: readonly number[]
  readonly toolResultLimits?: ContextBreakdownToolResultLimitsDto
}

/** Provider-issued identifiers read from one real session record's finish/failure metadata. */
export interface ContextBreakdownRequestTraceDto {
  readonly requestId?: string
  readonly traceId?: string
  readonly turn?: number
  readonly step?: number
  readonly eventSeq?: number
}

export const MAX_CONTEXT_OMITTED_STORED = 256

export interface ContextBreakdownDetailDto {
  readonly summary: ContextBreakdownSessionSummaryDto
  readonly compactionStats?: CompactionStatsDto
  readonly summaryDiagnostics?: ContextBreakdownSummaryDiagnosticsDto
  readonly requestTrace?: ContextBreakdownRequestTraceDto
  readonly buckets: readonly ContextBreakdownBucketDto[]
  readonly topTools: readonly ContextBreakdownToolEntryDto[]
  readonly totalEstimatedTokens: number
  readonly eventCount: number
}

export interface ContextBreakdownResponseDto {
  readonly sessions: readonly ContextBreakdownSessionSummaryDto[]
  readonly selectedSessionId?: string
  readonly selected?: ContextBreakdownDetailDto
}
