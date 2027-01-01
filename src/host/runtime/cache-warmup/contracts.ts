// 契约层不依赖 node: 内置模块；分页与预览共用 parseStructuredResultRows，避免判定分叉。

// 预热期 1200 字符约为中文/代码混排 512–1024 token 的保守预算，避免用未验证的大预算冲缓存键。
export const CACHE_WARMUP_DEFAULTS = {
  warmupMaxChars: 1200,
  steadyStateMaxChars: 8000,
  hitRatioThreshold: 0.97,
  consecutiveHitsRequired: 2,
  // 已命中的前缀足够长且一字未掉，新增未命中又很少时，短会话分母效应不应把它误判为失效。
  retainedPrefixMinCachedTokens: 1024,
  retainedPrefixMaxFreshTokens: 256,
  cacheTtlMs: 25 * 60 * 1000,
  maxResultBytes: 8 * 1024 * 1024,
  maxSessionBytes: 64 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  idleRetentionMs: 30 * 24 * 60 * 60 * 1000,
  pageLimitDefault: 64,
  pageLimitMax: 512,
  pageMaxBytesDefault: 16 * 1024,
  // 25 KB 是一次精确补读的硬上限；整页重读会把预览省下的上下文又付一遍。
  pageMaxBytesMax: 25 * 1024,
  maxUsageSessions: 256,
  maxUsageReportsPerSession: 32,
} as const

export interface PreviewBudget {
  maxChars: number
  warmup: boolean
  consecutiveHits: number
  hitRatio: number
  acpCounterStatus?: 'unreported' | 'baseline' | 'observed' | 'reset'
  acpReadDelta?: number
  acpWriteDelta?: number
}

export interface CacheWarmupUsage {
  sessionId: string
  provider?: string
  model?: string
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  totalTokens: number
  at: number
  driftCause?: string
  cacheTtlMs?: number
  blockAlignedContinuation?: boolean
}

export interface ToolResultBlock {
  type: string
  text?: string
  [key: string]: unknown
}

export type ToolResultContent = string | readonly ToolResultBlock[]

export type ProjectionStrategy =
  | 'verbatim-small'
  | 'verbatim-non-text'
  | 'verbatim-unparsed'
  | 'verbatim-source-code'
  | 'verbatim-contract'
  | 'verbatim-subagent-report'
  | 'verbatim-intent'
  | 'verbatim-budget'
  | 'store-unavailable'
  | 'test-success'
  | 'test-failure'
  | 'shell-output'
  | 'program-error'
  | 'grep-results'
  | 'glob-results'
  | 'structured-rows'
  | 'tool-catalog'
  | 'batch-results'
  | 'composite-manifest'
  | 'partial-spill'
  | 'file-outline'
  | 'web-outline'

export interface ProjectionMetrics {
  inputChars: number
  outputChars: number
  omittedChars: number
  strategy: ProjectionStrategy
}

export interface ProjectionResult {
  content: ToolResultContent
  changed: boolean
  metrics: ProjectionMetrics
  refId?: string
  preview?: string
  toolName: string
  sessionId: string
  provider?: string
  at: number
}

export interface ProjectToolResultInput {
  toolName: string
  provider?: string
  sessionId: string
  content: ToolResultContent
  isError?: boolean
  navigation?: boolean
  preserveVerbatim?: boolean
  /** Allow a lossless read-only manifest for independent Code Mode calls. */
  parallelReads?: boolean
  retrievalOnly?: boolean
  budget?: PreviewBudget
  store?: ResultReferenceStore
  at?: number
}

export interface StoredResultReference {
  refId: string
  sessionId: string
  digest: string
  bytes: number
  chars: number
  at: number
  created: boolean
}

export interface ResultPutInput {
  sessionId: string
  content: string
  toolName?: string
  at?: number
}

export interface ResultPageQuery {
  sessionId: string
  refId: string
  offset?: number
  query?: string
  limit?: number
  maxBytes?: number
  fields?: readonly string[]
  equals?: Readonly<Record<string, string>>
}

export interface ResultPageOmitted {
  reason: 'none' | 'bytes' | 'lines' | 'rows'
  chars: number
  lines: number
  rows: number
  bytes: number
}

export interface ResultPage {
  sessionId: string
  refId: string
  mode: 'text' | 'structured'
  content: string
  offset: number
  nextOffset: number | null
  complete: boolean
  omitted: ResultPageOmitted
  totalChars: number
  totalBytes: number
  limit: number
  maxBytes: number
  matched?: boolean
  matchOffset?: number
  fields?: string[]
  totalRows?: number
  matchedRows?: number
}

export interface ResultReferenceStore {
  put(input: ResultPutInput): Promise<StoredResultReference>
  page(input: ResultPageQuery): Promise<ResultPage>
  release(input: { sessionId: string; refId: string }): Promise<boolean>
  /** Delete all stored references owned by a removed session. */
  purgeSession?(sessionId: string): Promise<boolean>
  /** Optional background housekeeping for implementations that persist originals. */
  maintain?(): Promise<void>
}

export type CacheWarmupErrorCode =
  | 'SESSION_INVALID'
  | 'CONTENT_INVALID'
  | 'RESULT_TOO_LARGE'
  | 'STORE_FULL'
  | 'ROOT_INVALID'
  | 'REFERENCE_INVALID'
  | 'SESSION_MISMATCH'
  | 'RESULT_NOT_FOUND'
  | 'RESULT_EXPIRED'
  | 'OFFSET_OUT_OF_RANGE'
  | 'OFFSET_INVALID'
  | 'QUERY_INVALID'
  | 'NOT_STRUCTURED'
  | 'FIELD_UNKNOWN'

export class CacheWarmupStoreError extends Error {
  readonly code: CacheWarmupErrorCode

  constructor(message: string, code: CacheWarmupErrorCode) {
    super(message)
    this.code = code
    this.name = 'CacheWarmupStoreError'
  }
}

export interface StructuredResultRows {
  fields: string[]
  rows: Array<Record<string, string>>
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  const cells: string[] = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!
    if (char === '"') {
      if (quoted && line[index + 1] === '"') {
        current += '"'
        index += 1
      } else {
        quoted = !quoted
      }
      continue
    }
    if (!quoted && char === delimiter) {
      cells.push(current)
      current = ''
      continue
    }
    current += char
  }
  cells.push(current)
  return cells
}

function cellOf(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

function parseJsonLines(lines: readonly string[]): StructuredResultRows | undefined {
  if (lines.length < 5) return undefined
  const fields: string[] = []
  const seen = new Set<string>()
  const rows: Array<Record<string, string>> = []
  let firstKeySet: Set<string> | undefined
  for (const line of lines) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return undefined
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 0) return undefined
    if (firstKeySet === undefined) {
      firstKeySet = new Set(keys)
    } else {
      // 要求每行至少与首行共享一个键，防止完全异构的 JSON 对象（如 read + bash 结果）被拼成稀疏宽表。
      const overlap = keys.some((k) => firstKeySet!.has(k))
      if (!overlap) return undefined
    }
    const row: Record<string, string> = {}
    for (const [key, value] of Object.entries(record)) {
      if (!seen.has(key)) {
        seen.add(key)
        fields.push(key)
      }
      row[key] = cellOf(value)
    }
    rows.push(row)
  }
  if (fields.length === 0) return undefined
  return { fields, rows }
}

function parseDelimitedRows(lines: readonly string[]): StructuredResultRows | undefined {
  if (lines.length < 3) return undefined
  const header = lines[0]!
  const delimiter = header.includes('\t') ? '\t' : header.includes(',') ? ',' : undefined
  if (delimiter === undefined) return undefined
  const fields = splitDelimitedLine(header, delimiter).map((cell) => cell.trim())
  if (fields.length < 2 || fields.some((field) => field === '')) return undefined
  // 表头单元格必须是简短列名（<= 64 字符，不含路径冒号行号、引号、花括号、分号或代码注释），防止把含 \t 的 grep 输出当成表头。
  if (
    fields.some(
      (field) =>
        field.length > 64 ||
        /[:;{}()[\]\\/*'"`]/.test(field) ||
        /^\d+$/.test(field),
    )
  ) {
    return undefined
  }
  if (new Set(fields).size !== fields.length) return undefined
  const rows: Array<Record<string, string>> = []
  for (const line of lines.slice(1)) {
    const cells = splitDelimitedLine(line, delimiter)
    if (cells.length !== fields.length) return undefined
    const row: Record<string, string> = {}
    fields.forEach((field, index) => {
      row[field] = cells[index]!
    })
    rows.push(row)
  }
  return rows.length === 0 ? undefined : { fields, rows }
}

export function parseStructuredResultRows(text: string): StructuredResultRows | undefined {
  const lines = text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
  if (lines.length < 2) return undefined
  return parseJsonLines(lines) ?? parseDelimitedRows(lines)
}
