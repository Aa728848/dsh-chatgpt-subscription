/** Codex CLI client-version selection: npm latest -> verified profile -> idle adoption. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { CODEX_UPSTREAM_VERSION } from '../../../compat.ts'
import type { CodexClientVersionDto, CodexClientVersionSource } from '../../../shared/contracts.ts'

export const CODEX_CLIENT_VERSION_NPM_URL = 'https://registry.npmjs.org/@openai/codex/latest'
export const CODEX_CLIENT_VERSION_REFRESH_MS = 24 * 60 * 60_000
export const CODEX_CLIENT_VERSION_TIMEOUT_MS = 10_000
export const CODEX_CLIENT_VERSION_ENV = 'DSH_CODEX_CLIENT_VERSION'
/** Changing the reported client version invalidates the prompt prefix, so only switch after this idle time. */
export const CODEX_CLIENT_VERSION_IDLE_MS = 5 * 60_000
export const CODEX_CLIENT_VERSION_DEFAULT = CODEX_UPSTREAM_VERSION
/** Releases read against the official rust-vX.Y.Z source before being offered as a candidate. */
export const CODEX_VERIFIED_CLI_VERSIONS: readonly string[] = Object.freeze(['0.177.3', '0.177.4'])
export interface PersistedCodexClientVersion { version: string; fetchedAt: number }
export interface CodexClientVersionOptions {
  fetchFn?: typeof fetch
  filePath?: string
  now?: () => number
  env?: Readonly<Record<string, string | undefined>>
  refreshMs?: number
  timeoutMs?: number
  idleMs?: number
  profiles?: readonly string[]
}

export type { CodexClientVersionSource }
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/
export function isCodexClientVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION_PATTERN.test(value)
}
export function codexClientVersionPath(): string {
  return path.join(dshHomeDir(), 'storages', 'codex-client-version.json')
}
export function serializeCodexClientVersion(record: PersistedCodexClientVersion): string {
  return JSON.stringify({ version: record.version, fetchedAt: record.fetchedAt }, null, 2) + '\n'
}
export function parseCodexClientVersion(value: unknown): PersistedCodexClientVersion | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (!isCodexClientVersion(record.version)) return null
  const fetchedAt = typeof record.fetchedAt === 'number' && Number.isFinite(record.fetchedAt) ? record.fetchedAt : 0
  return { version: record.version, fetchedAt }
}

export class CodexClientVersionConfigurationError extends Error {
  constructor(message: string) { super(message); this.name = 'CodexClientVersionConfigurationError' }
}

interface Candidate { value: string; source: CodexClientVersionSource; fetchedAt: number | null; pending: null }

/** One process-wide reported Codex CLI version for this line. Registry reads never block a request. */
export class CodexClientVersionResolver {
  private readonly fetchFn: typeof fetch
  private readonly filePath: string
  private readonly now: () => number
  private readonly env: Readonly<Record<string, string | undefined>>
  private readonly refreshMs: number
  private readonly timeoutMs: number
  private readonly idleMs: number
  private readonly profiles: ReadonlySet<string>
  private fetched: PersistedCodexClientVersion | null = null
  private cached: PersistedCodexClientVersion | null = null
  private warmed: Promise<void> | null = null
  private inflight: Promise<void> | null = null
  private lastAttemptAt: number | null = null
  private active: Candidate | null = null
  private lastActivityAt: number | null = null
  constructor(options: CodexClientVersionOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch
    this.filePath = options.filePath ?? codexClientVersionPath()
    this.now = options.now ?? Date.now
    this.env = options.env ?? process.env
    this.refreshMs = options.refreshMs ?? CODEX_CLIENT_VERSION_REFRESH_MS
    this.timeoutMs = options.timeoutMs ?? CODEX_CLIENT_VERSION_TIMEOUT_MS
    this.idleMs = options.idleMs ?? CODEX_CLIENT_VERSION_IDLE_MS
    this.profiles = new Set(options.profiles ?? CODEX_VERIFIED_CLI_VERSIONS)
  }
  current(): CodexClientVersionDto {
    const pinned = this.pinnedCandidate()
    if (pinned !== null) return pinned
    const candidate = this.candidate()
    if (this.active === null) { this.active = candidate; return candidate }
    if (candidate.value === this.active.value) return { ...this.active, pending: null }
    if (this.idle()) { this.active = candidate; return candidate }
    return { ...this.active, pending: candidate.value }
  }
  /** Called after a request so the observed conversation resets its idle clock. */
  noteActivity(): void { this.lastActivityAt = this.now() }
  warm(): Promise<void> {
    this.warmed ??= (async () => {
      try { this.cached = parseCodexClientVersion(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown) }
      catch { this.cached = null }
    })()
    return this.warmed
  }
  async refresh(options: { force?: boolean } = {}): Promise<CodexClientVersionDto> {
    await this.warm()
    const now = this.now()
    if (options.force !== true && this.lastAttemptAt !== null && now - this.lastAttemptAt < this.refreshMs) return this.current()
    this.inflight ??= this.fetchLatest().finally(() => { this.inflight = null })
    await this.inflight
    return this.current()
  }
  start(): () => void {
    void this.refresh().catch(() => undefined)
    const timer = setInterval(() => { void this.refresh().catch(() => undefined) }, this.refreshMs)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as { unref: () => void }).unref()
    return () => clearInterval(timer)
  }
  private idle(): boolean { return this.lastActivityAt === null || this.now() - this.lastActivityAt >= this.idleMs }
  private pinnedCandidate(): Candidate | null {
    const value = (this.env[CODEX_CLIENT_VERSION_ENV] ?? '').trim()
    if (value === '') return null
    if (!isCodexClientVersion(value)) throw new CodexClientVersionConfigurationError('The Codex CLI client version pin must be a plain x.y.z release.')
    return { value, source: 'env', fetchedAt: null, pending: null }
  }
  private candidate(): Candidate {
    const record = this.fetched ?? this.cached
    if (record !== null && this.profiles.has(record.version)) return { value: record.version, source: this.fetched !== null ? 'npm' : 'cached', fetchedAt: record.fetchedAt, pending: null }
    return { value: CODEX_CLIENT_VERSION_DEFAULT, source: 'default', fetchedAt: null, pending: null }
  }
  private async fetchLatest(): Promise<void> {
    this.lastAttemptAt = this.now()
    try {
      const response = await this.fetchFn(CODEX_CLIENT_VERSION_NPM_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) })
      if (!response.ok) return
      const payload = await response.json() as unknown
      const version = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).version : undefined
      if (!isCodexClientVersion(version) || !this.profiles.has(version)) return
      const record: PersistedCodexClientVersion = { version, fetchedAt: this.now() }
      this.fetched = record; this.cached = record
      await this.persist(record).catch(() => undefined)
    } catch { /* registry and storage failures leave the last verified value in force */ }
  }
  private async persist(record: PersistedCodexClientVersion): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temporary = this.filePath + '.tmp.' + process.pid
    try {
      await fs.writeFile(temporary, serializeCodexClientVersion(record), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
    } finally { await fs.unlink(temporary).catch(() => undefined) }
  }
}
