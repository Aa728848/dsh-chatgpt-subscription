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
  QianfanImageDetail,
  QianfanDeploymentId,
  QianfanReasoningEffort,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import {
  isQianfanImageDetail,
  isQianfanDeploymentId,
  isQianfanReasoningEffort,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import { PROVIDER_ID } from './types.ts'

export interface QianfanCredentials {
  /** The plan's own inference key. */
  apiKey: string
  authenticatedAt: number
}

export interface QianfanSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: QianfanReasoningEffort | null
  imageDetail: QianfanImageDetail
  deployment: QianfanDeploymentId
}

export interface QianfanSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: QianfanReasoningEffort | null
  imageDetail?: QianfanImageDetail
  deployment?: QianfanDeploymentId
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseQianfanCredentials(value: unknown): QianfanCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: '千帆 Token Plan' }))
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error(t('sc.credentialNoApiKey', { provider: '千帆 Token Plan' }))
  const authenticatedAt = typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt)
    ? value.authenticatedAt
    : Date.now()
  return { apiKey, authenticatedAt }
}

export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'qianfan-token-plan-credentials.json')
}
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'qianfan-token-plan-settings.json')
}
function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}
function createCredentialBackend(filePath: string): CredentialStore<QianfanCredentials> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseQianfanCredentials)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseQianfanCredentials)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseQianfanCredentials)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: '千帆 Token Plan' }))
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

export class QianfanCredentialStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<QianfanCredentials>
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<QianfanCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ') + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }
  read(): Promise<QianfanCredentials | null> {
    return serialize(this.filePath, () => this.backend.load())
  }
  write(credentials: QianfanCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseQianfanCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: '千帆 Token Plan' }))
    })
  }
  delete(): Promise<void> {
    return serialize(this.filePath, () => this.backend.clear())
  }
}

export const QIANFAN_SELECTION_VERSION = 2
/**
 * The selection the pre-release build shipped. A document still holding exactly it,
 * without the mqianfaner, was never edited: it migrates to null (all models), not to an
 * explicit all-off. The mqianfaner is what keeps a genuine all-off from being flipped back.
 */
const PRE_RELEASE_DEFAULT_IDS = ['qianfan-code-latest', 'deepseek-v4.1-flash']
const sameIds = (left: readonly string[] | null, right: readonly string[]): boolean =>
  left !== null && left.length === right.length && left.every(id => right.includes(id))

export function defaultQianfanSettings(): QianfanSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: QIANFAN_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    deployment: 'personal',
  }
}

export function parseQianfanSettings(value: unknown): QianfanSettings {
  const fallback = defaultQianfanSettings()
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
  const uneditedPreRelease = value.selectionVersion !== QIANFAN_SELECTION_VERSION
    && (value.enabledModelIds === undefined || sameIds(parsedIds, PRE_RELEASE_DEFAULT_IDS))
  return {
    enabled: value.enabled !== false,
    enabledModelIds: uneditedPreRelease ? null : parsedIds,
    selectionVersion: QIANFAN_SELECTION_VERSION,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isQianfanReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    imageDetail: isQianfanImageDetail(value.imageDetail) ? value.imageDetail : 'auto',
    deployment: isQianfanDeploymentId(value.deployment) ? value.deployment : 'personal',
  }
}

export function mergeQianfanSettings(current: QianfanSettings, patch: QianfanSettingsPatch): QianfanSettings {
  return parseQianfanSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    selectionVersion: QIANFAN_SELECTION_VERSION,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
  })
}

let writeSequence = 0
export class QianfanSettingsStore {
  private readonly filePath: string
  private migration: Promise<void> | undefined
  constructor(filePath: string = modelSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<QianfanSettings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      const parsed = parseQianfanSettings(raw)
      if (isRecord(raw) && raw.selectionVersion !== QIANFAN_SELECTION_VERSION) {
        // Persist the mqianfaner once; a migration write failure never discards the readable settings.
        this.migration ??= this.write(parsed).catch(() => undefined)
        await this.migration
      }
      return parsed
    } catch { return defaultQianfanSettings() }
  }
  async write(settings: QianfanSettings): Promise<void> {
    const normalized = parseQianfanSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseQianfanSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.modelSettingsWriteFailed', { provider: '千帆 Token Plan' }))
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  updateSettings(patch: QianfanSettingsPatch): Promise<QianfanSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeQianfanSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}
