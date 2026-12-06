
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { PROVIDER_ID, isClaudeCacheTtl, type ClaudeCacheTtl } from './types.ts'
import { DEFAULT_VISIBLE_MODEL_IDS } from './model-catalog.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { hasRegister, resolveSettingsNamespace, type SettingsScope } from '../../common/settings-compat.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { WindowsDpapiCredentialStore } from '../../infra/storage/token-store-windows.ts'
import { MacKeychainCredentialStore } from '../../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore } from '../../infra/storage/credential-store-secret-service.ts'
import { dshHomeDir } from '../../common/home.ts'

/** Namespace the model settings live in when the harness still registers one. */
export const CLAUDE_PREFERENCES_NAMESPACE = 'dsh-claude'

/** Prefix of every internal account id. */
export const INTERNAL_ID_PREFIX = 'cl_'
/** Bytes of randomness behind an internal id — 10 bytes, 20 hex characters. */
const INTERNAL_ID_BYTES = 10
/** Hex characters of the refresh-token digest a `seed:` alias carries. */
const IDENTITY_SEED_LENGTH = 16
/** The OAuth scope that makes a credential a *subscription* credential. */
export const SUBSCRIPTION_INFERENCE_SCOPE = 'user:inference'
/** Revision of the on-disk credential document. */
export const CREDENTIAL_DOCUMENT_VERSION = 1

/** Shape every generated internal id has, so a hand-edited id is refused. */
const INTERNAL_ID_PATTERN = /^cl_[0-9a-f]{20}$/

export interface ClaudeAccountInfo {
  uuid?: string
  email_address?: string
  emailAddress?: string
}

/**
 * Stored subscription credential. `scopes` must contain `user:inference`; without
 * it the token is not a subscription credential and is refused rather than tried.
 */
export interface ClaudeCredentials {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scopes?: string[]
  subscriptionType?: string
  account?: ClaudeAccountInfo
}

/**
 * Credential-document record. The index signature preserves fields written by
 * other code across a save; this module never reads them.
 */
export interface ClaudeAccountRecord {
  /** Immutable routing key. See the module comment. */
  internalId: string
  /** Append-only alias set. Never empty in practice; see {@link mergeIdentityKeys}. */
  identityKeys: string[]
  credentials: ClaudeCredentials
  [key: string]: unknown
}

/** Whole credential file: every signed-in account, in insertion order. */
export interface ClaudeCredentialDocument {
  /** Format revision for migrations. */
  version: number
  accounts: ClaudeAccountRecord[]
  [key: string]: unknown
}

/** Persisted model settings for this line. */
export interface ClaudeModelSettings {
  enabled?: boolean
  enabledModelIds: string[]
  contextWindowOverrides: Record<string, number>
  /**
   * Per-model max_tokens, like the official CLAUDE_CODE_MAX_OUTPUT_TOKENS: the
   * final ceiling of one reply (thinking included), capped at the model's own
   * limit. A model without one keeps the route default, which is that limit.
   */
  maxTokensOverrides: Record<string, number>
  defaultReasoningEffort: string | null
  /** Send speed: fast on models whose catalog entry supports it. */
  fastMode: boolean
  /** Permit first-party cache_touch for 1h main requests. Default off. */
  cacheKeepalive: boolean
  /** Compact a delegated session after each completed run. Default on. */
  autoCompactSubagents: boolean
  /** Compact the main conversation once its delegated work has finished. Default off. */
  autoCompactAfterTasks: boolean
  /** Host-only install id used in metadata.user_id; never included in ClaudeWebStatus. */
  deviceId: string
  /**
   * Prompt-cache tier the line asks for. `null` means "follow the official
   * subscription client", which is the one-hour tier while a plan is drawing
   * on included usage.
   */
  cacheTtl: ClaudeCacheTtl | null
  /**
   * Prompt-cache tier for everything outside the main conversation (subagents,
   * compaction, titles and other auxiliary requests). `null` follows the
   * official client, which uses five minutes there.
   */
  subagentCacheTtl: ClaudeCacheTtl | null
  /** Account pinned in the card, by {@link ClaudeAccountRecord.internalId}. */
  selectedAccountId: string | null
}

/**
 * One settings patch. `null` in an override map drops that override, and a
 * field left out keeps its stored value.
 */
export interface ClaudeSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  /** `null` deletes one override and falls back to the catalog default. */
  contextWindowOverrides?: ContextWindowOverridePatch
  /** `null` deletes one override and restores the model's limit. */
  maxTokensOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: string | null
  fastMode?: boolean
  cacheKeepalive?: boolean
  autoCompactSubagents?: boolean
  autoCompactAfterTasks?: boolean
  /** `null` restores the subscription default (the one-hour tier). */
  cacheTtl?: ClaudeCacheTtl | null
  /** `null` restores the official default for work outside the main conversation (five minutes). */
  subagentCacheTtl?: ClaudeCacheTtl | null
  selectedAccountId?: string | null
}

/** The preference surface the routes and the settings card talk to. */
export interface ClaudePreferenceStore {
  status(): ClaudeModelSettings
  update(patch: ClaudeSettingsPatch): Promise<ClaudeModelSettings>
}

const DEFAULT_ENABLED_MODEL_IDS: readonly string[] = [...DEFAULT_VISIBLE_MODEL_IDS]

/** A fresh settings document, with a copy of the default model list. */
export function defaultClaudeSettings(): ClaudeModelSettings {
  return {
    enabled: true,
    enabledModelIds: [...DEFAULT_ENABLED_MODEL_IDS],
    contextWindowOverrides: {},
    maxTokensOverrides: {},
    defaultReasoningEffort: null,
    fastMode: false,
    cacheKeepalive: false,
    autoCompactSubagents: true,
    autoCompactAfterTasks: false,
    deviceId: '',
    cacheTtl: null,
    subagentCacheTtl: null,
    selectedAccountId: null,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Trimmed non-empty string; trimming tokens prevents a pasted newline changing the seed. */
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Mint an internal id. Called once per record; never derived from a token. */
export function createInternalId(): string {
  return INTERNAL_ID_PREFIX + randomBytes(INTERNAL_ID_BYTES).toString('hex')
}

/** Shape test for cards/tests only; foreign ids in the stored document are kept verbatim. */
export function isClaudeAccountId(value: unknown): value is string {
  return typeof value === 'string' && INTERNAL_ID_PATTERN.test(value)
}

/** A subscription credential carries `user:inference`; absence is a refusal, not a retry. */
export function isSubscriptionCredential(credentials: Pick<ClaudeCredentials, 'scopes'>): boolean {
  return (credentials.scopes ?? []).includes(SUBSCRIPTION_INFERENCE_SCOPE)
}

/**
 * Account aliases in stable order: uuid, address, then a seed only when neither
 * exists. A seed fingerprints a rotating token and must not dilute real identity.
 */
export function identityKeysFor(credentials: Pick<ClaudeCredentials, 'refreshToken' | 'account'>): string[] {
  const account = credentials.account
  const uuid = nonEmptyString(account?.uuid)?.toLowerCase()
  // The wire's own spelling wins, but an empty `email_address` must fall through to
  // `emailAddress` rather than swallowing it — `??` alone would not.
  const email = nonEmptyString(account?.email_address) ?? nonEmptyString(account?.emailAddress)
  const keys: string[] = []
  if (uuid !== undefined) keys.push('uuid:' + uuid)
  if (email !== undefined) keys.push('email:' + email.toLowerCase())
  if (keys.length === 0) keys.push('seed:' + seedFor(credentials.refreshToken))
  return keys
}

/** Token-digest fallback identity; survives copy-paste but not rotation, an accepted limitation. */
function seedFor(refreshToken: string): string {
  const token = refreshToken.trim()
  return createHash('sha256').update(token).digest('hex').slice(0, IDENTITY_SEED_LENGTH)
}

/**
 * Union aliases append-only: keep existing order, append new keys, never remove a
 * seed, which would recreate a ghost row on the next sign-in.
 */
export function mergeIdentityKeys(existing: readonly string[], incoming: readonly string[]): string[] {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const key of [...existing, ...incoming]) {
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(key)
  }
  return merged
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  return nonEmptyString(value)
}

/** Accept RFC 6749's space-delimited scope string or an SDK array; store an array. */
function normalizeScopes(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/\s+/).filter((scope) => scope !== '')
  if (Array.isArray(value)) {
    const scopes: string[] = []
    for (const entry of value) {
      if (typeof entry !== 'string') throw new Error('Claude credential scopes are invalid')
      const scope = entry.trim()
      if (scope !== '') scopes.push(scope)
    }
    return scopes
  }
  throw new Error('Claude credential scopes are invalid')
}

function parseAccountInfo(value: unknown): ClaudeAccountInfo | undefined {
  if (!isRecord(value)) return undefined
  const account: ClaudeAccountInfo = {}
  const uuid = optionalString(value, 'uuid')
  if (uuid !== undefined) account.uuid = uuid
  const email = optionalString(value, 'email_address')
  if (email !== undefined) account.email_address = email
  const emailAlias = optionalString(value, 'emailAddress')
  if (emailAlias !== undefined) account.emailAddress = emailAlias
  return Object.keys(account).length === 0 ? undefined : account
}

/**
 * Strictly rebuild a credential from validated values so no caller-attached field
 * can break write verification. Wrong shapes throw; missing `user:inference` is refused.
 */
export function parseClaudeCredentials(value: unknown): ClaudeCredentials {
  if (!isRecord(value)) throw new Error('Claude credential payload is invalid')
  const accessToken = nonEmptyString(value.accessToken)
  if (accessToken === undefined) throw new Error('Claude credential is missing its access token')
  const refreshToken = nonEmptyString(value.refreshToken)
  if (refreshToken === undefined) throw new Error('Claude credential is missing its refresh token')
  const expiresAt = value.expiresAt
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new Error('Claude credential expiry is invalid')
  }
  const scopes = value.scopes === undefined || value.scopes === null ? [] : normalizeScopes(value.scopes)
  const credentials: ClaudeCredentials = { accessToken, refreshToken, expiresAt, scopes }
  const subscriptionType = optionalString(value, 'subscriptionType')
  if (subscriptionType !== undefined) credentials.subscriptionType = subscriptionType
  const account = parseAccountInfo(value.account)
  if (account !== undefined) credentials.account = account

  if (scopes.length === 0) {
    throw new Error(
      'Claude credential carries no OAuth scopes, so it is not a subscription '
      + 'credential (it must include ' + SUBSCRIPTION_INFERENCE_SCOPE + '). Sign in again to obtain one.',
    )
  }
  if (!isSubscriptionCredential(credentials)) {
    throw new Error(
      'Claude credential is not a subscription credential: its scopes ['
      + scopes.join(' ') + '] do not include ' + SUBSCRIPTION_INFERENCE_SCOPE + '. Sign in again to obtain one.',
    )
  }
  return credentials
}

function parseAccountRecord(value: unknown): ClaudeAccountRecord | null {
  if (!isRecord(value)) return null
  let credentials: ClaudeCredentials
  try {
    credentials = parseClaudeCredentials(value.credentials)
  } catch {
    // One unreadable record is dropped rather than failing the whole document:
    // a document whose parse throws reports "not signed in" for every account in
    // it, so a single damaged row would take the whole line offline.
    return null
  }
  const identityKeys: string[] = []
  if (Array.isArray(value.identityKeys)) {
    for (const key of value.identityKeys) {
      const normalized = nonEmptyString(key)
      if (normalized !== undefined) identityKeys.push(normalized)
    }
  }
  /**
   * A record without an id is repaired by minting one; a foreign id is kept
   * verbatim, because dropping it would lose an account this module cannot rebuild.
   */
  const internalId = nonEmptyString(value.internalId) ?? createInternalId()
  /** Spread first so fields added by other writers survive unchanged. */
  return { ...value, internalId, identityKeys, credentials }
}

/**
 * Validate a document and migrate the legacy bare credential into a one-account
 * document, minting its internal id at first read.
 */
export function parseClaudeCredentialDocument(value: unknown): ClaudeCredentialDocument {
  if (!isRecord(value)) throw new Error('Claude credential file payload is invalid')
  if (!Array.isArray(value.accounts)) {
    if (value.accessToken !== undefined || value.refreshToken !== undefined) {
      const credentials = parseClaudeCredentials(value)
      return {
        version: CREDENTIAL_DOCUMENT_VERSION,
        accounts: [{ internalId: createInternalId(), identityKeys: identityKeysFor(credentials), credentials }],
      }
    }
    throw new Error('Claude credential file payload is invalid')
  }
  const accounts: ClaudeAccountRecord[] = []
  const seen = new Set<string>()
  for (const entry of value.accounts) {
    const record = parseAccountRecord(entry)
    if (record === null) continue
    /** Duplicate internal ids describe a corrupted file; the first record wins. */
    if (seen.has(record.internalId)) continue
    seen.add(record.internalId)
    accounts.push(record)
  }
  const version = typeof value.version === 'number' && Number.isFinite(value.version)
    ? value.version
    : CREDENTIAL_DOCUMENT_VERSION
  return { ...value, version, accounts }
}

/**
 * Lenient settings parse: one bad field falls back to its default, and unknown keys
 * from older builds are ignored so a model selection cannot make the line unsigned.
 */
export function parseClaudeModelSettings(value: unknown): ClaudeModelSettings {
  const record = isRecord(value) ? value : {}
  const defaults = defaultClaudeSettings()
  const enabledModelIds = Array.isArray(record.enabledModelIds)
    ? record.enabledModelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    : defaults.enabledModelIds
  const contextWindowOverrides: Record<string, number> = {}
  if (isRecord(record.contextWindowOverrides)) {
    for (const [model, window] of Object.entries(record.contextWindowOverrides)) {
      if (typeof window === 'number' && Number.isFinite(window) && window > 0) contextWindowOverrides[model] = window
    }
  }
  const maxTokensOverrides: Record<string, number> = {}
  if (isRecord(record.maxTokensOverrides)) {
    for (const [model, tokens] of Object.entries(record.maxTokensOverrides)) {
      if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) maxTokensOverrides[model] = Math.floor(tokens)
    }
  }
  const defaultReasoningEffort = nonEmptyString(record.defaultReasoningEffort) ?? null
  const fastMode = record.fastMode === true
  const cacheKeepalive = record.cacheKeepalive === true
  const autoCompactSubagents = record.autoCompactSubagents !== false
  const autoCompactAfterTasks = record.autoCompactAfterTasks === true
  const deviceId = typeof record.deviceId === 'string' && /^[0-9a-f]{64}$/.test(record.deviceId) ? record.deviceId : ''
  // An unrecognised tier is read as "not set" rather than passed through: a
  // value the wire would reject must not become a stored preference.
  const cacheTtl = isClaudeCacheTtl(record.cacheTtl) ? record.cacheTtl : null
  const subagentCacheTtl = isClaudeCacheTtl(record.subagentCacheTtl) ? record.subagentCacheTtl : null
  const selectedAccountId = nonEmptyString(record.selectedAccountId) ?? null
  return {
    enabled: record.enabled !== false,
    enabledModelIds,
    contextWindowOverrides,
    maxTokensOverrides,
    defaultReasoningEffort,
    fastMode,
    cacheKeepalive,
    autoCompactSubagents,
    autoCompactAfterTasks,
    deviceId,
    cacheTtl,
    subagentCacheTtl,
    selectedAccountId,
  }
}

/** Merge one patch over a settings document, applying the override semantics. */
function mergeClaudeSettings(current: ClaudeModelSettings, patch: ClaudeSettingsPatch): ClaudeModelSettings {
  return {
    enabled: patch.enabled !== undefined ? patch.enabled : (current.enabled !== false),
    enabledModelIds: patch.enabledModelIds !== undefined ? [...patch.enabledModelIds] : current.enabledModelIds,
    contextWindowOverrides: patch.contextWindowOverrides !== undefined
      ? mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides)
      : current.contextWindowOverrides,
    maxTokensOverrides: patch.maxTokensOverrides !== undefined
      ? mergeContextWindowOverrides(current.maxTokensOverrides, patch.maxTokensOverrides)
      : current.maxTokensOverrides,
    defaultReasoningEffort: patch.defaultReasoningEffort !== undefined
      ? patch.defaultReasoningEffort
      : current.defaultReasoningEffort,
    fastMode: patch.fastMode ?? current.fastMode,
    cacheKeepalive: patch.cacheKeepalive ?? current.cacheKeepalive,
    autoCompactSubagents: patch.autoCompactSubagents ?? current.autoCompactSubagents,
    autoCompactAfterTasks: patch.autoCompactAfterTasks ?? current.autoCompactAfterTasks,
    deviceId: current.deviceId,
    cacheTtl: patch.cacheTtl !== undefined ? patch.cacheTtl : current.cacheTtl,
    subagentCacheTtl: patch.subagentCacheTtl !== undefined ? patch.subagentCacheTtl : current.subagentCacheTtl,
    selectedAccountId: patch.selectedAccountId !== undefined ? patch.selectedAccountId : current.selectedAccountId,
  }
}

export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'claude-credentials.json')
}

export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'claude-models.json')
}

function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}

/**
 * Platform credential backend keyed by provider id. An unsupported platform throws;
 * there is deliberately no plaintext fallback for bearer tokens.
 */
function createCredentialBackend(filePath: string): CredentialStore<ClaudeCredentialDocument> {
  if (process.platform === 'win32') {
    return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseClaudeCredentialDocument)
  }
  if (process.platform === 'darwin') {
    return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseClaudeCredentialDocument)
  }
  if (process.platform === 'linux') {
    return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseClaudeCredentialDocument)
  }
  throw new Error('Claude subscription credential storage requires Windows, macOS, or Linux.')
}

// Refresh, re-login and settings reads share migration ordering per path.
const credentialOperations = new Map<string, Promise<void>>()
const settingsOperations = new Map<string, Promise<void>>()

/** Queue one mutation behind the last one for the same absolute path. */
function serializeOn<T>(operations: Map<string, Promise<void>>, key: string, operation: () => Promise<T>): Promise<T> {
  const result = (operations.get(key) || Promise.resolve()).then(operation)
  const settled = result.then(() => undefined, () => undefined)
  operations.set(key, settled)
  void settled.then(() => {
    if (operations.get(key) === settled) operations.delete(key)
  })
  return result
}

/**
 * Encrypted store; plaintext JSON is migration-only. saveVerified encrypts, reads
 * back, compares, and only then removes plaintext, so a failed write loses nothing.
 */
export class FileCredentialStore {
  constructor(
    private readonly filePath = credentialPath(),
    private readonly backend: CredentialStore<ClaudeCredentialDocument> = createCredentialBackend(filePath),
  ) {}

  /** Human-readable location, in the form the settings card reports it. */
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    const kind = process.platform === 'darwin' ? 'Keychain' : 'Secret Service'
    return kind + ': ' + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }

  /** The single id-minting seam; overridable for deterministic tests. */
  protected createAccountId(): string {
    return createInternalId()
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    return serializeOn(credentialOperations, path.resolve(this.filePath), operation)
  }

  private async removeLegacy(): Promise<void> {
    try {
      await fs.unlink(this.filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Claude legacy credential removal failed')
      }
    }
  }

  private async saveVerified(document: ClaudeCredentialDocument): Promise<ClaudeCredentialDocument> {
    /** Canonicalize before writing so the read-back comparison is meaningful. */
    const canonical = parseClaudeCredentialDocument(document)
    await this.backend.save(canonical)
    const restored = await this.backend.load()
    if (!isDeepStrictEqual(restored, canonical)) {
      throw new Error('Claude encrypted credential verification failed')
    }
    await this.removeLegacy()
    return canonical
  }

  /** Unserialized body shared by {@link read} and the mutations above it. */
  private async readDocument(): Promise<ClaudeCredentialDocument | null> {
    // A damaged or locked secure store must never fall back to stale plaintext.
    const current = await this.backend.load()
    if (current !== null) {
      await this.removeLegacy()
      /**
       * Parse through THIS module even when a backend already validated: guarantees
       * must not depend on which backend was injected. Already-valid data is unchanged;
       * a record without an id is the one repair here.
       */
      return parseClaudeCredentialDocument(current)
    }
    let legacy: string
    try {
      const stats = await fs.lstat(this.filePath)
      if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('Invalid credential file')
      if (process.getuid && stats.uid !== process.getuid()) throw new Error('Invalid credential owner')
      if (process.platform !== 'win32') await fs.chmod(this.filePath, 0o600)
      legacy = await fs.readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new Error('Claude legacy credential read failed')
    }
    let document: ClaudeCredentialDocument
    try {
      document = parseClaudeCredentialDocument(JSON.parse(legacy) as unknown)
    } catch {
      throw new Error('Claude legacy credential payload is invalid')
    }
    return this.saveVerified(document)
  }

  read(): Promise<ClaudeCredentialDocument | null> {
    return this.serialize(() => this.readDocument())
  }

  async listAccounts(): Promise<ClaudeAccountRecord[]> {
    return (await this.read())?.accounts ?? []
  }

  /**
   * Store a credential by merging into its account: uuid/address matches the same
   * internalId and unions aliases instead of adding a ghost row. `options.internalId`
   * addresses a record whose token states no identity.
   */
  saveAccount(
    credentials: ClaudeCredentials,
    options: { internalId?: string } = {},
  ): Promise<ClaudeAccountRecord> {
    return this.serialize(async () => {
      const parsed = parseClaudeCredentials(credentials)
      const keys = identityKeysFor(parsed)
      const explicitId = options.internalId === undefined ? undefined : nonEmptyString(options.internalId)
      if (options.internalId !== undefined && explicitId === undefined) {
        throw new Error('Claude account id is invalid')
      }
      const existing = await this.readDocument()
      const accounts = existing === null ? [] : [...existing.accounts]
      const index = explicitId !== undefined
        ? accounts.findIndex((account) => account.internalId === explicitId)
        : accounts.findIndex((account) => account.identityKeys.some((key) => keys.includes(key)))

      let internalId: string
      if (index === -1) {
        internalId = explicitId ?? this.createAccountId()
        accounts.push({ internalId, identityKeys: keys, credentials: parsed })
      } else {
        const prior = accounts[index] as ClaudeAccountRecord
        /** Spread first so fields added by other writers survive a token refresh. */
        internalId = prior.internalId
        accounts[index] = {
          ...prior,
          internalId: prior.internalId,
          identityKeys: mergeIdentityKeys(prior.identityKeys, keys),
          credentials: parsed,
        }
      }

      const saved = await this.saveVerified({
        ...(existing ?? {}),
        version: existing?.version ?? CREDENTIAL_DOCUMENT_VERSION,
        accounts,
      })
      const record = saved.accounts.find((account) => account.internalId === internalId)
      if (record === undefined) throw new Error('Claude account record was not persisted')
      return record
    })
  }

  write(document: ClaudeCredentialDocument): Promise<void> {
    return this.serialize(async () => {
      await this.saveVerified(document)
    })
  }

  delete(): Promise<void> {
    return this.serialize(async () => {
      // Remove the migration source first so a failed logout cannot resurrect it.
      await this.removeLegacy()
      await this.backend.clear()
    })
  }

  /** Drop exactly one account, by its immutable id. Returns whether it existed. */
  deleteAccount(internalId: string): Promise<boolean> {
    return this.serialize(async () => {
      const existing = await this.readDocument()
      if (existing === null) return false
      const accounts = existing.accounts.filter((account) => account.internalId !== internalId)
      if (accounts.length === existing.accounts.length) return false
      if (accounts.length === 0) {
        // Nothing left to be signed in as: clear rather than leave an empty shell.
        await this.removeLegacy()
        await this.backend.clear()
        return true
      }
      await this.saveVerified({ ...existing, accounts })
      return true
    })
  }
}

/** Plain-JSON model settings used when the settings service is unavailable. */
export class FileModelSettingsStore {
  constructor(private readonly filePath = modelSettingsPath()) {}

  path(): string {
    return this.filePath
  }

  async read(): Promise<ClaudeModelSettings> {
    try {
      const content = await fs.readFile(this.filePath, 'utf8')
      return parseClaudeModelSettings(JSON.parse(content) as unknown)
    } catch {
      // A missing or unreadable settings file falls back to the shipped defaults.
      return defaultClaudeSettings()
    }
  }

  async write(settings: ClaudeModelSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const tmp = this.filePath + '.tmp.' + Date.now()
    await fs.writeFile(tmp, JSON.stringify(settings, null, 2), 'utf8')
    // tmp + rename: a reader never observes a half-written document, and a
    // failed write cannot truncate the settings it was replacing.
    await fs.rename(tmp, this.filePath)
  }

  /** Generate the host-only metadata device id once, under the settings write lock. */
  async ensureDeviceId(): Promise<string> {
    return serializeOn(settingsOperations, path.resolve(this.filePath), async () => {
      const current = await this.read()
      if (current.deviceId !== '') return current.deviceId
      const deviceId = randomBytes(32).toString('hex')
      await this.write({ ...current, deviceId })
      return deviceId
    })
  }

  /** Read-modify-write under the per-path lock; otherwise concurrent patches lose one selection. */
  updateSettings(patch: ClaudeSettingsPatch): Promise<ClaudeModelSettings> {
    return serializeOn(settingsOperations, path.resolve(this.filePath), async () => {
      const next = mergeClaudeSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}

/** Persist via the DSH settings namespace when available, otherwise the JSON file beside credentials. */
export function registerClaudePreferenceStore(
  settings?: unknown,
  fallbackStore = new FileModelSettingsStore(),
): ClaudePreferenceStore {
  if (!hasRegister(settings)) {
    /**
     * Without a settings namespace, use the JSON file beside the credentials. Read
     * once so a selection from the previous run survives the next boot.
     */
    let snapshot: ClaudeModelSettings = defaultClaudeSettings()
    void fallbackStore.read().then((stored) => { snapshot = stored }).catch(() => undefined)
    return {
      status: () => snapshot,
      update: async (patch) => {
        snapshot = await fallbackStore.updateSettings(patch)
        return snapshot
      },
    }
  }

  const scope = settings.register(resolveSettingsNamespace(CLAUDE_PREFERENCES_NAMESPACE), z.object({
    enabled: z.boolean().default(true),
    enabledModelIds: z.array(z.string()).default([...DEFAULT_ENABLED_MODEL_IDS]),
    contextWindowOverrides: z.dict(z.number()).default({}),
    maxTokensOverrides: z.dict(z.number()).default({}),
    defaultReasoningEffort: z.union([z.string(), z.const(null)]).default(null),
    fastMode: z.boolean().default(false),
    cacheKeepalive: z.boolean().default(false),
    autoCompactSubagents: z.boolean().default(true),
    autoCompactAfterTasks: z.boolean().default(false),
    deviceId: z.string().default(''),
    cacheTtl: z.union([z.const('5m'), z.const('1h'), z.const(null)]).default(null),
    subagentCacheTtl: z.union([z.const('5m'), z.const('1h'), z.const(null)]).default(null),
    selectedAccountId: z.union([z.string(), z.const(null)]).default(null),
  })) as SettingsScope<{
    enabled: boolean
    enabledModelIds: string[]
    contextWindowOverrides: Record<string, number>
    maxTokensOverrides: Record<string, number>
    defaultReasoningEffort: string | null
    fastMode: boolean
    cacheKeepalive: boolean
    autoCompactSubagents: boolean
    autoCompactAfterTasks: boolean
    deviceId: string
    cacheTtl: ClaudeCacheTtl | null
    subagentCacheTtl: ClaudeCacheTtl | null
    selectedAccountId: string | null
  }>

  return {
    status: () => {
      const value = scope.get()
      return {
        enabled: value.enabled !== false,
        enabledModelIds: value.enabledModelIds,
        contextWindowOverrides: value.contextWindowOverrides,
        maxTokensOverrides: value.maxTokensOverrides ?? {},
        defaultReasoningEffort: value.defaultReasoningEffort,
        fastMode: value.fastMode === true,
        cacheKeepalive: value.cacheKeepalive === true,
        autoCompactSubagents: value.autoCompactSubagents !== false,
        autoCompactAfterTasks: value.autoCompactAfterTasks === true,
        deviceId: typeof value.deviceId === 'string' && /^[0-9a-f]{64}$/.test(value.deviceId) ? value.deviceId : '',
        cacheTtl: isClaudeCacheTtl(value.cacheTtl) ? value.cacheTtl : null,
        subagentCacheTtl: isClaudeCacheTtl(value.subagentCacheTtl) ? value.subagentCacheTtl : null,
        selectedAccountId: value.selectedAccountId ?? null,
      }
    },
    update: async (patch) => {
      /** Read once; a second read could straddle another writer and lose an update. */
      const current = parseClaudeModelSettings(scope.get())
      const normalized = mergeClaudeSettings(current, patch)
      await scope.update(normalized)
      /** Mirror into the file so a later harness without the register seam keeps the selection. */
      void fallbackStore.updateSettings(patch).catch(() => undefined)
      return normalized
    },
  }
}
