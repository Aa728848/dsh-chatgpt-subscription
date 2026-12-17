import { randomBytes } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { CorruptStoredDocumentError } from './token-store.ts'
import { CredentialReadCache, keyringCredentialIdentity } from '../../common/credential-read-cache.ts'
import type { CredentialStore } from './token-store.ts'
import { t } from '../../common/i18n/index.ts'

function unavailable(): string {
  return t('storage.secretServiceUnavailable')
}

function invalid(): string {
  return t('storage.secretServiceInvalid')
}

export interface SecretServiceAvailability {
  available: boolean
  reason?: string
  /** A timeout, launch failure or killed helper does not prove the keyring itself is absent. */
  transient?: boolean
}

/**
 * `secret-tool` is a process per lookup and one settings request performs
 * several; a keyring has no mtime, so this short bucket avoids repeated spawns
 * while staying below the 60 s polling interval.
 */
const KEYRING_READ_CACHE_TTL_MS = 15_000

/**
 * `secret-tool` reads stdin into a fixed 8192-byte buffer and silently stores
 * truncated bytes with exit 0 past the limit, so oversized payloads are split
 * into shards under that limit.
 */
const SECRET_TOOL_STDIN_LIMIT = 8192

/** Base64 is ASCII, so 7000 characters stay comfortably below the stdin limit. */
const SHARD_PAYLOAD_SIZE = 7000

/** Bounds lookups for a corrupt envelope; 128 shards still hold ~650 KiB. */
const MAX_SHARDS = 128

/** A normally instantaneous helper may need longer on a loaded host; a short timeout looks like a missing keyring. */
export const SECRET_TOOL_TIMEOUT_MS = 20_000

/** Bound process fan-out so bursts of reads cannot exhaust the host and turn into keyring failures. */
export const SECRET_TOOL_MAX_CONCURRENCY = 4

/** Lookups are safe to retry; writes are not, because a failed helper may already have stored the value. */
const LOOKUP_ATTEMPTS = 3
const LOOKUP_RETRY_DELAY_MS = 150

/** Marks a primary entry as the envelope of a chunked value. */
const ENVELOPE_KEY = '__dshChunked'

/**
 * Commit record in the primary entry; `gen` tags its shards so an interrupted
 * save leaves the previous envelope untouched.
 */
interface ChunkEnvelope {
  gen: string
  chunks: number
  bytes: number
}

/** Malformed envelope data is invalid storage, not a plain value. */
function envelopeFrom(parsed: unknown): ChunkEnvelope | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const marker = (parsed as Record<string, unknown>)[ENVELOPE_KEY]
  if (marker === undefined) return null
  if (typeof marker !== 'object' || marker === null) throw new CorruptStoredDocumentError(invalid())
  const { gen, chunks, bytes } = marker as Record<string, unknown>
  if (typeof gen !== 'string' || gen === ''
    || typeof chunks !== 'number' || !Number.isInteger(chunks) || chunks < 1 || chunks > MAX_SHARDS
    || typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0) {
    throw new CorruptStoredDocumentError(invalid())
  }
  return { gen, chunks, bytes }
}

/** Secrets travel over stdin/stdout; arguments contain only lookup attributes. */
export class SecretServiceCredentialStore<T> implements CredentialStore<T> {
  private readonly cache = new CredentialReadCache<T>(
    () => keyringCredentialIdentity(KEYRING_READ_CACHE_TTL_MS),
  )

  private readonly service: string
  private readonly account: string
  private readonly parse: (value: unknown) => T

  constructor(service: string, account: string, parse: (value: unknown) => T) {
    this.service = service
    this.account = account
    this.parse = parse
  }

  /**
   * The keyring manager label comes from the entry's own service attribute, so
   * pools stay distinguishable; it is display-only and old entries keep working.
   */
  private get label(): string {
    return `DSH ${this.service}`
  }

  private attributes(): string[] {
    return ['service', this.service, 'account', this.account]
  }

  /** Exact matching keeps a primary value and its shards from colliding. */
  private shardAttributes(gen: string, index: number): string[] {
    return ['service', this.service, 'account', `${this.account}#${gen}#${index}`]
  }

  /**
   * One lookup answers whether Secret Service exists: a missing entry exits 1 with
   * empty stderr, proving the daemon answered. A missing tool/bus or locked keyring
   * fails explicitly. Never throws because this is a fallback-chain probe.
   */
  async ping(): Promise<SecretServiceAvailability> {
    try {
      const result = await lookupSecretTool(['lookup', ...this.attributes()])
      if (result.code === 0 || (result.code === 1 && !result.hasStderr)) return { available: true }
      return { available: false, reason: unavailable() }
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : String(error),
        ...(isTransientSecretToolError(error) ? { transient: true } : {}),
      }
    }
  }

  async load(): Promise<T | null> {
    return this.cache.load(async () => {
      const result = await lookupSecretTool(['lookup', ...this.attributes()])
      if (result.code === 1 && !result.hasStderr && result.stdout === '') return null
      if (result.code !== 0) throw new Error(unavailable())
      let parsed: unknown
      try {
        parsed = JSON.parse(result.stdout) as unknown
      } catch {
        throw new CorruptStoredDocumentError(invalid())
      }
      const envelope = envelopeFrom(parsed)
      if (envelope === null) {
        try {
          return this.parse(parsed)
        } catch {
          throw new CorruptStoredDocumentError(invalid())
        }
      }
      const pieces: string[] = []
      for (let index = 0; index < envelope.chunks; index += 1) {
        const shard = await lookupSecretTool(['lookup', ...this.shardAttributes(envelope.gen, index)])
        if (shard.code !== 0) {
          // A missing shard is corrupt data; a keyring refusal is not, or a transient
          // outage would let recovery overwrite the live pool.
          if (shard.code === 1 && !shard.hasStderr && shard.stdout === '') {
            throw new CorruptStoredDocumentError(invalid())
          }
          throw new Error(unavailable())
        }
        pieces.push(shard.stdout)
      }
      try {
        // The decoder skips whitespace, so the byte count proves the reassembled payload.
        const decoded = Buffer.from(pieces.join(''), 'base64')
        if (decoded.length !== envelope.bytes) throw new Error('shard byte count mismatch')
        return this.parse(JSON.parse(decoded.toString('utf8')) as unknown)
      } catch {
        throw new CorruptStoredDocumentError(invalid())
      }
    })
  }

  async save(value: T): Promise<void> {
    const payload = JSON.stringify(value)
    const bytes = Buffer.byteLength(payload, 'utf8')
    // Read the previous envelope before overwriting: its shard generation goes stale.
    const stale = await this.storedEnvelope()
    if (bytes < SECRET_TOOL_STDIN_LIMIT) {
      const result = await runSecretTool(['store', '--label=' + this.label, ...this.attributes()], payload)
      if (result.code !== 0) throw new Error(unavailable())
    } else {
      await this.saveChunked(payload, bytes)
    }
    if (stale !== null) await this.clearShards(stale.gen, stale.chunks)
    this.cache.invalidate()
  }

  /**
   * Write shards under a fresh generation first, the primary envelope last. The
   * primary is the commit point, so an interrupted save leaves the old value whole.
   */
  private async saveChunked(payload: string, bytes: number): Promise<void> {
    const encoded = Buffer.from(payload, 'utf8').toString('base64')
    const chunks = Math.ceil(encoded.length / SHARD_PAYLOAD_SIZE)
    if (chunks > MAX_SHARDS) throw new Error(t('storage.secretServiceTooLarge'))
    const gen = randomBytes(6).toString('hex')
    for (let index = 0; index < chunks; index += 1) {
      const piece = encoded.slice(index * SHARD_PAYLOAD_SIZE, (index + 1) * SHARD_PAYLOAD_SIZE)
      const shard = await runSecretTool(
        ['store', '--label=' + this.label, ...this.shardAttributes(gen, index)],
        piece,
      )
      if (shard.code !== 0) {
        await this.clearShards(gen, index)
        throw new Error(unavailable())
      }
    }
    const envelope: ChunkEnvelope = { gen, chunks, bytes }
    const commit = await runSecretTool(
      ['store', '--label=' + this.label, ...this.attributes()],
      JSON.stringify({ [ENVELOPE_KEY]: envelope }),
    )
    if (commit.code !== 0) {
      await this.clearShards(gen, chunks)
      throw new Error(unavailable())
    }
  }

  /**
   * Missing, plain and malformed values carry no shard envelope to clean up. A
   * failed lookup is different: saving then could orphan the old generation.
   */
  private async storedEnvelope(): Promise<ChunkEnvelope | null> {
    const probe = await lookupSecretTool(['lookup', ...this.attributes()])
    if (probe.code === 1 && !probe.hasStderr && probe.stdout === '') return null
    if (probe.code !== 0) throw new Error(unavailable())
    try {
      return envelopeFrom(JSON.parse(probe.stdout) as unknown)
    } catch {
      return null
    }
  }

  /**
   * Missing shards are normal: `secret-tool` exits 1 with empty stderr, and some
   * versions segfault when clearing a missing entry, so neither is an error.
   */
  private async clearShards(gen: string, chunks: number): Promise<void> {
    for (let index = 0; index < chunks; index += 1) {
      try {
        const result = await runSecretTool(['clear', ...this.shardAttributes(gen, index)])
        if (result.code !== 0 && !(result.code === 1 && !result.hasStderr)) return
      } catch {
        // Cleanup is best-effort: an orphaned shard costs space but never answers a lookup.
        return
      }
    }
  }

  async clear(): Promise<void> {
    // Probe first: the envelope names the shard generation, and a missing entry needs
    // no clear (also avoiding the secret-tool segfault noted above).
    const probe = await lookupSecretTool(['lookup', ...this.attributes()])
    if (probe.code !== 0 && !(probe.code === 1 && !probe.hasStderr)) throw new Error(unavailable())
    if (probe.code === 0) {
      let envelope: ChunkEnvelope | null = null
      try {
        envelope = envelopeFrom(JSON.parse(probe.stdout) as unknown)
      } catch {
        envelope = null
      }
      if (envelope !== null) await this.clearShards(envelope.gen, envelope.chunks)
      const result = await runSecretTool(['clear', ...this.attributes()])
      if (result.code !== 0 && !(result.code === 1 && !result.hasStderr)) throw new Error(unavailable())
    }
    this.cache.invalidate()
  }
}

interface SecretToolResult {
  code: number
  stdout: string
  hasStderr: boolean
}

function busy(): string {
  return t('storage.secretServiceBusy')
}

class SecretToolError extends Error {
  readonly transient: boolean

  constructor(transient: boolean) {
    super(transient ? busy() : unavailable())
    this.name = 'SecretToolError'
    this.transient = transient
  }
}

function isTransientSecretToolError(error: unknown): boolean {
  return error instanceof SecretToolError && error.transient
}

function isTransientSpawnError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  if (typeof code !== 'string') return false
  return !['ENOENT', 'EACCES', 'EPERM', 'EINVAL', 'ENOTDIR', 'ENOEXEC'].includes(code)
}

let activeSecretToolProcesses = 0
const secretToolWaiters: Array<() => void> = []

async function withSecretToolSlot<T>(operation: () => Promise<T>): Promise<T> {
  if (activeSecretToolProcesses < SECRET_TOOL_MAX_CONCURRENCY) {
    activeSecretToolProcesses += 1
  } else {
    await new Promise<void>((resolve) => { secretToolWaiters.push(resolve) })
  }
  try {
    return await operation()
  } finally {
    const next = secretToolWaiters.shift()
    if (next === undefined) activeSecretToolProcesses -= 1
    else next()
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/** Retry only read-only lookups: a slow or failed helper must recover before a caller reports the keyring missing. */
async function lookupSecretTool(args: string[]): Promise<SecretToolResult> {
  let lastResult: SecretToolResult | undefined
  for (let attempt = 0; attempt < LOOKUP_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await wait(LOOKUP_RETRY_DELAY_MS * attempt)
    try {
      const result = await runSecretTool(args)
      if (result.code === 0 || (result.code === 1 && !result.hasStderr)) return result
      lastResult = result
    } catch (error) {
      if (!isTransientSecretToolError(error) || attempt + 1 === LOOKUP_ATTEMPTS) throw error
    }
  }
  if (lastResult !== undefined) return lastResult
  throw new SecretToolError(true)
}

function runSecretTool(args: string[], stdin = ''): Promise<SecretToolResult> {
  return withSecretToolSlot(() => new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn('secret-tool', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams
    } catch (error) {
      reject(new SecretToolError(isTransientSpawnError(error)))
      return
    }
    let stdout = ''
    let stderrLength = 0
    let settled = false
    const finish = (error?: Error, result?: SecretToolResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== undefined) reject(error)
      else resolve(result as SecretToolResult)
    }
    const fail = (transient: boolean, kill = false): void => {
      if (settled) return
      if (kill) child.kill()
      finish(new SecretToolError(transient))
    }
    const timer = setTimeout(() => fail(true, true), SECRET_TOOL_TIMEOUT_MS)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 1 << 20) fail(false, true)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrLength += chunk.length
      if (stderrLength > 1 << 20) fail(false, true)
    })
    child.once('error', (error) => fail(isTransientSpawnError(error)))
    child.stdin.once('error', () => fail(true, true))
    child.once('close', (code) => {
      // A signal-killed helper (for example by the OOM killer) is a transient
      // failure, not an absent credential: `code ?? 1` would cache a false null.
      if (code === null) {
        fail(true)
        return
      }
      finish(undefined, { code, stdout, hasStderr: stderrLength > 0 })
    })
    try {
      child.stdin.end(stdin)
    } catch (error) {
      fail(isTransientSpawnError(error), true)
    }
  }))
}
