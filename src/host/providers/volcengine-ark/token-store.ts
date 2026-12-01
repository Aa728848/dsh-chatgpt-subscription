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
  ArkImageDetail,
  ArkPlanId,
  ArkReasoningEffort,
} from '../../../shared/volcengine-ark-contracts.ts'
import {
  isArkImageDetail,
  isArkPlanId,
  isArkReasoningEffort,
} from '../../../shared/volcengine-ark-contracts.ts'
import { PROVIDER_ID } from './types.ts'

export interface ArkCredentials {
  /** The plan's own inference key. */
  apiKey: string
  /**
   * Optional Volcengine account access key, used ONLY for the plan's quota read.
   * It is never sent to the inference endpoint; that request carries `apiKey` alone.
   */
  accessKeyId: string | null
  secretAccessKey: string | null
  authenticatedAt: number
}

export interface ArkSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: ArkReasoningEffort | null
  imageDetail: ArkImageDetail
  plan: ArkPlanId
}

export interface ArkSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: ArkReasoningEffort | null
  imageDetail?: ArkImageDetail
  plan?: ArkPlanId
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
const optionalText = (value: unknown): string | null => typeof value === 'string' && value.trim() !== '' ? value.trim() : null

export function parseArkCredentials(value: unknown): ArkCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: 'Volcengine Ark' }))
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error(t('sc.credentialNoApiKey', { provider: 'Volcengine Ark' }))
  const authenticatedAt = typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt)
    ? value.authenticatedAt
    : Date.now()
  return {
    apiKey,
    accessKeyId: optionalText(value.accessKeyId),
    secretAccessKey: optionalText(value.secretAccessKey),
    authenticatedAt,
  }
}

export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'volcengine-ark-credentials.json')
}
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'volcengine-ark-settings.json')
}
function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}
function createCredentialBackend(filePath: string): CredentialStore<ArkCredentials> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseArkCredentials)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseArkCredentials)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseArkCredentials)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: 'Volcengine Ark' }))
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

export class ArkCredentialStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<ArkCredentials>
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<ArkCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ') + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }
  read(): Promise<ArkCredentials | null> {
    return serialize(this.filePath, () => this.backend.load())
  }
  write(credentials: ArkCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseArkCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: 'Volcengine Ark' }))
    })
  }
  delete(): Promise<void> {
    return serialize(this.filePath, () => this.backend.clear())
  }
}

export const ARK_SELECTION_VERSION = 2
/**
 * The selection the pre-release build shipped. A document still holding exactly it,
 * without the marker, was never edited: it migrates to null (all models), not to an
 * explicit all-off. The marker is what keeps a genuine all-off from being flipped back.
 */
const PRE_RELEASE_DEFAULT_IDS = ['ark-code-latest', 'doubao-seed-2.1-pro']
const sameIds = (left: readonly string[] | null, right: readonly string[]): boolean =>
  left !== null && left.length === right.length && left.every(id => right.includes(id))

export function defaultArkSettings(): ArkSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: ARK_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    plan: 'coding',
  }
}

export function parseArkSettings(value: unknown): ArkSettings {
  const fallback = defaultArkSettings()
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
  const uneditedPreRelease = value.selectionVersion !== ARK_SELECTION_VERSION
    && (value.enabledModelIds === undefined || sameIds(parsedIds, PRE_RELEASE_DEFAULT_IDS))
  return {
    enabled: value.enabled !== false,
    enabledModelIds: uneditedPreRelease ? null : parsedIds,
    selectionVersion: ARK_SELECTION_VERSION,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isArkReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    imageDetail: isArkImageDetail(value.imageDetail) ? value.imageDetail : 'auto',
    plan: isArkPlanId(value.plan) ? value.plan : 'coding',
  }
}

export function mergeArkSettings(current: ArkSettings, patch: ArkSettingsPatch): ArkSettings {
  return parseArkSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    selectionVersion: ARK_SELECTION_VERSION,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
  })
}

let writeSequence = 0
export class ArkSettingsStore {
  private readonly filePath: string
  private migration: Promise<void> | undefined
  constructor(filePath: string = modelSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<ArkSettings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      const parsed = parseArkSettings(raw)
      if (isRecord(raw) && raw.selectionVersion !== ARK_SELECTION_VERSION) {
        // Persist the marker once; a migration write failure never discards the readable settings.
        this.migration ??= this.write(parsed).catch(() => undefined)
        await this.migration
      }
      return parsed
    } catch { return defaultArkSettings() }
  }
  async write(settings: ArkSettings): Promise<void> {
    const normalized = parseArkSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseArkSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.modelSettingsWriteFailed', { provider: 'Volcengine Ark' }))
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  updateSettings(patch: ArkSettingsPatch): Promise<ArkSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeArkSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}
