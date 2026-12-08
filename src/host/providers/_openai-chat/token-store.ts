/**
 * Shared credential and settings store primitives for single-key OpenAI-compatible
 * provider lines. Preserves OS-backed credential encryption, serialized writes,
 * post-write `isDeepStrictEqual` verification, `0o600` settings files, and the
 * `null` (unset = default) vs `[]` (explicit all-off) model-selection contract.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { WindowsDpapiCredentialStore } from '../../infra/storage/token-store-windows.ts'
import { MacKeychainCredentialStore } from '../../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore } from '../../infra/storage/credential-store-secret-service.ts'
import { dshHomeDir } from '../../common/home.ts'
import { t } from '../../common/i18n/index.ts'
import { credentialsRecordKey, type CredentialsRecordSeam } from '../../common/credentials-compat.ts'
import {
  CredentialsRecordStore,
  poolStorageCredentials,
  poolStorageMode,
  poolStorageReady,
  poolStorageRevision,
} from '../../common/pool-storage.ts'
import { isRecord, optionalString } from '../../common/json-utils.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'

export interface BaseApiKeyCredentials {
  apiKey: string
  authenticatedAt: number
}

export interface BaseSingleKeySettings<
  TEffort extends string = string,
  TImageDetail extends string = string,
> {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: TEffort | null
  imageDetail: TImageDetail
}

export interface BaseSingleKeySettingsPatch<
  TEffort extends string = string,
  TImageDetail extends string = string,
> {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: TEffort | null
  imageDetail?: TImageDetail
}

export interface SingleKeyCredentialStoreConfig<TCreds> {
  providerId: string
  providerLabel: string
  parse: (value: unknown) => TCreds
}

export interface BaseSettingsParseSpec<TEffort extends string, TImageDetail extends string> {
  selectionVersion: number
  /** Pre-release default selection migrated to `null` when `selectionVersion` is outdated/missing. */
  legacyDefaultIds?: readonly string[]
  isReasoningEffort: (value: unknown) => value is TEffort
  isImageDetail: (value: unknown) => value is TImageDetail
  defaultImageDetail: TImageDetail
}

export interface SingleKeySettingsStoreConfig<TSettings extends { selectionVersion: number }, TPatch> {
  providerLabel: string
  selectionVersion: number
  defaults: () => TSettings
  parse: (value: unknown) => TSettings
  merge: (current: TSettings, patch: TPatch) => TSettings
  /** Persist `selectionVersion` once on read when an older/unmarked file is encountered. Defaults to `true`. */
  migrateOnRead?: boolean
}

export function storageFilePath(fileName: string): string {
  return path.join(dshHomeDir(), 'storages', fileName)
}

export function optionalTrimmedNull(value: unknown): string | null {
  return optionalString(value) ?? null
}

export function validPixelBudget(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : null
}

export function parseApiKeyCredentials(value: unknown, providerLabel: string): BaseApiKeyCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: providerLabel }))
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error(t('sc.credentialNoApiKey', { provider: providerLabel }))
  const authenticatedAt = typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt)
    ? value.authenticatedAt
    : Date.now()
  return { apiKey, authenticatedAt }
}

function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}

const CREDENTIAL_RECORD_SCOPE = 'dsh-chatgpt-subscription'

function credentialRecordKey(filePath: string): string {
  return credentialsRecordKey(CREDENTIAL_RECORD_SCOPE, `single-key-${credentialAccount(filePath)}`)
}

/** Every operation fails with the selected backend's reason; keyring is never substituted. */
class UnavailableCredentialStore<TCreds> implements CredentialStore<TCreds> {
  private readonly message: string

  constructor(message: string) {
    this.message = message
  }

  async load(): Promise<TCreds | null> {
    throw new Error(this.message)
  }

  async save(): Promise<void> {
    throw new Error(this.message)
  }

  async clear(): Promise<void> {
    throw new Error(this.message)
  }
}

function createCredentialBackend<TCreds>(
  config: SingleKeyCredentialStoreConfig<TCreds>,
  filePath: string,
): CredentialStore<TCreds> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', config.parse)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(config.providerId, credentialAccount(filePath), config.parse)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(config.providerId, credentialAccount(filePath), config.parse)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: config.providerLabel }))
}

const operations = new Map<string, Promise<void>>()

function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(key)
  const result = (operations.get(resolved) ?? Promise.resolve()).then(operation)
  const settled = result.then(() => undefined, () => undefined)
  operations.set(resolved, settled)
  void settled.then(() => {
    if (operations.get(resolved) === settled) operations.delete(resolved)
  })
  return result
}

export class SingleKeyCredentialStore<TCreds> {
  private readonly config: SingleKeyCredentialStoreConfig<TCreds>
  private readonly filePath: string
  private readonly explicitBackend: CredentialStore<TCreds> | undefined
  private resolved: {
    mode: 'keyring' | 'credentials'
    revision: number
    seam?: CredentialsRecordSeam
    backend: CredentialStore<TCreds>
  } | undefined

  constructor(
    config: SingleKeyCredentialStoreConfig<TCreds>,
    filePath: string,
    backend?: CredentialStore<TCreds>,
  ) {
    this.config = config
    this.filePath = filePath
    this.explicitBackend = backend
  }

  path(): string {
    if (this.explicitBackend === undefined && poolStorageMode() === 'credentials') {
      return `credentials://${credentialRecordKey(this.filePath)}`
    }
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ')
      + this.config.providerId + '/' + credentialAccount(this.filePath)
  }

  /**
   * Resolution happens inside the path's operation queue, so a mode switch cannot
   * interleave with a write's save-and-verify pair. Keyring caches by choice and
   * revision; credentials also binds the live seam identity because the service can
   * mount or be replaced without a settings revision change.
   */
  private async backend(): Promise<CredentialStore<TCreds>> {
    if (this.explicitBackend !== undefined) return this.explicitBackend
    await poolStorageReady()
    const mode = poolStorageMode()
    const revision = poolStorageRevision()
    if (mode === 'credentials') {
      const seam = poolStorageCredentials()
      // Never cache absence: a service that mounts later must work on the next call.
      if (seam === undefined) return new UnavailableCredentialStore<TCreds>(t('sc.credentialsServiceUnavailable'))
      if (this.resolved?.mode === mode && this.resolved.revision === revision && this.resolved.seam === seam) {
        return this.resolved.backend
      }
      const backend = new CredentialsRecordStore(seam, credentialRecordKey(this.filePath), this.config.parse, {
        invalidRecord: () => t('sc.credentialRecordInvalid'),
        invalidPayload: () => t('sc.credentialRecordPayloadInvalid'),
      })
      this.resolved = { mode, revision, seam, backend }
      return backend
    }

    if (this.resolved?.mode === mode && this.resolved.revision === revision) return this.resolved.backend
    const backend = createCredentialBackend(this.config, this.filePath)
    this.resolved = { mode, revision, backend }
    return backend
  }

  read(): Promise<TCreds | null> {
    return serialize(this.filePath, async () => (await this.backend()).load())
  }

  write(credentials: TCreds): Promise<void> {
    return serialize(this.filePath, async () => {
      const backend = await this.backend()
      const normalized = this.config.parse(credentials)
      await backend.save(normalized)
      const restored = await backend.load()
      if (!isDeepStrictEqual(restored, normalized)) {
        throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: this.config.providerLabel }))
      }
    })
  }

  delete(): Promise<void> {
    return serialize(this.filePath, async () => (await this.backend()).clear())
  }
}

function sameIds(left: readonly string[] | null, right: readonly string[]): boolean {
  return left !== null && left.length === right.length && left.every(id => right.includes(id))
}

export function parseBaseSingleKeySettings<TEffort extends string, TImageDetail extends string>(
  value: Record<string, unknown>,
  spec: BaseSettingsParseSpec<TEffort, TImageDetail>,
): BaseSingleKeySettings<TEffort, TImageDetail> {
  const overrides: Record<string, number> = {}
  if (isRecord(value.contextWindowOverrides)) {
    for (const [id, raw] of Object.entries(value.contextWindowOverrides)) {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) overrides[id] = raw
    }
  }
  const parsedIds = Array.isArray(value.enabledModelIds)
    ? [...new Set(value.enabledModelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
    : null
  const legacy = spec.legacyDefaultIds
  const uneditedLegacy = legacy !== undefined && legacy.length > 0
    && value.selectionVersion !== spec.selectionVersion
    && (value.enabledModelIds === undefined || sameIds(parsedIds, legacy))
  return {
    enabled: value.enabled !== false,
    enabledModelIds: uneditedLegacy ? null : parsedIds,
    selectionVersion: spec.selectionVersion,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: spec.isReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    imageDetail: spec.isImageDetail(value.imageDetail) ? value.imageDetail : spec.defaultImageDetail,
  }
}

export function mergeSingleKeySettings<
  TSettings extends BaseSingleKeySettings,
  TPatch extends BaseSingleKeySettingsPatch,
>(
  current: TSettings,
  patch: TPatch,
  selectionVersion: number,
  parse: (value: unknown) => TSettings,
): TSettings {
  const definedPatch: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(patch)) {
    if (val !== undefined) definedPatch[key] = val
  }
  return parse({
    ...current,
    ...definedPatch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    selectionVersion,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
  })
}

let writeSequence = 0

export class SingleKeySettingsStore<TSettings extends { selectionVersion: number }, TPatch> {
  private readonly config: SingleKeySettingsStoreConfig<TSettings, TPatch>
  private readonly filePath: string
  private migration: Promise<void> | undefined

  constructor(config: SingleKeySettingsStoreConfig<TSettings, TPatch>, filePath: string) {
    this.config = config
    this.filePath = filePath
  }

  path(): string {
    return this.filePath
  }

  async read(): Promise<TSettings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      const parsed = this.config.parse(raw)
      if (this.config.migrateOnRead !== false && isRecord(raw) && raw.selectionVersion !== this.config.selectionVersion) {
        // Persist the marker once; a migration write failure never discards readable settings.
        this.migration ??= this.write(parsed).catch(() => undefined)
        await this.migration
      }
      return parsed
    } catch {
      return this.config.defaults()
    }
  }

  async write(settings: TSettings): Promise<void> {
    const normalized = this.config.parse(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = this.config.parse(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) {
        throw new Error(t('sc.modelSettingsWriteFailed', { provider: this.config.providerLabel }))
      }
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }

  updateSettings(patch: TPatch): Promise<TSettings> {
    return serialize(this.filePath, async () => {
      const next = this.config.merge(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}
