import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { WindowsDpapiCredentialStore } from '../../infra/storage/token-store-windows.ts'
import { MacKeychainCredentialStore } from '../../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore } from '../../infra/storage/credential-store-secret-service.ts'
import { dshHomeDir } from '../../common/home.ts'
import { t } from '../../common/i18n/index.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { isGrokReasoningEffort, type GrokAuthMode, type GrokReasoningEffort } from '../../../shared/grok-contracts.ts'
import { GROK_OAUTH_CLIENT_ID, GROK_OAUTH_ISSUER, PROVIDER_ID } from './types.ts'

export interface GrokCredentials {
  mode: GrokAuthMode
  /** Subscription bearer; never exposed to the client. */
  accessToken: string | null
  refreshToken: string | null
  expiresAt: number | null
  issuer: string | null
  clientId: string | null
  /** Public xAI API key; never exposed to the client. */
  apiKey: string | null
  accountLabel: string | null
  principalType: string | null
  teamName: string | null
  teamId: string | null
  /** Browser Cookie header for grok.com, used only for best-effort billing. */
  webCookie: string | null
  authenticatedAt: number
}

export interface GrokSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: GrokReasoningEffort | null
}

export interface GrokSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: GrokReasoningEffort | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() !== '' ? value.trim() : null

export function parseGrokCredentials(value: unknown): GrokCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: 'Grok' }))
  const mode: GrokAuthMode = value.mode === 'api-key' ? 'api-key' : 'subscription'
  const accessToken = text(value.accessToken)
  const apiKey = text(value.apiKey)
  if (mode === 'subscription' && accessToken === null) throw new Error(t('sc.credentialNoToken', { provider: 'Grok' }))
  if (mode === 'api-key' && apiKey === null) throw new Error(t('sc.credentialNoApiKey', { provider: 'Grok' }))
  return {
    mode,
    accessToken: mode === 'subscription' ? accessToken : null,
    refreshToken: text(value.refreshToken),
    expiresAt: typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) ? value.expiresAt : null,
    issuer: text(value.issuer),
    clientId: text(value.clientId),
    apiKey: mode === 'api-key' ? apiKey : null,
    accountLabel: text(value.accountLabel),
    principalType: text(value.principalType),
    teamName: text(value.teamName),
    teamId: text(value.teamId),
    webCookie: text(value.webCookie),
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
  }
}

export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'grok-credentials.json')
}
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'grok-settings.json')
}
/** Official Grok Build credential file. Read only; this plugin never writes or deletes it. */
export function grokBuildAuthPath(): string {
  const override = process.env.GROK_AUTH_PATH?.trim()
  return override !== undefined && override !== '' ? override : path.join(os.homedir(), '.grok', 'auth.json')
}
function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}
function createCredentialBackend(filePath: string): CredentialStore<GrokCredentials> {
  if (process.platform === 'win32') return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseGrokCredentials)
  if (process.platform === 'darwin') return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseGrokCredentials)
  if (process.platform === 'linux') return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseGrokCredentials)
  throw new Error(t('sc.storeUnsupportedPlatform', { label: 'Grok' }))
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

export class GrokCredentialStore {
  private readonly filePath: string
  private readonly backend: CredentialStore<GrokCredentials>
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<GrokCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }
  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    return (process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: ') + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }
  read(): Promise<GrokCredentials | null> {
    return serialize(this.filePath, () => this.backend.load())
  }
  write(credentials: GrokCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseGrokCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.encryptedWriteVerifyFailed', { provider: 'Grok' }))
    })
  }
  delete(): Promise<void> {
    return serialize(this.filePath, () => this.backend.clear())
  }
}

/**
 * Reads the official Grok Build auth.json without modifying it. The file is a map whose
 * value carries `key`, `refresh_token`, `oidc_issuer` and `oidc_client_id`; older files
 * may be flat, so both shapes are accepted.
 */
export function parseGrokBuildAuthFile(value: unknown): GrokCredentials {
  const root = isRecord(value) ? value : undefined
  if (root === undefined) throw new Error('Grok Build auth.json is not a JSON object.')
  const candidates: Record<string, unknown>[] = []
  if (typeof root.key === 'string') candidates.push(root)
  for (const entry of Object.values(root)) if (isRecord(entry) && typeof entry.key === 'string') candidates.push(entry)
  const chosen = candidates.find(entry => entry.auth_mode !== 'api_key' && typeof entry.key === 'string')
  if (chosen === undefined) throw new Error('Grok Build auth.json holds no subscription session; run `grok login` first.')
  const expiresRaw = chosen.expires_at
  const expiresAt = typeof expiresRaw === 'string' ? Date.parse(expiresRaw) : typeof expiresRaw === 'number' ? expiresRaw : null
  const user = text(chosen.email) ?? text(chosen.user_id)
  return parseGrokCredentials({
    mode: 'subscription',
    accessToken: chosen.key,
    refreshToken: chosen.refresh_token,
    expiresAt: expiresAt !== null && Number.isFinite(expiresAt) ? expiresAt : null,
    issuer: text(chosen.oidc_issuer) ?? GROK_OAUTH_ISSUER,
    clientId: text(chosen.oidc_client_id) ?? GROK_OAUTH_CLIENT_ID,
    accountLabel: user,
    principalType: text(chosen.principal_type),
    teamName: text(chosen.team_name),
    teamId: text(chosen.team_id),
    webCookie: null,
    authenticatedAt: Date.now(),
  })
}

export async function readGrokBuildCredentials(filePath: string = grokBuildAuthPath()): Promise<GrokCredentials> {
  const raw = JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown
  return parseGrokBuildAuthFile(raw)
}

export function defaultGrokSettings(): GrokSettings {
  return { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null }
}

export function parseGrokSettings(value: unknown): GrokSettings {
  const fallback = defaultGrokSettings()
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
    enabledModelIds: parsedIds,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isGrokReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
  }
}

export function mergeGrokSettings(current: GrokSettings, patch: GrokSettingsPatch): GrokSettings {
  return parseGrokSettings({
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
export class GrokSettingsStore {
  private readonly filePath: string
  constructor(filePath: string = modelSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<GrokSettings> {
    try { return parseGrokSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown) }
    catch { return defaultGrokSettings() }
  }
  async write(settings: GrokSettings): Promise<void> {
    const normalized = parseGrokSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseGrokSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(t('sc.modelSettingsWriteFailed', { provider: 'Grok' }))
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  updateSettings(patch: GrokSettingsPatch): Promise<GrokSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeGrokSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}
