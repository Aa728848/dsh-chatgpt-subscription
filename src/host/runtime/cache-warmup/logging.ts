// 日志只接收指标和稳定身份 name/code；原始文本、路径、凭据不得进入部署日志。

export type CacheWarmupExitReason =
  | 'settled'
  | 'dropped'

export interface CacheWarmupProjectionLog {
  readonly event: 'projection'
  readonly session: string
  readonly strategy: string
  readonly changed: boolean
  readonly inputChars: number
  readonly outputChars: number
  readonly omittedChars: number
  readonly warmup?: boolean
  readonly maxChars?: number
  readonly acpCounterStatus?: 'unreported' | 'baseline' | 'observed' | 'reset'
  readonly acpReadDelta?: number
  readonly acpWriteDelta?: number
}

export interface CacheWarmupPageLog {
  readonly event: 'ref-page'
  readonly session: string
  readonly refId: string
  readonly offset: number
  readonly returnedChars: number
  readonly complete: boolean
  readonly nextOffset?: number
}

export interface CacheWarmupReleaseLog {
  readonly event: 'ref-release'
  readonly session: string
  readonly refId: string
  readonly released: boolean
}

export interface CacheWarmupWarmupExitLog {
  readonly event: 'warmup-exit'
  readonly session: string
  readonly reason: CacheWarmupExitReason
  readonly consecutiveHits?: number
  readonly hitRatio?: number
}

export interface CacheWarmupCheckpointLog {
  readonly event: 'checkpoint'
  readonly session: string
  readonly armed: boolean
  readonly notesChars: number
}

export type CacheWarmupLogEvent =
  | CacheWarmupProjectionLog
  | CacheWarmupPageLog
  | CacheWarmupReleaseLog
  | CacheWarmupWarmupExitLog
  | CacheWarmupCheckpointLog

export const CACHE_WARMUP_LOG_PREFIX = '[cache-warmup]'

export interface CacheWarmupLogger {
  info?(message: string): void
  warn?(message: string): void
}

export function formatCacheWarmupLog(event: CacheWarmupLogEvent): string {
  const record: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(event as unknown as Record<string, unknown>)) {
    // 只认三种标量：一次意外塞进来的对象/数组（原文、块数组）会被静默丢掉，
    // 而不是被 JSON.stringify 原样写进日志。
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      record[key] = value
    }
  }
  return CACHE_WARMUP_LOG_PREFIX + ' ' + JSON.stringify(record)
}

export function cacheWarmupErrorLabel(error: unknown): string {
  // 非对象抛出物（`throw 'oops'`、`throw 42`）没有稳定身份：只报 `Error`，
  // 绝不复述那个值本身——它同样可能是一整段原文。
  if (typeof error !== 'object' || error === null) return 'Error'
  const record = error as { readonly name?: unknown, readonly code?: unknown }
  const name = typeof record.name === 'string' && record.name !== '' ? record.name : 'Error'
  const code = typeof record.code === 'string' && record.code !== '' ? record.code : undefined
  return code === undefined ? name : name + '/' + code
}

export function logCacheWarmup(logger: CacheWarmupLogger | undefined, event: CacheWarmupLogEvent): string | undefined {
  const line = formatCacheWarmupLog(event)
  const info = logger?.info
  if (typeof info !== 'function') return undefined
  try {
    info.call(logger, line)
  } catch {
    return undefined
  }
  return line
}
