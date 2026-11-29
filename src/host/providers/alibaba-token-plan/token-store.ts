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
  AtpImageDetail,
  AtpDeploymentId,
  AtpReasoningEffort,
} from '../../../shared/alibaba-token-plan-contracts.ts'
import {
  isAtpImageDetail,
  isAtpDeploymentId,
  isAtpReasoningEffort,
} from '../../../shared/alibaba-token-plan-contracts.ts'
import { PROVIDER_ID } from './types.ts'

export interface AtpCredentials {
  /** The deployment's own inference key. */
  apiKey: string
  /**
   * Optional Alibaba Cloud account access key, used ONLY for the deployment's quota read.
   * It is never sent to the inference endpoint; that request carries `apiKey` alone.
   */
  accessKeyId: string | null
  secretAccessKey: string | null
  authenticatedAt: number
}

export interface AtpSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: AtpReasoningEffort | null
  imageDetail: AtpImageDetail
  /**
   * Send Alibaba's explicit prefix-cache markers (`cache_control: ephemeral`).
   *
   * Off by default: the vendor documents explicit caching for the OpenAI-compatible
   * protocol, but this line calls a *plan* endpoint, and whether that endpoint accepts a
   * marker inside a content block has not been observed. Turning it on is an opt-in
   * upside, not a default claim.
   */
  explicitCache: boolean
  deployment: AtpDeploymentId
}

export interface AtpSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: AtpReasoningEffort | null
  imageDetail?: AtpImageDetail
  explicitCache?: boolean
  deployment?: AtpDeploymentId
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
const optionalText = (value: unknown): string | null => typeof value === 'string' && value.trim() !== '' ? value.trim() : null

export function parseAtpCredentials(value: unknown): AtpCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: 'Alibaba Token Plan' }))
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error(t('sc.credentialNoApiKey', { provider: 'Alibaba Token Plan' }))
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
  return path.join(dshHomeDir(), 'storages', 'alibaba-token-plan-credentials.json')
}
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'alibaba-token-plan-settings.json')
}
function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}
function createCredentialBackend(filePath: string): CredentialStore<AtpCredentials> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseAtpCredentials)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseAtpCredentials)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseAtpCredentials)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: 'Alibaba Token Plan' }))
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

export class AtpCredentialStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<AtpCredentials>
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<AtpCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ') + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }
  read(): Promise<AtpCredentials | null> {
    return serialize(this.filePath, () => this.backend.load())
  }
  write(credentials: AtpCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseAtpCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: 'Alibaba Token Plan' }))
    })
  }
  delete(): Promise<void> {
    return serialize(this.filePath, () => this.backend.clear())
  }
}

export const ATP_SELECTION_VERSION = 1
/**
 * No build has ever shipped a different default selection for this line, so there is no
 * legacy document to migrate today. The marker and this list stay anyway: the next time the
 * shipped default changes, a document still holding exactly the old default without the
 * marker must migrate to null (all models) rather than being read as a deliberate all-off.
 */
const PRE_RELEASE_DEFAULT_IDS: readonly string[] = []
const sameIds = (left: readonly string[] | null, right: readonly string[]): boolean =>
  left !== null && left.length === right.length && left.every(id => right.includes(id))

export function defaultAtpSettings(): AtpSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: ATP_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    explicitCache: false,
    deployment: 'bailian',
  }
}

export function parseAtpSettings(value: unknown): AtpSettings {
  const fallback = defaultAtpSettings()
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
  const uneditedPreRelease = PRE_RELEASE_DEFAULT_IDS.length > 0
    && value.selectionVersion !== ATP_SELECTION_VERSION
    && (value.enabledModelIds === undefined || sameIds(parsedIds, PRE_RELEASE_DEFAULT_IDS))
  return {
    enabled: value.enabled !== false,
    enabledModelIds: uneditedPreRelease ? null : parsedIds,
    selectionVersion: ATP_SELECTION_VERSION,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isAtpReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    imageDetail: isAtpImageDetail(value.imageDetail) ? value.imageDetail : 'auto',
    explicitCache: value.explicitCache === true,
    deployment: isAtpDeploymentId(value.deployment) ? value.deployment : 'bailian',
  }
}

export function mergeAtpSettings(current: AtpSettings, patch: AtpSettingsPatch): AtpSettings {
  return parseAtpSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    selectionVersion: ATP_SELECTION_VERSION,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
    explicitCache: patch.explicitCache === undefined ? current.explicitCache : patch.explicitCache,
  })
}

let writeSequence = 0
export class AtpSettingsStore {
  private readonly filePath: string
  private migration: Promise<void> | undefined
  constructor(filePath: string = modelSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<AtpSettings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      const parsed = parseAtpSettings(raw)
      if (isRecord(raw) && raw.selectionVersion !== ATP_SELECTION_VERSION) {
        // Persist the marker once; a migration write failure never discards the readable settings.
        this.migration ??= this.write(parsed).catch(() => undefined)
        await this.migration
      }
      return parsed
    } catch { return defaultAtpSettings() }
  }
  async write(settings: AtpSettings): Promise<void> {
    const normalized = parseAtpSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseAtpSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.modelSettingsWriteFailed', { provider: 'Alibaba Token Plan' }))
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  updateSettings(patch: AtpSettingsPatch): Promise<AtpSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeAtpSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}
