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
import { isOpenCodeZenReasoningEffort, type OpenCodeZenReasoningEffort } from '../../../shared/opencode-zen-contracts.ts'
import { PROVIDER_ID, type OpenCodeZenCredentials } from './types.ts'

export interface OpenCodeZenSettings {
  enabled: boolean
  /** null is unset (all models), [] is an explicit all-off; the two never collapse. */
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: OpenCodeZenReasoningEffort | null
}

export interface OpenCodeZenSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: OpenCodeZenReasoningEffort | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseOpenCodeZenCredentials(value: unknown): OpenCodeZenCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: 'OpenCode Zen' }))
  // An entry with no key is legitimate here: the free tier needs none. It is stored so
  // that a later key write reuses the same record instead of clearing the file.
  const raw = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  return {
    apiKey: raw === '' ? null : raw,
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt)
      ? value.authenticatedAt
      : Date.now(),
  }
}

export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'opencode-zen-credentials.json')
}
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'opencode-zen-settings.json')
}
function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}
function createCredentialBackend(filePath: string): CredentialStore<OpenCodeZenCredentials> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseOpenCodeZenCredentials)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseOpenCodeZenCredentials)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseOpenCodeZenCredentials)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: 'OpenCode Zen' }))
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

export class OpenCodeZenCredentialStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<OpenCodeZenCredentials>
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<OpenCodeZenCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ') + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }
  read(): Promise<OpenCodeZenCredentials | null> {
    return serialize(this.filePath, () => this.backend.load())
  }
  write(credentials: OpenCodeZenCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseOpenCodeZenCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: 'OpenCode Zen' }))
    })
  }
  delete(): Promise<void> {
    return serialize(this.filePath, () => this.backend.clear())
  }
}

/**
 * A brand-new line has no shipped default to migrate: the previous document shape never
 * existed, so the marker only has to keep a later default change detectable. Version 1
 * documents that predate the marker are read as unset (all models), never as all-off.
 */
export const OPENCODE_ZEN_SELECTION_VERSION = 1

export function defaultOpenCodeZenSettings(): OpenCodeZenSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: OPENCODE_ZEN_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
  }
}

export function parseOpenCodeZenSettings(value: unknown): OpenCodeZenSettings {
  const fallback = defaultOpenCodeZenSettings()
  if (!isRecord(value)) return fallback
  const overrides: Record<string, number> = {}
  if (isRecord(value.contextWindowOverrides)) {
    for (const [id, raw] of Object.entries(value.contextWindowOverrides)) {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) overrides[id] = raw
    }
  }
  return {
    enabled: value.enabled !== false,
    enabledModelIds: Array.isArray(value.enabledModelIds)
      ? [...new Set(value.enabledModelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
      : null,
    selectionVersion: OPENCODE_ZEN_SELECTION_VERSION,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isOpenCodeZenReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
  }
}

export function mergeOpenCodeZenSettings(current: OpenCodeZenSettings, patch: OpenCodeZenSettingsPatch): OpenCodeZenSettings {
  return parseOpenCodeZenSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
  })
}

let writeSequence = 0
export class OpenCodeZenSettingsStore {
  private readonly filePath: string
  constructor(filePath: string = modelSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<OpenCodeZenSettings> {
    try {
      return parseOpenCodeZenSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    } catch { return defaultOpenCodeZenSettings() }
  }
  async write(settings: OpenCodeZenSettings): Promise<void> {
    const normalized = parseOpenCodeZenSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseOpenCodeZenSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.modelSettingsWriteFailed', { provider: 'OpenCode Zen' }))
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  updateSettings(patch: OpenCodeZenSettingsPatch): Promise<OpenCodeZenSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeOpenCodeZenSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}
