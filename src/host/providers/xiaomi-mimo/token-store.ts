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
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import type {
  XiaomiMimoCacheTtl,
  XiaomiMimoImageDetail,
  XiaomiMimoReasoningEffort,
  XiaomiMimoRegion,
} from '../../../shared/xiaomi-mimo-contracts.ts'
import {
  isXiaomiMimoCacheTtl,
  isXiaomiMimoImageDetail,
  isXiaomiMimoReasoningEffort,
  isXiaomiMimoRegion,
} from '../../../shared/xiaomi-mimo-contracts.ts'
import { PROVIDER_ID, XIAOMI_MIMO_DEFAULT_REGION, XIAOMI_MIMO_MAX_PIXELS, XIAOMI_MIMO_MIN_PIXELS } from './types.ts'

export interface XiaomiMimoCredentials {
  apiKey: string
  authenticatedAt: number
}

export interface XiaomiMimoSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  region: XiaomiMimoRegion
  defaultReasoningEffort: XiaomiMimoReasoningEffort | null
  cacheEnabled: boolean
  cacheTtl: XiaomiMimoCacheTtl
  thinkingSummary: boolean
  imageDetail: XiaomiMimoImageDetail
  maxPixels: number | null
}

export interface XiaomiMimoSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  region?: XiaomiMimoRegion
  defaultReasoningEffort?: XiaomiMimoReasoningEffort | null
  cacheEnabled?: boolean
  cacheTtl?: XiaomiMimoCacheTtl
  thinkingSummary?: boolean
  imageDetail?: XiaomiMimoImageDetail
  maxPixels?: number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseXiaomiMimoCredentials(value: unknown): XiaomiMimoCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: 'Xiaomi MiMo Token Plan' }))
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error(t('sc.credentialNoApiKey', { provider: 'Xiaomi MiMo Token Plan' }))
  const authenticatedAt = typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt)
    ? value.authenticatedAt
    : Date.now()
  return { apiKey, authenticatedAt }
}

export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'xiaomi-mimo-credentials.json')
}
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'xiaomi-mimo-settings.json')
}
function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}
function createCredentialBackend(filePath: string): CredentialStore<XiaomiMimoCredentials> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseXiaomiMimoCredentials)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseXiaomiMimoCredentials)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseXiaomiMimoCredentials)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: 'Xiaomi MiMo Token Plan' }))
}

const operations = new Map<string, Promise<void>>()
function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(key)
  const result = (operations.get(resolved) ?? Promise.resolve()).then(operation)
  const settled = result.then(() => undefined, () => undefined)
  operations.set(resolved, settled)
  void settled.then(() => { if (operations.get(resolved) === settled) operations.delete(resolved) })
  return result
}

export class XiaomiMimoCredentialStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<XiaomiMimoCredentials>
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<XiaomiMimoCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ') + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }
  read(): Promise<XiaomiMimoCredentials | null> {
    return serialize(this.filePath, () => this.backend.load())
  }
  write(credentials: XiaomiMimoCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseXiaomiMimoCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: 'Xiaomi MiMo Token Plan' }))
    })
  }
  delete(): Promise<void> {
    return serialize(this.filePath, () => this.backend.clear())
  }
}

/**
 * This line ships its first selection semantics already: there is no earlier
 * on-disk default to reinterpret, so the version marker only guards future
 * migrations (and `null` means "the shipped default", not "everything off").
 */
export const XIAOMI_MIMO_SELECTION_VERSION = 1
const V1_DEFAULT_IDS: readonly string[] = []
const sameIds = (left: readonly string[] | null, right: readonly string[]): boolean => left !== null && left.length === right.length && left.every(id => right.includes(id))

export function defaultXiaomiMimoSettings(): XiaomiMimoSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: XIAOMI_MIMO_SELECTION_VERSION,
    contextWindowOverrides: {},
    region: XIAOMI_MIMO_DEFAULT_REGION,
    defaultReasoningEffort: null,
    cacheEnabled: true,
    cacheTtl: '5m',
    thinkingSummary: true,
    imageDetail: 'auto',
    maxPixels: null,
  }
}

function validPixels(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= XIAOMI_MIMO_MIN_PIXELS && value <= XIAOMI_MIMO_MAX_PIXELS ? value : null
}

export function parseXiaomiMimoSettings(value: unknown): XiaomiMimoSettings {
  const fallback = defaultXiaomiMimoSettings()
  if (!isRecord(value)) return fallback
  const overrides: Record<string, number> = {}
  if (isRecord(value.contextWindowOverrides)) {
    for (const [id, raw] of Object.entries(value.contextWindowOverrides)) {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) overrides[id] = raw
    }
  }
  const parsedIds = Array.isArray(value.enabledModelIds)
    ? [...new Set(value.enabledModelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
    : null
  const uneditedV1 = value.selectionVersion !== XIAOMI_MIMO_SELECTION_VERSION
    && (value.enabledModelIds === undefined || sameIds(parsedIds, V1_DEFAULT_IDS))
  return {
    enabled: value.enabled !== false,
    enabledModelIds: uneditedV1 ? null : parsedIds,
    selectionVersion: XIAOMI_MIMO_SELECTION_VERSION,
    contextWindowOverrides: overrides,
    region: isXiaomiMimoRegion(value.region) ? value.region : XIAOMI_MIMO_DEFAULT_REGION,
    defaultReasoningEffort: isXiaomiMimoReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    cacheEnabled: value.cacheEnabled !== false,
    cacheTtl: isXiaomiMimoCacheTtl(value.cacheTtl) ? value.cacheTtl : '5m',
    thinkingSummary: value.thinkingSummary !== false,
    imageDetail: isXiaomiMimoImageDetail(value.imageDetail) ? value.imageDetail : 'auto',
    maxPixels: value.maxPixels === null ? null : validPixels(value.maxPixels),
  }
}

export function mergeXiaomiMimoSettings(current: XiaomiMimoSettings, patch: XiaomiMimoSettingsPatch): XiaomiMimoSettings {
  return parseXiaomiMimoSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    selectionVersion: XIAOMI_MIMO_SELECTION_VERSION,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
    maxPixels: patch.maxPixels === undefined ? current.maxPixels : patch.maxPixels,
  })
}

let writeSequence = 0
export class XiaomiMimoSettingsStore {
  private readonly filePath: string
  private migration: Promise<void> | undefined
  constructor(filePath: string = modelSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<XiaomiMimoSettings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      const parsed = parseXiaomiMimoSettings(raw)
      if (isRecord(raw) && raw.selectionVersion !== XIAOMI_MIMO_SELECTION_VERSION) {
        // Persist the marker once; a migration write failure never discards the readable settings.
        this.migration ??= this.write(parsed).catch(() => undefined)
        await this.migration
      }
      return parsed
    } catch { return defaultXiaomiMimoSettings() }
  }
  async write(settings: XiaomiMimoSettings): Promise<void> {
    const normalized = parseXiaomiMimoSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseXiaomiMimoSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.modelSettingsWriteFailed', { provider: 'Xiaomi MiMo Token Plan' }))
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  updateSettings(patch: XiaomiMimoSettingsPatch): Promise<XiaomiMimoSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeXiaomiMimoSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}
