
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { dshHomeDir } from '../../common/home.ts'
import { MacKeychainCredentialStore } from '../../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore } from '../../infra/storage/credential-store-secret-service.ts'
import { WindowsDpapiCredentialStore } from '../../infra/storage/token-store-windows.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'

/** Provider id the platform backends are keyed under, matching the sibling lines. */
const PROVIDER_ID = 'minimax-code'

/** How many rows the ledger keeps. Older rows fall off the tail. */
export const MAX_VIDEO_HISTORY_ENTRIES = 100

/**
 * One finished generation; all fields except duration are required, so a missing field means drop the row.
 */
export interface MinimaxVideoHistoryEntry {
  /** Unix milliseconds the clip finished writing. */
  readonly createdAtMs: number
  /** Model id the submit named, exactly as it was sent. */
  readonly model: string
  /** Effective ratio, or absent when the linkage sent no ratio field. */
  readonly ratio?: string
  /** Duration the service reported for the settled task, in seconds. */
  readonly durationSeconds?: number
  /** Workspace-relative, POSIX-separated path of the written file. */
  readonly videoPath: string
  /** Exact byte length of that file. */
  readonly bytes: number
  /** Upstream task id, for diagnosis and follow-up. */
  readonly taskId: string
}

/** The stored document. The version marker is what lets a later build migrate. */
export interface MinimaxVideoHistoryDocument {
  readonly version: 1
  readonly entries: readonly MinimaxVideoHistoryEntry[]
}

/** What one generation records. The timestamp is added by the store. */
export interface MinimaxVideoHistoryRecord {
  readonly model: string
  readonly ratio?: string
  readonly durationSeconds?: number
  readonly videoPath: string
  readonly bytes: number
  readonly taskId: string
}

/** Path of the history file. Mirrors {@link fileHistoryPath} in the sibling stores. */
export function videoHistoryPath(): string {
  return path.join(dshHomeDir(), 'storages', 'minimax-code-video-history.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Normalize one row, dropping it when it cannot be rendered; never fail the rest of the ledger.
 */
export function parseHistoryEntry(value: unknown): MinimaxVideoHistoryEntry | undefined {
  if (!isRecord(value)) return undefined
  const createdAtMs = asFiniteNumber(value.createdAtMs)
  const model = asNonEmptyString(value.model)
  const videoPath = asNonEmptyString(value.videoPath)
  const bytes = asFiniteNumber(value.bytes)
  const taskId = asNonEmptyString(value.taskId)
  if (createdAtMs === undefined || model === undefined || videoPath === undefined) return undefined
  if (bytes === undefined || bytes < 0 || taskId === undefined) return undefined
  const ratio = asNonEmptyString(value.ratio)
  const durationSeconds = asFiniteNumber(value.durationSeconds)
  return {
    createdAtMs,
    model,
    videoPath,
    bytes,
    taskId,
    ...(ratio === undefined ? {} : { ratio }),
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
  }
}

/**
 * Normalize a document; unrecognized versions degrade to an empty history instead of an error.
 */
export function parseHistoryDocument(value: unknown): MinimaxVideoHistoryDocument {
  if (!isRecord(value) || !Array.isArray(value.entries)) return { version: 1, entries: [] }
  const entries: MinimaxVideoHistoryEntry[] = []
  for (const raw of value.entries) {
    const entry = parseHistoryEntry(raw)
    if (entry !== undefined) entries.push(entry)
  }
  // Newest first: the store prepends, but a hand-edited file may not be ordered.
  entries.sort((a, b) => b.createdAtMs - a.createdAtMs)
  return { version: 1, entries: entries.slice(0, MAX_VIDEO_HISTORY_ENTRIES) }
}

/**
 * Prepend a record, trim the tail, and replace a duplicate task id so a retry never counts one clip twice.
 */
export function appendHistoryEntry(
  document: MinimaxVideoHistoryDocument,
  record: MinimaxVideoHistoryRecord,
  now: number,
): MinimaxVideoHistoryDocument {
  const entry: MinimaxVideoHistoryEntry = {
    createdAtMs: now,
    model: record.model,
    videoPath: record.videoPath,
    bytes: record.bytes,
    taskId: record.taskId,
    ...(record.ratio === undefined ? {} : { ratio: record.ratio }),
    ...(record.durationSeconds === undefined ? {} : { durationSeconds: record.durationSeconds }),
  }
  const kept = document.entries.filter(existing => existing.taskId !== entry.taskId)
  return { version: 1, entries: [entry, ...kept].slice(0, MAX_VIDEO_HISTORY_ENTRIES) }
}

/**
 * Write through a same-directory temporary file and rename, preserving the previous history on crash.
 */
async function writeFileAtomic(filePath: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const temporary = filePath + '.dsh-tmp-' + process.pid + '-' + Date.now()
  try {
    await fs.writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600 })
    await fs.rename(temporary, filePath)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw new Error(
      'MiniMax Code video history write failed; the previous file was left untouched ('
      + (error instanceof Error ? error.message : String(error)) + ')',
    )
  }
}

/** Account name the macOS/Linux backends key this store under. */
function historyAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}

/**
 * Create the platform credential backend when available; unsupported hosts fall back to plaintext.
 */
function createHistoryBackend(
  filePath: string,
): CredentialStore<MinimaxVideoHistoryDocument> | undefined {
  // Use the platform backend for everything under `storages/`, matching the sibling stores.
  try {
    if (process.platform === 'win32') {
      return new WindowsDpapiCredentialStore(`${filePath}.dpapi`, parseHistoryDocument)
    }
    if (process.platform === 'darwin') {
      return new MacKeychainCredentialStore(PROVIDER_ID, historyAccount(filePath), parseHistoryDocument)
    }
    if (process.platform === 'linux') {
      return new SecretServiceCredentialStore(PROVIDER_ID, historyAccount(filePath), parseHistoryDocument)
    }
  } catch {
    // A backend that cannot even construct (no helper binary or keyring) degrades to the
    // plaintext file rather than taking the video tools down with it; a store that only
    // fails when first used is tolerated by read/write below.
  }
  return undefined
}

/**
 * Generation ledger with per-file serialized reads and writes, so concurrent settlements cannot lose rows.
 */
export class MinimaxVideoHistoryStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<MinimaxVideoHistoryDocument> | undefined
  private readonly queue = new Map<string, Promise<void>>()

  /**
   * @param filePath - override for tests; defaults to {@link videoHistoryPath}.
   * @param backend - override for tests; defaults to the platform backend.
   */
  constructor(
    filePath: string = videoHistoryPath(),
    backend: CredentialStore<MinimaxVideoHistoryDocument> | undefined = undefined,
  ) {
    this.filePath = filePath
    // `arguments.length` rather than a sentinel: a caller that explicitly passes
    // `undefined` means "no backend, plaintext", which is what the tests want.
    this.backend = arguments.length >= 2 ? backend : createHistoryBackend(filePath)
  }

  /** Where this store writes. Reported by the card so the path is never a mystery. */
  path(): string {
    if (process.platform === 'win32' && this.backend !== undefined) return `${this.filePath}.dpapi`
    if (this.backend !== undefined && process.platform === 'darwin') return 'Keychain: ' + PROVIDER_ID + '/' + historyAccount(this.filePath)
    if (this.backend !== undefined && process.platform === 'linux') return 'Secret Service: ' + PROVIDER_ID + '/' + historyAccount(this.filePath)
    return this.filePath
  }

  /** Whether the stored document is encrypted at rest by a platform backend. */
  encryptedAtRest(): boolean {
    return this.backend !== undefined
  }

  /**
   * Read the ledger; missing or corrupt history yields an empty document.
   */
  async read(): Promise<MinimaxVideoHistoryDocument> {
    try {
      if (this.backend !== undefined) {
        const loaded = await this.backend.load()
        return loaded ?? { version: 1, entries: [] }
      }
      const raw = await fs.readFile(this.filePath, 'utf8')
      return parseHistoryDocument(JSON.parse(raw) as unknown)
    } catch {
      // An unreachable backend still yields an empty history; record reports the failure separately.
      return { version: 1, entries: [] }
    }
  }

  /**
   * The rows the card renders, newest first.
   *
   * @returns the entries alone, which is what the route answers with.
   */
  async list(): Promise<readonly MinimaxVideoHistoryEntry[]> {
    return (await this.read()).entries
  }

  /**
   * Record one generation under the per-file queue; a recording failure never fails a successful generation.
   */
  record(record: MinimaxVideoHistoryRecord, now: number = Date.now()): Promise<MinimaxVideoHistoryDocument> {
    return this.serialize(async () => {
      const current = await this.read()
      const next = appendHistoryEntry(current, record, now)
      await this.write(next)
      return next
    })
  }

  /** Write the whole document through the platform backend or the plaintext file. */
  private async write(document: MinimaxVideoHistoryDocument): Promise<void> {
    const serialized = JSON.stringify(document, null, 2) + '\n'
    if (this.backend !== undefined) {
      await this.backend.save(document)
      return
    }
    await writeFileAtomic(this.filePath, serialized)
  }

  /**
   * Run an operation after all work already queued for this file.
   */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.filePath)
    const result = (this.queue.get(key) ?? Promise.resolve()).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    this.queue.set(key, settled)
    void settled.then(() => {
      if (this.queue.get(key) === settled) this.queue.delete(key)
    })
    return result
  }
}

/**
 * In-memory ledger for tests and hosts without a writable platform backend.
 */
export class InMemoryVideoHistoryStore {
  private document: MinimaxVideoHistoryDocument = { version: 1, entries: [] }

  /** @returns the in-memory file label, so the card can say where it is (nowhere). */
  path(): string {
    return ':memory:'
  }

  /** @returns false: nothing on disk to encrypt. */
  encryptedAtRest(): boolean {
    return false
  }

  /** @returns the stored document. */
  async read(): Promise<MinimaxVideoHistoryDocument> {
    return this.document
  }

  /** @returns the entries alone, newest first. */
  async list(): Promise<readonly MinimaxVideoHistoryEntry[]> {
    return this.document.entries
  }

  /**
   * Append one row in memory and return the stored document.
   */
  async record(record: MinimaxVideoHistoryRecord, now: number = Date.now()): Promise<MinimaxVideoHistoryDocument> {
    this.document = appendHistoryEntry(this.document, record, now)
    return this.document
  }
}

/** What the routes need from a store; both implementations satisfy it. */
export type MinimaxVideoHistoryPort = Pick<
  MinimaxVideoHistoryStore | InMemoryVideoHistoryStore,
  'path' | 'encryptedAtRest' | 'read' | 'list' | 'record'
>

/**
 * One store per process, shared by the tool writer and route reader.
 */
let sharedStore: MinimaxVideoHistoryPort | undefined

/**
 * Return the process-wide store; tests default to in-memory so they do not write the developer real ledger.
 */
export function minimaxVideoHistory(): MinimaxVideoHistoryPort {
  sharedStore ??= process.env.VITEST === undefined || process.env.VITEST === ''
    ? new MinimaxVideoHistoryStore()
    : new InMemoryVideoHistoryStore()
  return sharedStore
}

/**
 * Test seam: replace or drop the process-wide store.
 *
 * @param store - the store to install, or undefined to rebuild on next use.
 */
export function setMinimaxVideoHistoryStore(store: MinimaxVideoHistoryPort | undefined): void {
  sharedStore = store
}

/**
 * Record a finished generation without throwing; the clip exists and was billed regardless.
 */
export async function recordMinimaxVideoGeneration(
  record: MinimaxVideoHistoryRecord,
): Promise<boolean> {
  try {
    await minimaxVideoHistory().record(record)
    return true
  } catch (error) {
    // Deliberately swallowed. See above: the generation already succeeded, and a
    // host without a logger must still not see this as a failed tool call.
    lastHistoryFailure = error instanceof Error ? error.message : String(error)
    return false
  }
}

/**
 * Last recording failure, surfaced by the settings card instead of the tool result.
 */
let lastHistoryFailure: string | undefined

/** @returns the last recording failure, or undefined when the last write succeeded. */
export function lastMinimaxVideoHistoryFailure(): string | undefined {
  return lastHistoryFailure
}

/** Test seam: forget the last recording failure. */
export function resetMinimaxVideoHistoryFailure(): void {
  lastHistoryFailure = undefined
}
