/**
 * Shared credential parsing, OS keyring wrapper, and atomic JSON model-settings
 * persistence for key-and-OAuth lines (`cline-pass` and `opendesign`).
 */
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { WindowsDpapiCredentialStore } from '../../infra/storage/token-store-windows.ts'
import { MacKeychainCredentialStore } from '../../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore } from '../../infra/storage/credential-store-secret-service.ts'
import { isRecord } from '../../common/json-utils.ts'
import { poolStorageFile } from './key-pool.ts'

export { poolStorageFile as storageFilePath }

/** Non-secret metadata shared by pooled API-key and OAuth credential records. */
export interface KeyCredentialBase {
  /** User-chosen label so several accounts are distinguishable. */
  alias?: string
  /** Unix milliseconds the credential was added to the pool. */
  addedAt?: number
  /** Per-account gateway override; empty means the line's own base URL. */
  baseURL?: string
}

/** Static host-only API key credential record. */
export interface StaticApiKeyCredentials extends KeyCredentialBase {
  /** Absent on records written before explicit kind tagging. */
  kind?: 'api-key'
  /** Host-only bearer key. */
  apiKey: string
}

/** Base catalog entry published by a gateway scan. */
export interface BaseCatalogModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  input?: string[]
  efforts?: string[]
}

/** Common model and transport settings fields. `enabledModelIds === null` means "no filter"
 * so models added by later scans stay visible rather than being hidden by an earlier list. */
export interface BaseModelSettings<TModel extends BaseCatalogModel = BaseCatalogModel> {
  enabled: boolean
  baseURL: string
  enabledModelIds: string[] | null
  catalogModels: TModel[]
  /** Models the route must not advertise even though it still knows them. */
  hiddenModels: string[]
  /** Per-model context-window override; absent uses the resolved window. */
  contextWindowOverrides: Record<string, number>
  defaultContextWindow: number
  defaultMaxTokens: number
  maxConcurrentRequests: number
  streamIdleTimeoutMs: number
}

export interface PreferenceStore<TSettings> {
  status(): TSettings
  read(): Promise<TSettings>
  update(patch: Partial<TSettings>): Promise<TSettings>
}

export interface ModelSettingsDefaults {
  baseURL: string
  contextWindow: number
  maxTokens: number
  maxConcurrentRequests: number
  streamIdleTimeoutMs: number
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function optionalCredentialString(
  record: Record<string, unknown>,
  key: string,
  label: string,
  what = 'credential',
): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${label} ${what} field is invalid`)
  return value
}

/** Validate a stored credential payload as either a provider-specific OAuth session or a static API key. */
export function parseKeyOrOAuthCredentials<
  TOAuth extends KeyCredentialBase,
  TApiKey extends StaticApiKeyCredentials = StaticApiKeyCredentials,
>(
  value: unknown,
  label: string,
  parseOAuth: (record: Record<string, unknown>, common: KeyCredentialBase) => TOAuth | null,
): TOAuth | TApiKey {
  if (!isRecord(value)) {
    throw new Error(`${label} credential payload is invalid`)
  }
  const alias = optionalCredentialString(value, 'alias', label)
  const baseURL = optionalCredentialString(value, 'baseURL', label)
  const addedAt = typeof value.addedAt === 'number' && Number.isFinite(value.addedAt) ? value.addedAt : undefined
  const common: KeyCredentialBase = {
    ...(alias === undefined ? {} : { alias }),
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(addedAt === undefined ? {} : { addedAt }),
  }

  const oauth = parseOAuth(value, common)
  if (oauth !== null) return oauth

  const apiKey = value.apiKey
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new Error(`${label} credential is missing its API key`)
  }
  return {
    ...(value.kind === 'api-key' ? { kind: 'api-key' as const } : {}),
    apiKey: apiKey.trim(),
    ...common,
  } as TApiKey
}

/**
 * OS credential backend for the single-key store: DPAPI on Windows, Keychain on macOS,
 * Secret Service on Linux. Plaintext JSON is never used as the live credential store.
 */
export function createPlatformCredentialBackend<TCredentials>(
  filePath: string,
  service: string,
  label: string,
  parse: (value: unknown) => TCredentials,
): CredentialStore<TCredentials> {
  if (process.platform === 'win32') {
    return new WindowsDpapiCredentialStore(`${filePath}.dpapi`, parse)
  }
  const account = sha256Hex(path.resolve(filePath))
  if (process.platform === 'darwin') {
    return new MacKeychainCredentialStore(service, account, parse)
  }
  if (process.platform === 'linux') {
    return new SecretServiceCredentialStore(service, account, parse)
  }
  throw new Error(`${label} credential storage requires Windows, macOS, or Linux.`)
}

/** Encrypted single-credential store backed by the platform keyring or DPAPI. */
export class EncryptedFileCredentialStore<TCredentials> {
  constructor(
    private readonly filePath: string,
    private readonly backend: CredentialStore<TCredentials>,
  ) {}

  path(): string {
    return this.filePath
  }

  async read(): Promise<TCredentials | null> {
    return this.backend.load()
  }

  async write(credentials: TCredentials): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    await this.backend.save(credentials)
  }

  async clear(): Promise<void> {
    await this.backend.clear()
  }
}

export function readNumberOverrides(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {}
  const overrides: Record<string, number> = {}
  for (const [model, size] of Object.entries(value)) {
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) continue
    overrides[model] = size
  }
  return overrides
}

export function positiveInteger(value: unknown, fallback: number, allowZero = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) return fallback
  return value
}

export function readCatalogModels<TModel extends BaseCatalogModel = BaseCatalogModel>(
  value: unknown,
  options?: {
    dropEmptyEfforts?: boolean
    extend?: (record: Record<string, unknown>, base: BaseCatalogModel) => TModel
  },
): TModel[] {
  if (!Array.isArray(value)) return []
  const models: TModel[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.id !== 'string' || record.id.length === 0) continue
    const model: BaseCatalogModel = { id: record.id }
    if (typeof record.name === 'string' && record.name.length > 0) model.name = record.name
    if (typeof record.contextWindow === 'number' && Number.isSafeInteger(record.contextWindow) && record.contextWindow > 0) {
      model.contextWindow = record.contextWindow
    }
    if (typeof record.maxTokens === 'number' && Number.isSafeInteger(record.maxTokens) && record.maxTokens > 0) {
      model.maxTokens = record.maxTokens
    }
    if (typeof record.reasoning === 'boolean') model.reasoning = record.reasoning
    if (Array.isArray(record.input)) {
      model.input = record.input.filter((item): item is string => typeof item === 'string')
    }
    if (Array.isArray(record.efforts)) {
      if (options?.dropEmptyEfforts) {
        const efforts = record.efforts.filter((item): item is string => typeof item === 'string' && item !== '')
        if (efforts.length > 0) model.efforts = efforts
      } else {
        model.efforts = record.efforts.filter((item): item is string => typeof item === 'string')
      }
    }
    models.push(options?.extend ? options.extend(record, model) : (model as TModel))
  }
  return models
}

export function parseBaseModelSettings<TModel extends BaseCatalogModel>(
  record: Record<string, unknown>,
  defaults: ModelSettingsDefaults,
  catalogModels: TModel[],
): BaseModelSettings<TModel> {
  const enabledModelIds = record.enabledModelIds === null
    ? null
    : Array.isArray(record.enabledModelIds)
      ? record.enabledModelIds.filter((id): id is string => typeof id === 'string')
      : null
  return {
    enabled: record.enabled !== false,
    baseURL: typeof record.baseURL === 'string' && record.baseURL.trim() !== '' ? record.baseURL.trim() : defaults.baseURL,
    enabledModelIds,
    catalogModels,
    hiddenModels: Array.isArray(record.hiddenModels)
      ? record.hiddenModels.filter((id): id is string => typeof id === 'string')
      : [],
    contextWindowOverrides: readNumberOverrides(record.contextWindowOverrides),
    defaultContextWindow: positiveInteger(record.defaultContextWindow, defaults.contextWindow),
    defaultMaxTokens: positiveInteger(record.defaultMaxTokens, defaults.maxTokens),
    maxConcurrentRequests: positiveInteger(record.maxConcurrentRequests, defaults.maxConcurrentRequests, true),
    streamIdleTimeoutMs: positiveInteger(record.streamIdleTimeoutMs, defaults.streamIdleTimeoutMs),
  }
}

/**
 * Atomic JSON store for per-line model settings. Writes use temp + rename so a crash
 * mid-write preserves the prior document, and are serialized behind one queue so concurrent
 * read-modify-write mutations (e.g. background catalog sync + selection change) never
 * overwrite each other's fields.
 */
export class JsonModelSettingsStore<
  TSettings extends { contextWindowOverrides: Record<string, number> },
> implements PreferenceStore<TSettings> {
  private cached: TSettings | null = null
  private loadPromise: Promise<TSettings> | null = null
  private pending: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly filePath: string,
    private readonly config: {
      version: number
      parse: (value: unknown) => TSettings
      defaults: () => TSettings
    },
  ) {}

  path(): string {
    return this.filePath
  }

  status(): TSettings {
    return this.cached ?? this.config.defaults()
  }

  /** Synchronous read for activation-time checks before `apply()` returns and tool lists snapshot. */
  readSync(): TSettings {
    if (this.cached !== null) return this.cached
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      this.cached = this.config.parse(parsed)
      return this.cached
    } catch {
      this.cached = this.config.defaults()
      return this.cached
    }
  }

  async read(): Promise<TSettings> {
    if (this.cached !== null) return this.cached
    if (this.loadPromise !== null) return this.loadPromise
    this.loadPromise = this.load().finally(() => {
      this.loadPromise = null
    })
    return this.loadPromise
  }

  private async load(): Promise<TSettings> {
    try {
      const content = await fs.readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(content)
      this.cached = this.config.parse(parsed)
      return this.cached
    } catch {
      // Missing or unreadable settings file falls back to clean defaults.
    }
    this.cached = this.config.defaults()
    return this.cached
  }

  /** Serialize one document operation; flatten tail rejections so one failure never poisons queued writes. */
  protected async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation)
    this.pending = result.then(() => undefined, () => undefined)
    return await result
  }

  /** Replace the whole document, queued behind any write already in flight. */
  async write(settings: TSettings): Promise<TSettings> {
    return await this.exclusive(() => this.writeUnlocked(settings))
  }

  /** File write for callers already holding `exclusive` (re-entering `write()` would deadlock). */
  protected async writeUnlocked(settings: TSettings): Promise<TSettings> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp.${Date.now()}`
    await fs.writeFile(tmp, JSON.stringify({ version: this.config.version, ...settings }, null, 2), 'utf8')
    await fs.rename(tmp, this.filePath)
    this.cached = settings
    return settings
  }

  protected async mutate(transform: (current: TSettings) => TSettings): Promise<TSettings> {
    return await this.exclusive(async () => {
      const current = await this.read()
      return await this.writeUnlocked(transform(current))
    })
  }

  async update(patch: Partial<TSettings>): Promise<TSettings> {
    return await this.mutate((current) => ({
      ...current,
      ...patch,
      // Replace the override map as a whole so callers can clear entries.
      contextWindowOverrides: patch.contextWindowOverrides === undefined
        ? current.contextWindowOverrides
        : patch.contextWindowOverrides,
    }))
  }

  /** Store or clear (null) one model's context-window override. */
  async setContextWindowOverride(model: string, contextWindow: number | null): Promise<TSettings> {
    return await this.mutate((current) => {
      const overrides = { ...current.contextWindowOverrides }
      if (contextWindow === null) delete overrides[model]
      else overrides[model] = contextWindow
      return { ...current, contextWindowOverrides: overrides }
    })
  }
}
