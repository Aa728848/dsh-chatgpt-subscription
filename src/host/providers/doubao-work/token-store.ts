/**
 * Host-only Cookie credential import and secure-at-rest storage for Doubao Work.
 *
 * A Cookie, a Cookie fingerprint, and any header built from them never leave
 * this module. Input errors are deliberately value-free. At rest the document
 * lives in the platform credential store (DPAPI / Keychain / Secret Service) or
 * DSH's encrypted credential backend, with serialized read-modify-write and a
 * read-back verification after every write.
 */

import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { isRecord } from '../../common/json-utils.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { dshHomeDir } from '../../common/home.ts'
import { describePlatformCredentialPath, serializePathOperation, VerifiedCredentialStore } from '../../infra/storage/platform-token-store.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { SESSION_COOKIE_NAMES } from './types.ts'
import { doubaoWorkText } from './messages.ts'

export const DOUBAO_WORK_CREDENTIALS_SERVICE = 'dsh-chatgpt-subscription.doubao-work-credentials'
export const DOUBAO_WORK_MAX_ACCOUNTS = 200
export const DOUBAO_WORK_MAX_COOKIES = 512
export const DOUBAO_WORK_MAX_COOKIE_HEADER_BYTES = 64 * 1024
export const DOUBAO_WORK_MAX_IMPORT_BYTES = 512 * 1024
export const DOUBAO_WORK_MAX_IMPORT_ENTRIES = 100

/**
 * One explicitly added Cookie account. The id is an immutable local UUID, not a
 * Cookie-derived value: rotating the Cookie through update() keeps the account
 * and its pool history. A hash is used only transiently to detect duplicates.
 */
export interface DoubaoWorkCredentials {
  id: string
  alias: string
  /** Raw Cookie header value. Host-only secret; never place this in a DTO or log. */
  cookie: string
  /** Stable device query ids generated at import unless the caller supplied them. */
  deviceId: string
  webId: string
  uid: string | null
  nickname: string | null
  createdAt: number
  updatedAt: number
}

export interface DoubaoWorkCredentialInput {
  cookie: string
  alias?: string
  deviceId?: string
  webId?: string
  uid?: string | null
  nickname?: string | null
}

export interface DoubaoWorkCredentialPatch {
  cookie?: string
  alias?: string
  deviceId?: string
  webId?: string
  uid?: string | null
  nickname?: string | null
}

export interface DoubaoWorkCredentialDocument {
  version: 1
  accounts: readonly DoubaoWorkCredentials[]
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u
const COOKIE_VALUE = /^[\x20-\x7e]*$/u
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/u
const QUERY_ID = /^[A-Za-z0-9._~:-]{1,128}$/u
function defaultAlias(): string { return doubaoWorkText('pool.defaultAlias') }
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u

function fail(message: string, code = 'INVALID_CREDENTIAL'): never {
  throw new LlmError(message, code)
}

function cleanText(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max)
}

function normalizeAlias(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const alias = cleanText(value, 80)
  return alias === '' ? undefined : alias
}

function normalizeQueryId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const id = value.trim()
  if (id === '') return undefined
  if (id.length > 128 || !QUERY_ID.test(id)) fail(doubaoWorkText('token.deviceInvalid'))
  return id
}

function normalizeMetadata(value: unknown, max: number): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') fail(doubaoWorkText('token.metadataInvalid'))
  if (value.length > 512) fail(doubaoWorkText('token.metadataTooLarge'))
  const metadata = cleanText(value, max)
  return metadata === '' ? null : metadata
}

/**
 * Canonical Cookie header value. Accepts a bare Cookie header (with or without
 * its `Cookie:` label), validates every pair, and requires a session cookie.
 * It intentionally retains all valid pairs: D's chat endpoint needs the raw jar,
 * while the M evidence that sessionid alone suffices applies only to `/alice/`.
 */
export function normalizeDoubaoWorkCookie(raw: string): string {
  if (typeof raw !== 'string') fail(doubaoWorkText('token.cookieInvalid'))
  let input = raw.trim().replace(/^cookie\s*:\s*/iu, '')
  if (input === '') fail(doubaoWorkText('token.cookieMissing'))
  if (input.length > DOUBAO_WORK_MAX_IMPORT_BYTES) fail(doubaoWorkText('token.cookieTooLarge'))
  if (CONTROL_CHARACTER.test(input)) fail(doubaoWorkText('token.cookieInvalid'))
  const pairs: string[] = []
  let hasSession = false
  for (const rawPair of input.split(';')) {
    const pair = rawPair.trim()
    if (pair === '') continue
    const separator = pair.indexOf('=')
    if (separator <= 0) fail(doubaoWorkText('token.cookieInvalid'))
    const name = pair.slice(0, separator).trim()
    const value = pair.slice(separator + 1).trim()
    if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(value)) fail(doubaoWorkText('token.cookieInvalid'))
    if ((SESSION_COOKIE_NAMES as readonly string[]).includes(name) && value !== '') hasSession = true
    pairs.push(name + '=' + value)
    if (pairs.length > DOUBAO_WORK_MAX_COOKIES) fail(doubaoWorkText('token.cookieTooLarge'))
  }
  if (!hasSession) fail(doubaoWorkText('token.sessionRequired'))
  const canonical = pairs.join('; ')
  if (Buffer.byteLength(canonical, 'utf8') > DOUBAO_WORK_MAX_COOKIE_HEADER_BYTES) {
    fail(doubaoWorkText('token.cookieHeaderLimit'))
  }
  return canonical
}

function cookieFromRequestHeaders(text: string): string | undefined {
  const cookies: string[] = []
  for (const line of text.split(/\r?\n/u)) {
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    if (line.slice(0, separator).trim().toLowerCase() !== 'cookie') continue
    const value = line.slice(separator + 1).trim()
    if (value !== '') cookies.push(value)
  }
  return cookies.length === 0 ? undefined : cookies.join('; ')
}

function parseCredentialRecord(record: Record<string, unknown>): DoubaoWorkCredentialInput | undefined {
  const rawCookie = typeof record.cookie === 'string' ? record.cookie
    : typeof record.cookieHeader === 'string' ? record.cookieHeader
      : typeof record.Cookie === 'string' ? record.Cookie : undefined
  if (rawCookie === undefined) return undefined
  const cookie = normalizeDoubaoWorkCookie(rawCookie)
  const alias = normalizeAlias(record.alias ?? record.label ?? record.name)
  const deviceId = normalizeQueryId(record.deviceId ?? record.device_id)
  const webId = normalizeQueryId(record.webId ?? record.web_id)
  const uid = normalizeMetadata(record.uid, 128)
  const nickname = normalizeMetadata(record.nickname, 128)
  return {
    cookie,
    ...(alias === undefined ? {} : { alias }),
    ...(deviceId === undefined ? {} : { deviceId }),
    ...(webId === undefined ? {} : { webId }),
    ...(uid === undefined ? {} : { uid }),
    ...(nickname === undefined ? {} : { nickname }),
  }
}

function parseJsonCredentialValue(value: unknown, depth = 0): DoubaoWorkCredentialInput[] | undefined {
  if (depth > 4) return undefined
  if (typeof value === 'string') return parseRawCredentialInput(value, depth + 1)
  if (Array.isArray(value)) {
    const entries: DoubaoWorkCredentialInput[] = []
    for (const item of value) {
      if (typeof item === 'string') entries.push(...parseRawCredentialInput(item, depth + 1))
      else if (isRecord(item)) {
        const entry = parseCredentialRecord(item)
        if (entry === undefined) return undefined
        entries.push(entry)
      } else return undefined
    }
    return entries.length === 0 ? undefined : entries
  }
  if (!isRecord(value)) return undefined
  const wrapped = [value.accounts, value.credentials, value.items].find((candidate) => Array.isArray(candidate))
  if (Array.isArray(wrapped)) return parseJsonCredentialValue(wrapped, depth + 1)
  const direct = parseCredentialRecord(value)
  if (direct !== undefined) return [direct]
  for (const key of ['raw', 'request', 'input'] as const) {
    if (typeof value[key] === 'string') {
      const parsed = parseRawCredentialInput(value[key], depth + 1)
      const alias = normalizeAlias(value.alias ?? value.label ?? value.name)
      if (alias === undefined) return parsed
      return parsed.map((entry) => ({ ...entry, alias }))
    }
  }
  return undefined
}

function parseRawCredentialInput(raw: string, depth = 0): DoubaoWorkCredentialInput[] {
  if (depth > 4) fail(doubaoWorkText('token.inputNested'))
  if (typeof raw !== 'string') fail(doubaoWorkText('token.inputInvalid'))
  const input = raw.trim()
  if (input === '') fail(doubaoWorkText('token.inputEmpty'))
  if (Buffer.byteLength(input, 'utf8') > DOUBAO_WORK_MAX_IMPORT_BYTES) fail(doubaoWorkText('token.inputTooLarge'))
  if (input.startsWith('{') || input.startsWith('[') || input.startsWith('"')) {
    let parsed: unknown
    try { parsed = JSON.parse(input) as unknown } catch { fail(doubaoWorkText('token.jsonInvalid')) }
    const entries = parseJsonCredentialValue(parsed, depth + 1)
    if (entries === undefined) fail(doubaoWorkText('token.noCookieAccount'))
    return entries
  }
  const cookie = cookieFromRequestHeaders(input) ?? input
  return [{ cookie: normalizeDoubaoWorkCookie(cookie) }]
}

/** Normalize one already-parsed object into the narrow host credential input. */
export function normalizeDoubaoWorkCredentialInput(value: unknown): DoubaoWorkCredentialInput {
  if (typeof value === 'string') {
    const entries = parseRawCredentialInput(value)
    if (entries.length !== 1) fail(doubaoWorkText('token.mustOneAccount'))
    return entries[0]!
  }
  if (!isRecord(value)) fail(doubaoWorkText('token.inputInvalid'))
  const entry = parseCredentialRecord(value)
  if (entry !== undefined) return entry
  for (const key of ['raw', 'request', 'input'] as const) {
    if (typeof value[key] === 'string') {
      const entries = parseRawCredentialInput(value[key])
      const alias = normalizeAlias(value.alias ?? value.label ?? value.name)
      if (entries.length === 1) return alias === undefined ? entries[0]! : { ...entries[0]!, alias }
    }
  }
  fail(doubaoWorkText('token.missingCookieHeader'))
}

/**
 * Parse a pasted Cookie, a copied HTTP request header block, a single JSON
 * account, a JSON array, or an {accounts:[...]} wrapper. Supports only Cookie
 * input: no token, password, or OAuth flow exists for this line.
 */
export function parseDoubaoWorkCredentialBatch(raw: string): DoubaoWorkCredentialInput[] {
  const entries = parseRawCredentialInput(raw)
  if (entries.length > DOUBAO_WORK_MAX_IMPORT_ENTRIES) fail(doubaoWorkText('token.batchTooMany'))
  return entries
}

function cookieFingerprint(cookie: string): string {
  // Pair order is presentation, not identity: the same jar pasted with another
  // order must not create a second account. This digest is transient and is
  // never used as an account id or returned in a DTO.
  const canonicalJar = cookie.split('; ').sort().join('; ')
  return createHash('sha256').update(canonicalJar, 'utf8').digest('hex')
}

function normalizeStoredAlias(value: unknown): string {
  if (typeof value !== 'string') fail(doubaoWorkText('token.storedInvalid'))
  const alias = cleanText(value, 80)
  if (alias === '') fail(doubaoWorkText('token.storedInvalid'))
  return alias
}

function normalizeStoredQueryId(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128 || !QUERY_ID.test(value)) {
    fail(doubaoWorkText('token.storedInvalid'))
  }
  return value
}

function normalizeStoredMetadata(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || value.length > 512) fail(doubaoWorkText('token.storedInvalid'))
  const metadata = cleanText(value, 128)
  return metadata === '' ? null : metadata
}

function storedCredential(raw: unknown): DoubaoWorkCredentials {
  if (!isRecord(raw)) fail(doubaoWorkText('token.storedInvalid'))
  if (typeof raw.id !== 'string' || !SAFE_ID.test(raw.id)) fail(doubaoWorkText('token.storedInvalid'))
  if (typeof raw.cookie !== 'string') fail(doubaoWorkText('token.storedInvalid'))
  const cookie = normalizeDoubaoWorkCookie(raw.cookie)
  const alias = normalizeStoredAlias(raw.alias)
  const deviceId = normalizeStoredQueryId(raw.deviceId)
  const webId = normalizeStoredQueryId(raw.webId)
  const uid = normalizeStoredMetadata(raw.uid)
  const nickname = normalizeStoredMetadata(raw.nickname)
  const createdAt = raw.createdAt
  const updatedAt = raw.updatedAt
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt <= 0) fail(doubaoWorkText('token.storedInvalid'))
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < createdAt) fail(doubaoWorkText('token.storedInvalid'))
  return Object.freeze({ id: raw.id, alias, cookie, deviceId, webId, uid, nickname, createdAt, updatedAt })
}

/** Validate and normalize the versioned at-rest document, rejecting duplicates. */
export function parseDoubaoWorkCredentialDocument(value: unknown): DoubaoWorkCredentialDocument {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.accounts)) {
    fail(doubaoWorkText('token.storedInvalid'))
  }
  if (value.accounts.length > DOUBAO_WORK_MAX_ACCOUNTS) fail(doubaoWorkText('token.storedLimit'))
  const ids = new Set<string>()
  const cookies = new Set<string>()
  const accounts: DoubaoWorkCredentials[] = []
  for (const raw of value.accounts) {
    const account = storedCredential(raw)
    const fingerprint = cookieFingerprint(account.cookie)
    if (ids.has(account.id) || cookies.has(fingerprint)) fail(doubaoWorkText('token.storedDuplicate'))
    ids.add(account.id)
    cookies.add(fingerprint)
    accounts.push(account)
  }
  return Object.freeze({ version: 1 as const, accounts: Object.freeze(accounts) })
}

export function doubaoWorkCredentialsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'doubao-work-credentials.json')
}

function applyPatch(current: DoubaoWorkCredentials, patch: DoubaoWorkCredentialPatch, now: number): DoubaoWorkCredentials {
  const cookie = patch.cookie === undefined ? current.cookie : normalizeDoubaoWorkCookie(patch.cookie)
  const alias = patch.alias === undefined ? current.alias : cleanText(patch.alias, 80) || defaultAlias()
  const deviceId = patch.deviceId === undefined ? current.deviceId : normalizeQueryId(patch.deviceId)
  const webId = patch.webId === undefined ? current.webId : normalizeQueryId(patch.webId)
  if (deviceId === undefined || webId === undefined) fail(doubaoWorkText('token.deviceInvalid'))
  return Object.freeze({
    ...current,
    cookie,
    alias,
    deviceId,
    webId,
    uid: patch.uid === undefined ? current.uid : normalizeMetadata(patch.uid, 128) ?? null,
    nickname: patch.nickname === undefined ? current.nickname : normalizeMetadata(patch.nickname, 128) ?? null,
    updatedAt: Math.max(now, current.updatedAt),
  })
}

const credentialOperations = new Map<string, Promise<void>>()

/**
 * Encrypted Cookie account store. All read-modify-write operations share a
 * per-path queue, and VerifiedCredentialStore writes through the platform
 * backend and verifies a fresh read before reporting success.
 */
export class DoubaoWorkCredentialStore {
  private readonly credentials: VerifiedCredentialStore<DoubaoWorkCredentialDocument>
  private readonly filePath: string

  constructor(
    filePath = doubaoWorkCredentialsPath(),
    backend?: CredentialStore<DoubaoWorkCredentialDocument>,
  ) {
    this.filePath = filePath
    this.credentials = new VerifiedCredentialStore({
      filePath,
      service: DOUBAO_WORK_CREDENTIALS_SERVICE,
      parse: parseDoubaoWorkCredentialDocument,
      unsupportedMessage: () => doubaoWorkText('token.storageUnsupported'),
      verifyFailedMessage: () => doubaoWorkText('token.verifyFailed'),
      ...(backend === undefined ? {} : { backend }),
    })
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    return serializePathOperation(this.filePath, operation, credentialOperations)
  }

  private async readDocument(): Promise<DoubaoWorkCredentialDocument> {
    return (await this.credentials.read()) ?? { version: 1, accounts: [] }
  }

  path(): string {
    return describePlatformCredentialPath(this.filePath, DOUBAO_WORK_CREDENTIALS_SERVICE)
  }

  async list(): Promise<DoubaoWorkCredentials[]> {
    return this.serialize(async () => [...(await this.readDocument()).accounts])
  }

  async get(id: string): Promise<DoubaoWorkCredentials | null> {
    const wanted = id.trim()
    if (wanted === '') return null
    return this.serialize(async () => (await this.readDocument()).accounts.find((account) => account.id === wanted) ?? null)
  }

  /** Add or refresh accounts in one atomic write; duplicate Cookies keep their id. */
  async addMany(inputs: readonly DoubaoWorkCredentialInput[]): Promise<DoubaoWorkCredentials[]> {
    if (inputs.length === 0) return []
    if (inputs.length > DOUBAO_WORK_MAX_IMPORT_ENTRIES) fail(doubaoWorkText('token.batchTooMany'))
    const normalized = inputs.map(normalizeDoubaoWorkCredentialInput)
    return this.serialize(async () => {
      const document = await this.readDocument()
      const accounts = [...document.accounts]
      const touched: DoubaoWorkCredentials[] = []
      const now = Date.now()
      for (const input of normalized) {
        const fingerprint = cookieFingerprint(input.cookie)
        const existing = accounts.findIndex((account) => cookieFingerprint(account.cookie) === fingerprint)
        if (existing >= 0) {
          const previous = accounts[existing]!
          const next = Object.freeze({
            ...previous,
            alias: input.alias ?? previous.alias,
            deviceId: input.deviceId ?? previous.deviceId,
            webId: input.webId ?? previous.webId,
            uid: input.uid === undefined ? previous.uid : input.uid,
            nickname: input.nickname === undefined ? previous.nickname : input.nickname,
            updatedAt: Math.max(now, previous.updatedAt),
          })
          accounts[existing] = next
          touched.push(next)
          continue
        }
        if (accounts.length >= DOUBAO_WORK_MAX_ACCOUNTS) fail(doubaoWorkText('token.maxAccounts'))
        const deviceId = input.deviceId ?? randomUUID()
        const created = Object.freeze({
          id: randomUUID(),
          alias: input.alias ?? defaultAlias(),
          cookie: input.cookie,
          deviceId,
          webId: input.webId ?? deviceId,
          uid: input.uid ?? null,
          nickname: input.nickname ?? null,
          createdAt: now,
          updatedAt: now,
        })
        accounts.push(created)
        touched.push(created)
      }
      await this.credentials.write({ version: 1, accounts })
      return touched
    })
  }

  async add(input: DoubaoWorkCredentialInput): Promise<DoubaoWorkCredentials> {
    return (await this.addMany([input]))[0]!
  }

  /** Replace one account's Cookie/metadata while preserving its immutable id. */
  async update(id: string, patch: DoubaoWorkCredentialPatch): Promise<DoubaoWorkCredentials> {
    const wanted = id.trim()
    if (wanted === '') fail(doubaoWorkText('token.accountIdRequired'))
    return this.serialize(async () => {
      const document = await this.readDocument()
      const accounts = [...document.accounts]
      const index = accounts.findIndex((account) => account.id === wanted)
      if (index < 0) fail(doubaoWorkText('token.accountNotFound'), 'ACCOUNT_NOT_FOUND')
      const current = accounts[index]!
      const next = applyPatch(current, patch, Date.now())
      const nextFingerprint = cookieFingerprint(next.cookie)
      if (accounts.some((account, accountIndex) => accountIndex !== index && cookieFingerprint(account.cookie) === nextFingerprint)) {
        fail(doubaoWorkText('token.cookieDuplicate'))
      }
      accounts[index] = next
      await this.credentials.write({ version: 1, accounts })
      return next
    })
  }

  async remove(id: string): Promise<boolean> {
    const wanted = id.trim()
    if (wanted === '') return false
    return this.serialize(async () => {
      const document = await this.readDocument()
      const accounts = document.accounts.filter((account) => account.id !== wanted)
      if (accounts.length === document.accounts.length) return false
      if (accounts.length === 0) await this.credentials.delete()
      else await this.credentials.write({ version: 1, accounts })
      return true
    })
  }

  async clear(): Promise<void> {
    await this.serialize(() => this.credentials.delete())
  }
}
