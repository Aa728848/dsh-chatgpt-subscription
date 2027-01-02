// 文件名是原文字节的 sha256；原文原样保存，淘汰只删具体文件，历史 preview 与存储生命周期无关。

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import {
  CACHE_WARMUP_DEFAULTS,
  CacheWarmupStoreError,
  parseStructuredResultRows,
  type ResultPage,
  type ResultPageQuery,
  type ResultPutInput,
  type ResultReferenceStore,
  type StoredResultReference,
} from './contracts.ts'

const SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

const REFERENCE_PATTERN = /^ref:\/\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([0-9a-f]{64})$/

export const RESULT_REFERENCE_PREFIX = 'ref://'

const RESULT_SUFFIX = '.txt'

const TMP_MARKER = '.tmp.'

const STALE_RESULT_TEMP_MS = 10 * 60 * 1000

export function formatResultRefId(sessionId: string, digest: string): string {
  return `${RESULT_REFERENCE_PREFIX}${sessionId}/${digest}`
}

export function parseResultRefId(refId: string): { sessionId: string; digest: string } | undefined {
  if (typeof refId !== 'string') return undefined
  const match = REFERENCE_PATTERN.exec(refId)
  if (match === null) return undefined
  return { sessionId: match[1]!, digest: match[2]! }
}

export interface FileResultReferenceStoreOptions {
  rootDir?: string
  maxResultBytes?: number
  maxSessionBytes?: number
  maxTotalBytes?: number
  idleRetentionMs?: number
  ttlMs?: number
  now?: () => number
}

export function defaultResultStoreRootDir(): string {
  return path.join(dshHomeDir(), 'storages', 'cache-warmup')
}

function assertSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || !SESSION_PATTERN.test(sessionId)) {
    throw new CacheWarmupStoreError('session id is not a single safe path segment', 'SESSION_INVALID')
  }
  return sessionId
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return CACHE_WARMUP_DEFAULTS.pageLimitDefault
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  return Math.min(rounded, CACHE_WARMUP_DEFAULTS.pageLimitMax)
}

function clampMaxBytes(maxBytes: number | undefined): number {
  if (maxBytes === undefined || !Number.isFinite(maxBytes)) return CACHE_WARMUP_DEFAULTS.pageMaxBytesDefault
  const rounded = Math.floor(maxBytes)
  if (rounded < 1) return 1
  return Math.min(rounded, CACHE_WARMUP_DEFAULTS.pageMaxBytesMax)
}

function usesEscapedNewlines(text: string): boolean {
  if (text.length < 4) return false
  let realNewlines = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      realNewlines += 1
      if (realNewlines > 2) return false
    }
  }
  return text.includes('\\n')
}

function isEscapedNewlineAt(text: string, index: number): boolean {
  let backslashes = 0
  for (let cursor = index - 1; cursor >= 0 && text.charCodeAt(cursor) === 92; cursor -= 1) {
    backslashes += 1
  }
  return (backslashes & 1) === 1
}

function countLines(text: string, escapedMode = usesEscapedNewlines(text)): number {
  if (text === '') return 0
  let lines = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 10) {
      lines += 1
    } else if (escapedMode && code === 110 && isEscapedNewlineAt(text, index)) {
      lines += 1
    }
  }
  const endsWithNewline =
    text.endsWith('\n') || (escapedMode && text.endsWith('n') && isEscapedNewlineAt(text, text.length - 1))
  return endsWithNewline ? lines : lines + 1
}

function findLineStartByte(buffer: Buffer, fromByte: number, escapedMode: boolean): number {
  for (let cursor = fromByte - 1; cursor >= 0; cursor -= 1) {
    const byte = buffer[cursor]
    if (byte === 0x0a) return cursor + 1
    if (escapedMode && byte === 0x6e) {
      let backslashes = 0
      for (let probe = cursor - 1; probe >= 0 && buffer[probe] === 0x5c; probe -= 1) {
        backslashes += 1
      }
      if ((backslashes & 1) === 1) return cursor + 1
    }
  }
  return 0
}

export function pageHistoryText(input: ResultPageQuery, text: string): ResultPage {
  if (input.fields !== undefined || input.equals !== undefined) {
    throw new CacheWarmupStoreError('history supports text paging only', 'NOT_STRUCTURED')
  }
  return pageText({ sessionId: input.sessionId, refId: input.refId, text, buffer: Buffer.from(text),
    offset: input.offset ?? 0, limit: clampLimit(input.limit), maxBytes: clampMaxBytes(input.maxBytes), query: input.query })
}

function pageText(args: {
  sessionId: string
  refId: string
  text: string
  buffer: Buffer
  offset: number
  limit: number
  maxBytes: number
  query?: string
}): ResultPage {
  const { sessionId, refId, text, buffer, offset, limit, maxBytes, query } = args
  const totalBytes = buffer.length
  if (!Number.isInteger(offset) || offset < 0) {
    throw new CacheWarmupStoreError('offset must be a non-negative integer byte offset', 'OFFSET_OUT_OF_RANGE')
  }
  if (offset > totalBytes) {
    throw new CacheWarmupStoreError(
      `offset ${offset} is past the ${totalBytes}-byte result (valid range: 0..${totalBytes})`,
      'OFFSET_OUT_OF_RANGE',
    )
  }
  if (offset < totalBytes && (buffer[offset]! & 0xc0) === 0x80) {
    let aligned = offset
    while (aligned > 0 && (buffer[aligned]! & 0xc0) === 0x80) aligned -= 1
    throw new CacheWarmupStoreError(
      `offset ${offset} is not on a UTF-8 character boundary (${totalBytes} bytes); retry at byte offset ${aligned}`,
      'OFFSET_INVALID',
    )
  }

  const escapedMode = usesEscapedNewlines(text)
  let sliceOffset = offset
  let matchMeta: { matched: boolean; matchOffset?: number } | undefined

  if (query !== undefined) {
    const queryBytes = Buffer.from(query, 'utf8')
    const hitByteOffset = offset === totalBytes ? -1 : buffer.indexOf(queryBytes, offset)
    if (hitByteOffset < 0) {
      return {
        sessionId,
        refId,
        mode: 'text',
        content: '',
        offset,
        nextOffset: null,
        complete: true,
        matched: false,
        omitted: { reason: 'none', chars: 0, lines: 0, rows: 0, bytes: 0 },
        totalChars: text.length,
        totalBytes,
        limit,
        maxBytes,
      }
    }
    const lineStartByte = findLineStartByte(buffer, hitByteOffset, escapedMode)
    const maxLeadBytes = maxBytes >= 8 ? Math.min(2048, Math.floor(maxBytes / 4)) : 0
    sliceOffset = lineStartByte
    if (hitByteOffset - lineStartByte > maxLeadBytes) {
      let pos = hitByteOffset - maxLeadBytes
      while (pos < hitByteOffset && (buffer[pos]! & 0xc0) === 0x80) {
        pos += 1
      }
      sliceOffset = pos
    }
    matchMeta = { matched: true, matchOffset: hitByteOffset }
  }

  const rest = sliceOffset === 0 ? text : new TextDecoder('utf-8').decode(buffer.subarray(sliceOffset))
  let content = ''
  let contentBytes = 0
  let lines = 0
  let stoppedByBytes = false
  let stoppedByLines = false
  for (const char of rest) {
    const charBytes = Buffer.byteLength(char, 'utf8')
    if (lines >= limit) {
      stoppedByLines = true
      break
    }
    if (contentBytes + charBytes > maxBytes) {
      // 宁可让这一页略微超过预算，也要整字符返回：绝不在字符中间切断。
      if (content === '') {
        content = char
        contentBytes = charBytes
      }
      stoppedByBytes = true
      break
    }
    content += char
    contentBytes += charBytes
    if (char === '\n') {
      lines += 1
    } else if (escapedMode && char === 'n' && isEscapedNewlineAt(content, content.length - 1)) {
      lines += 1
    }
  }

  const consumedBytes = Buffer.byteLength(content, 'utf8')
  const nextOffset = sliceOffset + consumedBytes
  const complete = nextOffset >= totalBytes
  const remaining = rest.slice(content.length)
  return {
    sessionId,
    refId,
    mode: 'text',
    content,
    offset: sliceOffset,
    nextOffset: complete ? null : nextOffset,
    complete,
    ...(matchMeta ?? {}),
    omitted: {
      reason: complete ? 'none' : stoppedByBytes ? 'bytes' : stoppedByLines ? 'lines' : 'bytes',
      chars: remaining.length,
      lines: countLines(remaining, escapedMode),
      rows: 0,
      bytes: Buffer.byteLength(remaining, 'utf8'),
    },
    totalChars: text.length,
    totalBytes,
    limit,
    maxBytes,
  }
}

function pageStructured(args: {
  sessionId: string
  refId: string
  text: string
  buffer: Buffer
  offset: number
  limit: number
  maxBytes: number
  fields?: readonly string[]
  equals?: Readonly<Record<string, string>>
}): ResultPage {
  const { sessionId, refId, text, buffer, offset, limit, maxBytes } = args
  const parsed = parseStructuredResultRows(text)
  if (parsed === undefined) {
    throw new CacheWarmupStoreError('stored result is not reliably structured rows', 'NOT_STRUCTURED')
  }
  const requested = args.fields === undefined ? [...parsed.fields] : [...args.fields]
  for (const field of requested) {
    if (!parsed.fields.includes(field)) {
      throw new CacheWarmupStoreError(`unknown field "${field}"`, 'FIELD_UNKNOWN')
    }
  }
  const equals = args.equals ?? {}
  for (const key of Object.keys(equals)) {
    if (!parsed.fields.includes(key)) {
      throw new CacheWarmupStoreError(`unknown field "${key}"`, 'FIELD_UNKNOWN')
    }
  }
  const matched = parsed.rows.filter((row) =>
    Object.entries(equals).every(([key, value]) => (row[key] ?? '') === value),
  )
  if (!Number.isInteger(offset) || offset < 0) {
    throw new CacheWarmupStoreError('offset must be a non-negative integer row index', 'OFFSET_OUT_OF_RANGE')
  }
  if (offset > matched.length) {
    throw new CacheWarmupStoreError(`offset ${offset} is past the ${matched.length}-row result`, 'OFFSET_OUT_OF_RANGE')
  }

  const project = (row: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const field of requested) out[field] = row[field] ?? ''
    return out
  }
  const serialized = (row: Record<string, string>): string => JSON.stringify(project(row))
  const selected: string[] = []
  let bytes = 0
  let index = offset
  let hitByteCap = false
  while (index < matched.length && selected.length < limit) {
    const line = serialized(matched[index]!)
    const lineBytes = Buffer.byteLength(line, 'utf8') + (selected.length === 0 ? 0 : 1)
    if (bytes + lineBytes > maxBytes && selected.length > 0) {
      hitByteCap = true
      break
    }
    if (lineBytes > maxBytes) hitByteCap = true
    selected.push(line)
    bytes += lineBytes
    index += 1
  }

  const remainingRows = matched.slice(index)
  const remainingText = remainingRows.map(serialized).join('\n')
  const complete = index >= matched.length
  return {
    sessionId,
    refId,
    mode: 'structured',
    content: selected.join('\n'),
    offset,
    nextOffset: complete ? null : index,
    complete,
    omitted: {
      reason: complete ? 'none' : hitByteCap ? 'bytes' : 'rows',
      chars: remainingText.length,
      lines: remainingRows.length,
      rows: remainingRows.length,
      bytes: Buffer.byteLength(remainingText, 'utf8'),
    },
    totalChars: text.length,
    totalBytes: buffer.length,
    limit,
    maxBytes,
    fields: requested,
    totalRows: parsed.rows.length,
    matchedRows: matched.length,
  }
}

export class FileResultReferenceStore implements ResultReferenceStore {
  private readonly options: FileResultReferenceStoreOptions
  private resolvedRootDir: string | undefined

  constructor(options: FileResultReferenceStoreOptions = {}) {
    this.options = { ...options }
  }

  rootDir(): string {
    const configured = this.options.rootDir
    if (configured !== undefined && configured.trim() !== '') return path.resolve(configured)
    if (this.resolvedRootDir === undefined) this.resolvedRootDir = path.resolve(defaultResultStoreRootDir())
    return this.resolvedRootDir
  }

  private maxResultBytes(): number {
    const value = this.options.maxResultBytes
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : CACHE_WARMUP_DEFAULTS.maxResultBytes
  }

  private maxSessionBytes(): number {
    const value = this.options.maxSessionBytes
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : CACHE_WARMUP_DEFAULTS.maxSessionBytes
  }

  private maxTotalBytes(): number {
    const value = this.options.maxTotalBytes
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : CACHE_WARMUP_DEFAULTS.maxTotalBytes
  }

  private idleRetentionMs(): number {
    const value = this.options.idleRetentionMs
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : CACHE_WARMUP_DEFAULTS.idleRetentionMs
  }

  private now(): number {
    return this.options.now === undefined ? Date.now() : this.options.now()
  }

  private sessionDir(sessionId: string): string {
    return path.join(this.rootDir(), sessionId)
  }

  private fileFor(sessionId: string, digest: string): string {
    return path.join(this.sessionDir(sessionId), digest + RESULT_SUFFIX)
  }

  private async touch(file: string): Promise<void> {
    const at = new Date(this.now())
    await fs.utimes(file, at, at).catch(() => undefined)
  }

  async put(input: ResultPutInput): Promise<StoredResultReference> {
    const sessionId = assertSessionId(input.sessionId)
    if (typeof input.content !== 'string') {
      throw new CacheWarmupStoreError('content must be a string', 'CONTENT_INVALID')
    }
    const bytes = Buffer.from(input.content, 'utf8')
    const maxResultBytes = this.maxResultBytes()
    if (bytes.length > maxResultBytes) {
      throw new CacheWarmupStoreError(
        `result is ${bytes.length} bytes, above the ${maxResultBytes}-byte single-result limit`,
        'RESULT_TOO_LARGE',
      )
    }
    const maxTotalBytes = this.maxTotalBytes()
    if (bytes.length > maxTotalBytes) {
      throw new CacheWarmupStoreError(
        `result is ${bytes.length} bytes, above the ${maxTotalBytes}-byte total store limit`,
        'STORE_FULL',
      )
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    const refId = formatResultRefId(sessionId, digest)
    const at = input.at ?? this.now()
    const target = this.fileFor(sessionId, digest)

    const existing = await fs.stat(target).catch(() => undefined)
    if (existing !== undefined && existing.isFile()) {
      await this.touch(target)
      await this.maintain(target).catch(() => undefined)
      return { refId, sessionId, digest, bytes: existing.size, chars: input.content.length, at, created: false }
    }

    await fs.mkdir(this.sessionDir(sessionId), { recursive: true, mode: 0o700 })
    await this.enforceSessionBudget(this.sessionDir(sessionId), bytes.length, target)
    const tmp = path.join(
      this.sessionDir(sessionId),
      `${digest}.${process.pid}.${randomUUID()}${TMP_MARKER}`,
    )
    try {
      await fs.writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' })
      await fs.chmod(tmp, 0o600).catch(() => undefined)
      await fs.rename(tmp, target)
    } finally {
      await fs.unlink(tmp).catch(() => undefined)
    }
    await fs.chmod(target, 0o600).catch(() => undefined)
    await this.touch(target)
    await this.maintain(target).catch(() => undefined)
    return { refId, sessionId, digest, bytes: bytes.length, chars: input.content.length, at, created: true }
  }

  /**
   * Bound the whole store, not just one session: expire sessions whose newest
   * reference is idle, then evict the least recently used surviving files until
   * the global byte budget fits. mtime is the durable LRU stamp because page and
   * duplicate writes refresh it. Only known result/temp names are ever deleted;
   * directories are removed with non-recursive rmdir after they are empty.
   */
  async maintain(protectedPath?: string): Promise<void> {
    const root = this.rootDir()
    let sessionEntries
    try {
      sessionEntries = await fs.readdir(root, { withFileTypes: true })
    } catch {
      return
    }
    const now = this.now()
    const idleRetentionMs = this.idleRetentionMs()
    const files: Array<{ file: string; sessionDir: string; size: number; mtime: number }> = []
    const newestBySession = new Map<string, number>()
    const trimmedSessions = new Set<string>()
    for (const session of sessionEntries) {
      if (!session.isDirectory()) continue
      const sessionDir = path.join(root, session.name)
      let entries
      try {
        entries = await fs.readdir(sessionDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const file = path.join(sessionDir, entry.name)
        const stats = await fs.stat(file).catch(() => undefined)
        if (stats === undefined) continue
        if (entry.name.endsWith(TMP_MARKER)) {
          if (now - stats.mtimeMs > STALE_RESULT_TEMP_MS) {
            await fs.unlink(file).catch(() => undefined)
            trimmedSessions.add(sessionDir)
          }
          continue
        }
        if (!entry.name.endsWith(RESULT_SUFFIX)) continue
        files.push({ file, sessionDir, size: stats.size, mtime: stats.mtimeMs })
        newestBySession.set(sessionDir, Math.max(newestBySession.get(sessionDir) ?? 0, stats.mtimeMs))
      }
    }
    let total = files.reduce((sum, file) => sum + file.size, 0)
    const expired = (file: { sessionDir: string }): boolean =>
      now - (newestBySession.get(file.sessionDir) ?? 0) > idleRetentionMs
    for (const file of files) {
      if (!expired(file) || file.file === protectedPath) continue
      try {
        await fs.unlink(file.file)
        total -= file.size
        trimmedSessions.add(file.sessionDir)
      } catch {
        // A concurrent release or eviction already removed it.
      }
    }
    if (total > this.maxTotalBytes()) {
      const candidates = files.filter((file) => !expired(file)).sort((left, right) => left.mtime - right.mtime)
      for (const file of candidates) {
        if (total <= this.maxTotalBytes()) break
        if (file.file === protectedPath) continue
        try {
          await fs.unlink(file.file)
          total -= file.size
          trimmedSessions.add(file.sessionDir)
        } catch {
          // A concurrent release or eviction already removed it.
        }
      }
    }
    // Only directories this pass actually trimmed are candidates, so an empty
    // directory just created by a concurrent put is never removed under it.
    for (const directory of trimmedSessions) await fs.rmdir(directory).catch(() => undefined)
  }

  private async enforceSessionBudget(dir: string, incoming: number, keep: string): Promise<void> {
    const budget = this.maxSessionBytes()
    if (incoming > budget) {
      throw new CacheWarmupStoreError(
        `result is ${incoming} bytes, above the ${budget}-byte per-session limit`,
        'STORE_FULL',
      )
    }
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const files: Array<{ file: string; size: number; mtime: number }> = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(RESULT_SUFFIX)) continue
      const file = path.join(dir, entry.name)
      if (file === keep) continue
      const stats = await fs.stat(file).catch(() => undefined)
      if (stats === undefined) continue
      files.push({ file, size: stats.size, mtime: stats.mtimeMs })
    }
    let total = files.reduce((sum, file) => sum + file.size, 0)
    if (total + incoming <= budget) return
    files.sort((left, right) => left.mtime - right.mtime)
    for (const file of files) {
      if (total + incoming <= budget) break
      await fs.rm(file.file, { force: true }).catch(() => undefined)
      total -= file.size
    }
  }

  async page(input: ResultPageQuery): Promise<ResultPage> {
    const sessionId = assertSessionId(input.sessionId)
    const parsed = parseResultRefId(input.refId)
    if (parsed === undefined) {
      throw new CacheWarmupStoreError('reference is not one this store issues', 'REFERENCE_INVALID')
    }
    if (parsed.sessionId !== sessionId) {
      throw new CacheWarmupStoreError('reference does not belong to this session', 'SESSION_MISMATCH')
    }
    const file = this.fileFor(sessionId, parsed.digest)
    const stats = await fs.stat(file).catch(() => undefined)
    if (stats === undefined || !stats.isFile()) {
      throw new CacheWarmupStoreError('stored result is missing; it was released or evicted', 'RESULT_NOT_FOUND')
    }
    const ttlMs = this.options.ttlMs
    if (ttlMs !== undefined && ttlMs > 0 && this.now() - stats.mtimeMs > ttlMs) {
      throw new CacheWarmupStoreError('stored result expired', 'RESULT_EXPIRED')
    }
    if (input.query !== undefined && (typeof input.query !== 'string' || input.query.length === 0)) {
      throw new CacheWarmupStoreError('query must be a non-empty string', 'QUERY_INVALID')
    }
    const buffer = await fs.readFile(file)
    const text = new TextDecoder('utf-8').decode(buffer)
    const limit = clampLimit(input.limit)
    const maxBytes = clampMaxBytes(input.maxBytes)
    const offset = input.offset ?? 0
    let page: ResultPage
    if (input.fields !== undefined || input.equals !== undefined) {
      if (input.query !== undefined) {
        throw new CacheWarmupStoreError(
          'query applies to text mode only; omit fields and equals when using query',
          'QUERY_INVALID',
        )
      }
      page = pageStructured({
        sessionId,
        refId: input.refId,
        text,
        buffer,
        offset,
        limit,
        maxBytes,
        fields: input.fields,
        equals: input.equals,
      })
    } else {
      page = pageText({ sessionId, refId: input.refId, text, buffer, offset, limit, maxBytes, query: input.query })
    }
    await this.touch(file)
    return page
  }

  async release(input: { sessionId: string; refId: string }): Promise<boolean> {
    const sessionId = assertSessionId(input.sessionId)
    const parsed = parseResultRefId(input.refId)
    if (parsed === undefined) {
      throw new CacheWarmupStoreError('reference is not one this store issues', 'REFERENCE_INVALID')
    }
    if (parsed.sessionId !== sessionId) {
      throw new CacheWarmupStoreError('reference does not belong to this session', 'SESSION_MISMATCH')
    }
    const file = this.fileFor(sessionId, parsed.digest)
    const exists = await fs.stat(file).catch(() => undefined)
    if (exists === undefined || !exists.isFile()) return false
    try {
      await fs.rm(file, { force: true })
      return true
    } catch {
      return false
    }
  }

  async purgeSession(sessionId: string): Promise<boolean> {
    const safeSessionId = assertSessionId(sessionId)
    const sessionDir = path.join(this.rootDir(), safeSessionId)
    const exists = await fs.stat(sessionDir).catch(() => undefined)
    if (exists === undefined || !exists.isDirectory()) return false
    await fs.rm(sessionDir, { recursive: true, force: true })
    return true
  }
}
