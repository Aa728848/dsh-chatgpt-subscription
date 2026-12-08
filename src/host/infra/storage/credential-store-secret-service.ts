import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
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
      const result = await runSecretTool(['lookup', ...this.attributes()])
      if (result.code === 0 || (result.code === 1 && !result.hasStderr)) return { available: true }
      return { available: false, reason: unavailable() }
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  async load(): Promise<T | null> {
    return this.cache.load(async () => {
      const result = await runSecretTool(['lookup', ...this.attributes()])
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
        const shard = await runSecretTool(['lookup', ...this.shardAttributes(envelope.gen, index)])
        if (shard.code !== 0) throw new CorruptStoredDocumentError(invalid())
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
   * Null when missing, plain, or unreadable. A failed probe must not fail a save
   * that would surface its own error.
   */
  private async storedEnvelope(): Promise<ChunkEnvelope | null> {
    const probe = await runSecretTool(['lookup', ...this.attributes()])
    if (probe.code !== 0) return null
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
      const result = await runSecretTool(['clear', ...this.shardAttributes(gen, index)])
      if (result.code !== 0 && !(result.code === 1 && !result.hasStderr)) {
        // Cleanup is best-effort: an orphaned shard costs space but never answers a lookup.
        return
      }
    }
  }

  async clear(): Promise<void> {
    // Probe first: the envelope names the shard generation, and a missing entry needs
    // no clear (also avoiding the secret-tool segfault noted above).
    const probe = await runSecretTool(['lookup', ...this.attributes()])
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

function runSecretTool(args: string[], stdin = ''): Promise<{ code: number; stdout: string; hasStderr: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn('secret-tool', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderrLength = 0
    let settled = false
    const fail = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill()
      reject(new Error(unavailable()))
    }
    const timer = setTimeout(fail, 10_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 1 << 20) fail()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrLength += chunk.length
      if (stderrLength > 1 << 20) fail()
    })
    child.once('error', fail)
    child.stdin.once('error', fail)
    child.once('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, hasStderr: stderrLength > 0 })
    })
    child.stdin.end(stdin)
  })
}
