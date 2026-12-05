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
import type { CodeartsReasoningEffort } from '../../../shared/codearts-contracts.ts'
import { isCodeartsReasoningEffort } from '../../../shared/codearts-contracts.ts'
import { parseCodeartsDpopKey, type CodeartsDpopPrivateJwk } from './dpop.ts'
import type { CodeartsOAuthToken } from './oauth.ts'
import { PROVIDER_ID } from './types.ts'

export interface CodeartsCredentials {
  userId: string
  userName: string
  domainId: string
  securityToken: string
  accessKeyId: string
  secretAccessKey: string
  expiration: string
  refreshToken: string
  clientId: string
  dpopPrivateKey: CodeartsDpopPrivateJwk
  authenticatedAt: number
}

export interface CodeartsSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: CodeartsReasoningEffort | null
}

export interface CodeartsSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[] | null
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: CodeartsReasoningEffort | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function nonEmpty(value: unknown): string { return typeof value === 'string' ? value.trim() : '' }

export function credentialsFromOAuth(token: CodeartsOAuthToken): CodeartsCredentials {
  return { ...token, authenticatedAt: Date.now() }
}

export function parseCodeartsCredentials(value: unknown): CodeartsCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: '华为云 CodeArts' }))
  const securityToken = nonEmpty(value.securityToken)
  const accessKeyId = nonEmpty(value.accessKeyId)
  const secretAccessKey = nonEmpty(value.secretAccessKey)
  const refreshToken = nonEmpty(value.refreshToken)
  if (securityToken === '' || accessKeyId === '' || secretAccessKey === '') {
    throw new Error('CodeArts credential is missing the STS security token or temporary AK/SK')
  }
  if (refreshToken === '') throw new Error('CodeArts credential is missing its refresh token')
  return {
    userId: nonEmpty(value.userId),
    userName: nonEmpty(value.userName),
    domainId: nonEmpty(value.domainId),
    securityToken, accessKeyId, secretAccessKey,
    expiration: nonEmpty(value.expiration),
    refreshToken,
    clientId: nonEmpty(value.clientId) === '' ? 'codearts-agent' : nonEmpty(value.clientId),
    dpopPrivateKey: parseCodeartsDpopKey(value.dpopPrivateKey),
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
  }
}

export function codeartsCredentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'codearts-credentials.json')
}
export function codeartsSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'codearts-settings.json')
}
function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}
function createCredentialBackend(filePath: string): CredentialStore<CodeartsCredentials> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseCodeartsCredentials)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseCodeartsCredentials)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseCodeartsCredentials)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: '华为云 CodeArts' }))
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

export class CodeartsCredentialStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<CodeartsCredentials>
  constructor(filePath: string = codeartsCredentialPath(), backend?: CredentialStore<CodeartsCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ') + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }
  read(): Promise<CodeartsCredentials | null> { return serialize(this.filePath, () => this.backend.load()) }
  write(credentials: CodeartsCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseCodeartsCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: '华为云 CodeArts' }))
    })
  }
  delete(): Promise<void> { return serialize(this.filePath, () => this.backend.clear()) }
}

export const CODEARTS_SELECTION_VERSION = 1

export function defaultCodeartsSettings(): CodeartsSettings {
  return { enabled: true, enabledModelIds: null, selectionVersion: CODEARTS_SELECTION_VERSION, contextWindowOverrides: {}, defaultReasoningEffort: null }
}

export function parseCodeartsSettings(value: unknown): CodeartsSettings {
  const fallback = defaultCodeartsSettings()
  if (!isRecord(value)) return fallback
  const overrides: Record<string, number> = {}
  if (isRecord(value.contextWindowOverrides)) {
    for (const [id, raw] of Object.entries(value.contextWindowOverrides)) {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 && raw <= 10_000_000) overrides[id] = raw
    }
  }
  const enabledModelIds = Array.isArray(value.enabledModelIds)
    ? [...new Set(value.enabledModelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
    : null
  return {
    enabled: value.enabled !== false,
    enabledModelIds,
    selectionVersion: CODEARTS_SELECTION_VERSION,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isCodeartsReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
  }
}

export function mergeCodeartsSettings(current: CodeartsSettings, patch: CodeartsSettingsPatch): CodeartsSettings {
  return parseCodeartsSettings({
    ...current, ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    selectionVersion: CODEARTS_SELECTION_VERSION,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
  })
}

let writeSequence = 0
export class CodeartsSettingsStore {
  private readonly filePath: string
  constructor(filePath: string = codeartsSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<CodeartsSettings> {
    try { return parseCodeartsSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown) }
    catch { return defaultCodeartsSettings() }
  }
  async write(settings: CodeartsSettings): Promise<void> {
    const normalized = parseCodeartsSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseCodeartsSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.modelSettingsWriteFailed', { provider: '华为云 CodeArts' }))
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  updateSettings(patch: CodeartsSettingsPatch): Promise<CodeartsSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeCodeartsSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}

