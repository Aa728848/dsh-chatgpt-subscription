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
import type { TokenHubDeployment, TokenHubImageDetail, TokenHubReasoningEffort } from '../../../shared/tencent-tokenhub-contracts.ts'
import { isTokenHubDeployment, isTokenHubImageDetail, isTokenHubReasoningEffort } from '../../../shared/tencent-tokenhub-contracts.ts'
import { PROVIDER_ID } from './types.ts'
import { defaultVisibleModelIds } from './model-catalog.ts'

export interface TokenHubCredentials {
  /** 套餐自己的推理 Key（`sk-tp-` 形态）。 */
  apiKey: string
  /**
   * 可选的腾讯云账号密钥对，**只**用于读套餐额度。它永远不会发到推理端点：
   * 那条请求只带 apiKey。
   */
  secretId: string | null
  secretKey: string | null
  authenticatedAt: number
}

export interface TokenHubSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: TokenHubReasoningEffort | null
  imageDetail: TokenHubImageDetail
  deployment: TokenHubDeployment
}

export interface TokenHubSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: TokenHubReasoningEffort | null
  imageDetail?: TokenHubImageDetail
  deployment?: TokenHubDeployment
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
const optionalText = (value: unknown): string | null => typeof value === 'string' && value.trim() !== '' ? value.trim() : null

export function parseTokenHubCredentials(value: unknown): TokenHubCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: '腾讯 TokenHub' }))
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error(t('sc.credentialNoApiKey', { provider: '腾讯 TokenHub' }))
  const authenticatedAt = typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt)
    ? value.authenticatedAt
    : Date.now()
  return {
    apiKey,
    secretId: optionalText(value.secretId),
    secretKey: optionalText(value.secretKey),
    authenticatedAt,
  }
}

export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'tencent-tokenhub-credentials.json')
}
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'tencent-tokenhub-settings.json')
}
function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}
function createCredentialBackend(filePath: string): CredentialStore<TokenHubCredentials> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseTokenHubCredentials)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseTokenHubCredentials)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseTokenHubCredentials)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: '腾讯 TokenHub' }))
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

export class TokenHubCredentialStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<TokenHubCredentials>
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<TokenHubCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ') + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }
  read(): Promise<TokenHubCredentials | null> {
    return serialize(this.filePath, () => this.backend.load())
  }
  write(credentials: TokenHubCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseTokenHubCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: '腾讯 TokenHub' }))
    })
  }
  delete(): Promise<void> {
    return serialize(this.filePath, () => this.backend.clear())
  }
}

export const TOKENHUB_SELECTION_VERSION = 1

export function defaultTokenHubSettings(): TokenHubSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: TOKENHUB_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    deployment: 'cn',
  }
}

export function parseTokenHubSettings(value: unknown): TokenHubSettings {
  const fallback = defaultTokenHubSettings()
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
  return {
    enabled: value.enabled !== false,
    // 三态：null = 未设置（跟随所选部署的全部模型），[] = 显式全部关闭。
    enabledModelIds: parsedIds,
    selectionVersion: TOKENHUB_SELECTION_VERSION,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isTokenHubReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    imageDetail: isTokenHubImageDetail(value.imageDetail) ? value.imageDetail : 'auto',
    deployment: isTokenHubDeployment(value.deployment) ? value.deployment : 'cn',
  }
}

export function mergeTokenHubSettings(current: TokenHubSettings, patch: TokenHubSettingsPatch): TokenHubSettings {
  return parseTokenHubSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    selectionVersion: TOKENHUB_SELECTION_VERSION,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
  })
}

let writeSequence = 0
export class TokenHubSettingsStore {
  private readonly filePath: string
  constructor(filePath: string = modelSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<TokenHubSettings> {
    try {
      return parseTokenHubSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    } catch { return defaultTokenHubSettings() }
  }
  async write(settings: TokenHubSettings): Promise<void> {
    const normalized = parseTokenHubSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseTokenHubSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.modelSettingsWriteFailed', { provider: '腾讯 TokenHub' }))
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  updateSettings(patch: TokenHubSettingsPatch): Promise<TokenHubSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeTokenHubSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}

/** 一个部署上「全部模型」的首发选择；设置页的「全选」也用它。 */
export function allModelIds(deployment: TokenHubDeployment): string[] {
  return defaultVisibleModelIds(deployment)
}