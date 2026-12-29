/**
 * Explicit, host-only import of doubao.com Cookies from local Chrome/Edge profiles.
 *
 * Candidate responses carry metadata only. Filesystem paths, database rows, Cookie
 * values, and Local State key material stay in this module. The browser database is
 * opened read-only; v20 App-Bound and unknown encryption are refused rather than
 * bypassed.
 */
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  DoubaoWorkBrowserCookieCandidateDto,
  DoubaoWorkBrowserCookieCandidateReason,
  DoubaoWorkBrowserCookieCandidatesDto,
  DoubaoWorkBrowserCookieEncryption,
  DoubaoWorkLocalBrowser,
} from '../../../shared/doubao-work-contracts.ts'
import { doubaoWorkText, type DoubaoWorkMessageKey } from './messages.ts'
import { normalizeDoubaoWorkCookie, type DoubaoWorkCredentialInput } from './token-store.ts'
import { SESSION_COOKIE_NAMES } from './types.ts'

export const DOUBAO_WORK_BROWSER_COOKIE_HOSTS = ['doubao.com', '.doubao.com', 'www.doubao.com'] as const

const BROWSER_COOKIE_PATH = ['Network', 'Cookies'] as const
const LOCAL_STATE_FILE = 'Local State'
const LOCAL_STATE_MAX_BYTES = 8 * 1024 * 1024
const DATABASE_BUSY_TIMEOUT_MS = 75
const DPAPI_HELPER_TIMEOUT_MS = 15_000
const DPAPI_KEY_LENGTH = 32
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000
const PROFILE_NAME = /^Profile ([1-9][0-9]*)$/u
const DPAPI_PREFIX = 'DPAPI'
const UTF8 = new TextDecoder('utf-8', { fatal: true })

const DPAPI_UNPROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Security
$encoded = [Console]::In.ReadToEnd().Trim()
if ($encoded.Length -eq 0) { exit 2 }
$cipher = [Convert]::FromBase64String($encoded)
$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($plain))
`

export interface DoubaoWorkBrowserDataRoot {
  readonly browser: DoubaoWorkLocalBrowser
  /** Host-owned browser user-data directory. Never accept this from HTTP input. */
  readonly path: string
}

export interface DoubaoWorkBrowserCookieImporterOptions {
  readonly platform?: NodeJS.Platform
  readonly localAppData?: string
  readonly now?: () => number
  /** Test seam; production uses the fixed Chrome and Edge roots below. */
  readonly userDataRoots?: readonly DoubaoWorkBrowserDataRoot[]
  /** Test seam for the PowerShell ProtectedData CurrentUser helper. */
  readonly decryptDpapi?: (protectedBytes: Uint8Array) => Promise<Uint8Array>
}

export interface DoubaoWorkBrowserCookieImporter {
  candidates(): Promise<DoubaoWorkBrowserCookieCandidatesDto>
  /** Re-scan and return one normalized credential only for a ready Host candidate. */
  readCredential(candidateId: string): Promise<DoubaoWorkCredentialInput>
}

type SingleEncryption = Exclude<DoubaoWorkBrowserCookieEncryption, 'mixed'>

interface CookieRow {
  readonly hostKey: string
  readonly name: string
  readonly value: string | null
  readonly encryptedValue: Uint8Array | null
}

/** Discovery metadata never references Cookie value or ciphertext columns. */
interface CookieMetadata {
  readonly hostKey: string
  readonly name: string
}

type ProfileRead =
  | { readonly kind: 'rows'; readonly rows: readonly CookieRow[]; readonly version: number }
  | { readonly kind: 'locked' }
  | { readonly kind: 'unavailable' }

type ProfileMetadataRead =
  | { readonly kind: 'rows'; readonly rows: readonly CookieMetadata[] }
  | { readonly kind: 'locked' }
  | { readonly kind: 'unavailable' }

type KeyRead =
  | { readonly ok: true; readonly key: Uint8Array }
  | { readonly ok: false; readonly reason: 'local-state-unavailable' | 'key-unavailable' }

interface CookieValue {
  readonly hostKey: string
  readonly name: string
  readonly encryption: SingleEncryption
  readonly text: string | null
  readonly encryptedValue: Uint8Array | null
}

interface ScannedCandidate {
  readonly dto: DoubaoWorkBrowserCookieCandidateDto
  readonly credential: DoubaoWorkCredentialInput | null
}

const REASON_MESSAGES: Readonly<Record<DoubaoWorkBrowserCookieCandidateReason, DoubaoWorkMessageKey>> = {
  ready: 'browser.ready',
  'session-missing': 'browser.sessionMissing',
  'app-bound': 'browser.appBound',
  'unknown-encryption': 'browser.unknownEncryption',
  'local-state-unavailable': 'browser.localStateUnavailable',
  'key-unavailable': 'browser.keyUnavailable',
  'decryption-failed': 'browser.decryptionFailed',
  'invalid-cookie': 'browser.invalidCookie',
  'database-locked': 'browser.databaseLocked',
  'database-unavailable': 'browser.databaseUnavailable',
}

function candidateMessage(reason: DoubaoWorkBrowserCookieCandidateReason): string {
  return doubaoWorkText(REASON_MESSAGES[reason])
}

function browserRoots(localAppData: string): readonly DoubaoWorkBrowserDataRoot[] {
  return [
    { browser: 'chrome', path: join(localAppData, 'Google', 'Chrome', 'User Data') },
    { browser: 'edge', path: join(localAppData, 'Microsoft', 'Edge', 'User Data') },
  ]
}

function defaultLocalAppData(): string {
  return process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local')
}

function candidateId(browser: DoubaoWorkLocalBrowser, profile: string): string {
  const match = PROFILE_NAME.exec(profile)
  return browser + ':' + (match === null ? 'default' : 'profile-' + match[1])
}

function profileSortKey(profile: string): number {
  const match = PROFILE_NAME.exec(profile)
  return match === null ? 0 : Number(match[1])
}

function isLockedDatabaseError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown }
  const detail = [record.code, record.errstr, record.message]
    .filter((part): part is string => typeof part === 'string')
    .join(' ')
  return record.errcode === 5 || record.errcode === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/iu.test(detail)
}

function asBytes(value: unknown): Uint8Array | null {
  return value instanceof Uint8Array ? value : null
}

function asciiPrefix(value: Uint8Array, length: number): string {
  if (value.length < length) return ''
  let text = ''
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(value[index]!)
  return text
}

function prefixOf(value: Uint8Array): string {
  return asciiPrefix(value, 3)
}

function singleEncryption(value: string | null, encrypted: Uint8Array | null): SingleEncryption {
  if (encrypted !== null && encrypted.length > 0) {
    const prefix = prefixOf(encrypted)
    if (prefix === 'v10') return 'v10'
    if (prefix === 'v11') return 'v11'
    if (prefix === 'v20') return 'v20-app-bound'
    return 'unknown'
  }
  return value !== null && value !== '' ? 'plaintext' : 'unknown'
}

function aggregateEncryption(values: readonly CookieValue[]): DoubaoWorkBrowserCookieEncryption {
  const kinds = new Set(values.map((value) => value.encryption))
  if (kinds.has('v20-app-bound')) return 'v20-app-bound'
  if (kinds.has('unknown')) return 'unknown'
  if (kinds.size === 1) return values[0]!.encryption
  return 'mixed'
}

function isSessionCookie(name: string): boolean {
  return (SESSION_COOKIE_NAMES as readonly string[]).includes(name)
}

function databaseVersion(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error('invalid browser cookie database version')
  return parsed
}

/** Resolve a browser-owned path and reject links that escape the fixed user-data root. */
async function realpathWithin(rootPath: string, targetPath: string): Promise<string | null> {
  try {
    const [rootReal, targetReal] = await Promise.all([realpath(rootPath), realpath(targetPath)])
    const inside = relative(rootReal, targetReal)
    if (inside === '' || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return null
    return targetReal
  } catch {
    return null
  }
}

function readProfileRows(cookiePath: string, cutoffUtc: bigint): ProfileRead {
  let connection: DatabaseSync | undefined
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    connection = new DatabaseSync(cookiePath, { readOnly: true })
    connection.exec('PRAGMA busy_timeout = ' + DATABASE_BUSY_TIMEOUT_MS + '; PRAGMA query_only = ON;')
    const versionRow = connection.prepare("SELECT value FROM meta WHERE key = 'version'").get() as Record<string, unknown> | undefined
    if (versionRow === undefined) throw new Error('missing browser cookie database version')
    const version = databaseVersion(versionRow.value)
    const rows = connection.prepare(
      'SELECT host_key, name, value, encrypted_value FROM cookies ' +
      "WHERE host_key IN (?, ?, ?) AND path = '/' AND (expires_utc = 0 OR expires_utc > ?) " +
      'ORDER BY CASE host_key WHEN \'www.doubao.com\' THEN 0 WHEN \'doubao.com\' THEN 1 ELSE 2 END, name',
    ).all(...DOUBAO_WORK_BROWSER_COOKIE_HOSTS, cutoffUtc) as unknown as Record<string, unknown>[]
    return {
      kind: 'rows',
      version,
      rows: rows.map((row) => {
        if (typeof row.host_key !== 'string' || typeof row.name !== 'string'
          || (typeof row.value !== 'string' && row.value !== null)
          || (row.encrypted_value !== null && !(row.encrypted_value instanceof Uint8Array))) {
          throw new Error('invalid browser cookie row')
        }
        return {
          hostKey: row.host_key,
          name: row.name,
          value: row.value,
          encryptedValue: asBytes(row.encrypted_value),
        }
      }),
    }
  } catch (error) {
    return { kind: isLockedDatabaseError(error) ? 'locked' : 'unavailable' }
  } finally {
    try { connection?.close() } catch { /* read completion must not mask the result */ }
  }
}

/**
 * Candidate discovery deliberately never references the Cookie value or
 * encrypted_value columns. Encryption and non-empty values are checked only
 * by readProfileRows after the user confirms one host-generated candidate.
 */
function readProfileMetadata(cookiePath: string, cutoffUtc: bigint): ProfileMetadataRead {
  let connection: DatabaseSync | undefined
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    connection = new DatabaseSync(cookiePath, { readOnly: true })
    connection.exec('PRAGMA busy_timeout = ' + DATABASE_BUSY_TIMEOUT_MS + '; PRAGMA query_only = ON;')
    const rows = connection.prepare(
      'SELECT host_key, name FROM cookies ' +
      "WHERE host_key IN (?, ?, ?) AND path = '/' AND (expires_utc = 0 OR expires_utc > ?) " +
      "ORDER BY CASE host_key WHEN 'www.doubao.com' THEN 0 WHEN 'doubao.com' THEN 1 ELSE 2 END, name",
    ).all(...DOUBAO_WORK_BROWSER_COOKIE_HOSTS, cutoffUtc) as unknown as Record<string, unknown>[]
    return {
      kind: 'rows',
      rows: rows.map((row) => {
        if (typeof row.host_key !== 'string' || typeof row.name !== 'string') {
          throw new Error('invalid browser cookie metadata row')
        }
        return { hostKey: row.host_key, name: row.name }
      }),
    }
  } catch (error) {
    return { kind: isLockedDatabaseError(error) ? 'locked' : 'unavailable' }
  } finally {
    try { connection?.close() } catch { /* read completion must not mask the result */ }
  }
}

function decodeBase64(value: string): Uint8Array | null {
  const compact = value.replace(/\s+/gu, '')
  if (compact === '' || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(compact)) return null
  const decoded = Buffer.from(compact, 'base64')
  return decoded.length === 0 || decoded.toString('base64') !== compact ? null : decoded
}

async function readLocalStateKey(
  localStatePath: string,
  decryptDpapi: (protectedBytes: Uint8Array) => Promise<Uint8Array>,
): Promise<KeyRead> {
  try {
    const info = await stat(localStatePath)
    if (!info.isFile() || info.size <= 0 || info.size > LOCAL_STATE_MAX_BYTES) {
      return { ok: false, reason: 'local-state-unavailable' }
    }
    const document = JSON.parse(await readFile(localStatePath, 'utf8')) as unknown
    if (typeof document !== 'object' || document === null) return { ok: false, reason: 'local-state-unavailable' }
    const osCrypt = (document as { os_crypt?: unknown }).os_crypt
    if (typeof osCrypt !== 'object' || osCrypt === null) return { ok: false, reason: 'local-state-unavailable' }
    const encodedKey = (osCrypt as { encrypted_key?: unknown }).encrypted_key
    if (typeof encodedKey !== 'string') return { ok: false, reason: 'local-state-unavailable' }
    const protectedKey = decodeBase64(encodedKey)
    if (protectedKey === null || asciiPrefix(protectedKey, DPAPI_PREFIX.length) !== DPAPI_PREFIX
      || protectedKey.length <= DPAPI_PREFIX.length) {
      return { ok: false, reason: 'local-state-unavailable' }
    }
    let plainKey: Uint8Array
    try {
      plainKey = await decryptDpapi(protectedKey.subarray(5))
    } catch {
      return { ok: false, reason: 'key-unavailable' }
    }
    if (!(plainKey instanceof Uint8Array) || plainKey.length !== DPAPI_KEY_LENGTH) {
      return { ok: false, reason: 'key-unavailable' }
    }
    return { ok: true, key: plainKey }
  } catch {
    return { ok: false, reason: 'local-state-unavailable' }
  }
}

function decryptBrowserCookie(encrypted: Uint8Array, key: Uint8Array, hostKey: string, version: number): string | null {
  if (encrypted.length < 3 + 12 + 16) return null
  try {
    // Windows Chrome v10/v11: 3-byte version, 12-byte GCM nonce, ciphertext, 16-byte tag.
    const nonce = encrypted.subarray(3, 15)
    const tag = encrypted.subarray(encrypted.length - 16)
    const ciphertext = encrypted.subarray(15, encrypted.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(tag)
    let plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    if (version >= 24) {
      // Chromium DB v24 prefixes the value with SHA256(host_key). Verify the
      // domain binding before removing it; never strip an arbitrary prefix.
      const expected = createHash('sha256').update(hostKey, 'utf8').digest()
      if (plain.length < expected.length || !timingSafeEqual(plain.subarray(0, expected.length), expected)) return null
      plain = plain.subarray(expected.length)
    }
    return UTF8.decode(plain)
  } catch {
    return null
  }
}

function cookieHeader(values: readonly CookieValue[], key: Uint8Array | null, version: number): string | null {
  const pairs: string[] = []
  for (const value of values) {
    let text = value.text
    if (value.encryption === 'v10' || value.encryption === 'v11') {
      if (key === null || value.encryptedValue === null) return null
      text = decryptBrowserCookie(value.encryptedValue, key, value.hostKey, version)
      if (text === null) return null
    }
    if (text === null) return null
    pairs.push(value.name + '=' + text)
  }
  return pairs.join('; ')
}

function classify(row: CookieRow): CookieValue {
  const encryptedValue = row.encryptedValue !== null && row.encryptedValue.length > 0
    ? row.encryptedValue : null
  const encryption = singleEncryption(row.value, encryptedValue)
  return {
    hostKey: row.hostKey,
    name: row.name,
    encryption,
    text: encryption === 'plaintext' ? row.value : null,
    encryptedValue,
  }
}

function makeDto(
  id: string,
  browser: DoubaoWorkLocalBrowser,
  profile: string,
  overrides: Pick<DoubaoWorkBrowserCookieCandidateDto, 'cookieCount' | 'hasSessionCookie' | 'encryption' | 'locked' | 'importable' | 'reason'>,
): DoubaoWorkBrowserCookieCandidateDto {
  return {
    id,
    browser,
    profile,
    ...overrides,
    message: candidateMessage(overrides.reason),
  }
}

export async function decryptWindowsDpapiCurrentUser(protectedBytes: Uint8Array): Promise<Uint8Array> {
  const windowsRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim() || ''
  const executable = join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (windowsRoot === '' || !isAbsolute(executable)) throw new Error('DPAPI helper failed')
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', DPAPI_UNPROTECT_SCRIPT,
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderrBytes = 0
    let settled = false
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback()
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(() => rejectPromise(new Error('DPAPI helper failed')))
    }, DPAPI_HELPER_TIMEOUT_MS)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 8192) child.kill()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes > 8192) child.kill()
    })
    child.once('error', () => { finish(() => rejectPromise(new Error('DPAPI helper failed'))) })
    child.once('close', (code) => {
      finish(() => {
        const decoded = code === 0 ? decodeBase64(stdout) : null
        if (decoded === null || decoded.length !== DPAPI_KEY_LENGTH) {
          rejectPromise(new Error('DPAPI helper failed'))
          return
        }
        resolvePromise(decoded)
      })
    })
    child.stdin.on('error', () => { /* surfaced by close/error without exposing key material */ })
    child.stdin.end(Buffer.from(protectedBytes).toString('base64'))
  })
}

/** Build a fresh, host-enumerated browser Cookie importer. */
export function createDoubaoWorkBrowserCookieImporter(
  options: DoubaoWorkBrowserCookieImporterOptions = {},
): DoubaoWorkBrowserCookieImporter {
  const platform = options.platform ?? process.platform
  const roots = platform === 'win32'
    ? (options.userDataRoots ?? browserRoots(options.localAppData ?? defaultLocalAppData()))
    : []
  const now = options.now ?? Date.now
  const decryptDpapi = options.decryptDpapi ?? decryptWindowsDpapiCurrentUser

  async function scan(decrypt: boolean): Promise<Map<string, ScannedCandidate>> {
    const found = new Map<string, ScannedCandidate>()
    if (platform !== 'win32') return found
    const seenDatabases = new Set<string>()
    for (const root of roots) {
      const rootReal = await realpath(root.path).catch(() => null)
      if (rootReal === null) continue
      let entries
      try { entries = await readdir(root.path, { withFileTypes: true }) } catch { continue }
      const profiles = entries
        .filter((entry) => entry.isDirectory() && (entry.name === 'Default' || PROFILE_NAME.test(entry.name)))
        .sort((left, right) => profileSortKey(left.name) - profileSortKey(right.name) || left.name.localeCompare(right.name))
      const localStatePath = await realpathWithin(rootReal, join(root.path, LOCAL_STATE_FILE))
      const localStateKeys = new Map<string, Promise<KeyRead>>()
      const keyForRoot = (): Promise<KeyRead> => {
        const existing = localStateKeys.get(root.path)
        if (existing !== undefined) return existing
        const pending = localStatePath === null
          ? Promise.resolve({ ok: false, reason: 'local-state-unavailable' } as const)
          : readLocalStateKey(localStatePath, decryptDpapi)
        localStateKeys.set(root.path, pending)
        return pending
      }
      for (const entry of profiles) {
        const id = candidateId(root.browser, entry.name)
        if (found.has(id)) continue
        const profilePath = join(root.path, entry.name)
        const cookiePath = join(profilePath, ...BROWSER_COOKIE_PATH)
        let cookieInfo
        try {
          cookieInfo = await lstat(cookiePath)
        } catch (error) {
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') continue
          found.set(id, {
            dto: makeDto(id, root.browser, entry.name, {
              cookieCount: null, hasSessionCookie: false, encryption: 'unknown', locked: false,
              importable: false, reason: 'database-unavailable',
            }),
            credential: null,
          })
          continue
        }
        if (!cookieInfo.isFile()) continue
        const databasePath = await realpathWithin(rootReal, cookiePath)
        if (databasePath === null) {
          found.set(id, {
            dto: makeDto(id, root.browser, entry.name, {
              cookieCount: null, hasSessionCookie: false, encryption: 'unknown', locked: false,
              importable: false, reason: 'database-unavailable',
            }),
            credential: null,
          })
          continue
        }
        const databaseIdentity = databasePath.toLowerCase()
        if (seenDatabases.has(databaseIdentity)) continue
        seenDatabases.add(databaseIdentity)
        const cutoffUtc = BigInt(Math.floor(now() + CHROME_EPOCH_OFFSET_MS)) * 1000n
        if (!decrypt) {
          const metadata = readProfileMetadata(databasePath, cutoffUtc)
          if (metadata.kind === 'locked' || metadata.kind === 'unavailable') {
            found.set(id, {
              dto: makeDto(id, root.browser, entry.name, {
                cookieCount: null, hasSessionCookie: false, encryption: 'unknown', locked: metadata.kind === 'locked',
                importable: false, reason: metadata.kind === 'locked' ? 'database-locked' : 'database-unavailable',
              }),
              credential: null,
            })
            continue
          }
          if (metadata.rows.length === 0) continue
          const hasSessionCookie = metadata.rows.some((row) => isSessionCookie(row.name))
          const reason: DoubaoWorkBrowserCookieCandidateReason = hasSessionCookie ? 'ready' : 'session-missing'
          found.set(id, {
            dto: makeDto(id, root.browser, entry.name, {
              cookieCount: metadata.rows.length, hasSessionCookie, encryption: 'unknown', locked: false,
              importable: reason === 'ready', reason,
            }),
            credential: null,
          })
          continue
        }
        const read = readProfileRows(databasePath, cutoffUtc)
        if (read.kind === 'locked' || read.kind === 'unavailable') {
          const reason = read.kind === 'locked' ? 'database-locked' : 'database-unavailable'
          found.set(id, {
            dto: makeDto(id, root.browser, entry.name, {
              cookieCount: null, hasSessionCookie: false, encryption: 'unknown', locked: read.kind === 'locked',
              importable: false, reason,
            }),
            credential: null,
          })
          continue
        }
        if (read.rows.length === 0) continue
        const values = read.rows.map(classify)
        const encryption = aggregateEncryption(values)
        const hasSessionCookie = values.some((value) => isSessionCookie(value.name)
          && ((value.encryptedValue !== null && value.encryptedValue.length > 0) || (value.text !== null && value.text !== '')))
        let reason: DoubaoWorkBrowserCookieCandidateReason = 'ready'
        let credential: DoubaoWorkCredentialInput | null = null
        if (encryption === 'v20-app-bound') reason = 'app-bound'
        else if (encryption === 'unknown') reason = 'unknown-encryption'
        else if (!hasSessionCookie) reason = 'session-missing'
        else {
          let key: Uint8Array | null = null
          const needsKey = values.some((value) => value.encryption === 'v10' || value.encryption === 'v11')
          if (needsKey && !decrypt) {
            // Candidate discovery reads metadata only. The DPAPI key and Cookie
            // plaintext are touched only after the user confirms this candidate.
            if (localStatePath === null) reason = 'local-state-unavailable'
          } else if (needsKey) {
            const keyRead = await keyForRoot()
            if (!keyRead.ok) reason = keyRead.reason
            else key = keyRead.key
          }
          if (decrypt && reason === 'ready') {
            const header = cookieHeader(values, key, read.version)
            if (header === null) reason = 'decryption-failed'
            else {
              try { credential = { cookie: normalizeDoubaoWorkCookie(header) } } catch { reason = 'invalid-cookie' }
            }
          }
        }
        found.set(id, {
          dto: makeDto(id, root.browser, entry.name, {
            cookieCount: values.length,
            hasSessionCookie,
            encryption,
            locked: false,
            importable: reason === 'ready',
            reason,
          }),
          credential,
        })
      }
    }
    return found
  }

  return {
    async candidates(): Promise<DoubaoWorkBrowserCookieCandidatesDto> {
      if (platform !== 'win32') return { supported: false, candidates: [] }
      try {
        const found = await scan(false)
        return {
          supported: true,
          candidates: [...found.values()].map((candidate) => candidate.dto).sort((left, right) =>
            (left.browser === right.browser ? 0 : left.browser === 'chrome' ? -1 : 1)
            || profileSortKey(left.profile) - profileSortKey(right.profile)
            || left.profile.localeCompare(right.profile)),
        }
      } catch {
        return { supported: true, candidates: [] }
      }
    },
    async readCredential(rawCandidateId: string): Promise<DoubaoWorkCredentialInput> {
      if (platform !== 'win32') throw new Error(doubaoWorkText('browser.unsupportedPlatform'))
      if (typeof rawCandidateId !== 'string' || rawCandidateId.trim() === '') {
        throw new Error(doubaoWorkText('browser.candidateIdRequired'))
      }
      const id = rawCandidateId.trim()
      if (id.length > 128) throw new Error(doubaoWorkText('browser.candidateNotFound'))
      let candidate: ScannedCandidate | undefined
      try {
        candidate = (await scan(true)).get(id)
      } catch {
        throw new Error(doubaoWorkText('browser.candidateNotFound'))
      }
      if (candidate === undefined) throw new Error(doubaoWorkText('browser.candidateNotFound'))
      if (!candidate.dto.importable || candidate.credential === null) {
        // Confirmation is the first point allowed to inspect encryption and values,
        // so its refusal must preserve the safe, value-free reason for the UI.
        throw new Error(candidateMessage(candidate.dto.reason))
      }
      return candidate.credential
    },
  }
}
