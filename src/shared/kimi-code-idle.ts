export const IDLE_WARMUP_REASONS = [
  'scheduled', 'warmed', 'disabled', 'changed', 'compaction', 'work', 'unsupported', 'small', 'limit', 'failed',
  'account', 'expired',
] as const
export type IdleWarmupReason = typeof IDLE_WARMUP_REASONS[number]

export interface IdleWarmupSuccess {
  at: number
  count: number
}

export const IDLE_WARMUP_DEFAULTS = {
  idleCacheWarmupMaxCount: 1,
  idleCacheWarmupMaxMinutes: 60,
  idleCacheWarmupMinTokens: 16_384,
} as const
