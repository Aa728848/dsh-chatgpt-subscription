import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import type { KimiCodeReasoningEffort, KimiCodeRegion, KimiCodeThinkingType } from '../../../shared/kimi-code-contracts.ts'
import { KIMI_CODE_REASONING_EFFORTS } from '../../../shared/kimi-code-contracts.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { hasRegister, resolveSettingsNamespace, type SettingsScope } from '../../common/settings-compat.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { WindowsDpapiCredentialStore } from '../../infra/storage/token-store-windows.ts'
import { MacKeychainCredentialStore } from '../../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore } from '../../infra/storage/credential-store-secret-service.ts'
import { dshHomeDir } from '../../common/home.ts'
import {
  DEFAULT_OAUTH_HOST,
  FALLBACK_MODELS,
  PROVIDER_ID,
  REGION_HOSTS,
  codingBaseUrl,
  oauthHost,
} from './types.ts'

export const KIMI_CODE_PREFERENCES_NAMESPACE = 'dsh-kimi-code'

export type { KimiCodeReasoningEffort }

/** Runtime membership test for one stored effort value. */
function isReasoningEffort(value: unknown): value is KimiCodeReasoningEffort {
  return typeof value === 'string' && (KIMI_CODE_REASONING_EFFORTS as readonly string[]).includes(value)
}

/**
 * One stored Kimi Code credential.
 *
 * Kimi Code is an OAuth subscription: the bearer pair rotates, so both tokens
 * are kept and the access token is refreshed shortly before it expires. The
 * remaining fields are non-secret account facts the settings card renders
 * without another round trip.
 */
export interface KimiCodeCredentials {
  /** Bearer access token for the coding API. Host-only; never sent to a browser. */
  accessToken: string
  /** Rotating refresh token. Host-only. */
  refreshToken: string
  /** Unix milliseconds the access token stops being valid. */
  expiresAt: number
  /** Lifetime the token endpoint reported, in seconds. */
  expiresIn: number
  scope?: string
  tokenType?: string
  /** Region the credential was issued in; decides which hosts are used. */
  region: KimiCodeRegion
  /** OAuth host the credential came from, so a refresh targets the same one. */
  oauthHost: string
  /** Coding API base URL the credential was issued for, without /v1. */
  baseUrl: string
  userId?: string
  nickname?: string
  email?: string
  planName?: string
  /** Unix milliseconds the credential was obtained. */
  authenticatedAt?: number
  /**
   * How this credential authenticates.
   *
   * Absent means the OAuth device-code pair this line has always stored, so
   * every credential written before API keys existed reads back unchanged.
   * `api-key` is a Kimi Code membership API key pasted from the Kimi Code
   * console: it is sent exactly where an access token would be (bearer /
   * `x-api-key`), it has no refresh token, and it does not expire on a clock —
   * only a 401 from the service says it is no longer good.
   */
  authKind?: 'api-key'
}

/** Whether a stored credential is a pasted membership API key rather than an OAuth pair. */
export function isKimiCodeApiKey(credentials: Pick<KimiCodeCredentials, 'authKind'>): boolean {
  return credentials.authKind === 'api-key'
}

export interface KimiCodeCatalogModel {
  id: string
  name?: string
  contextWindow?: number
  reasoningEfforts?: string[]
  defaultReasoningEffort?: string
  inputModalities?: Array<'text' | 'image' | 'video'>
  protocol?: 'openai' | 'anthropic'
  /** Whether the model also accepts video input (reported; DSH cannot send it). */
  supportsVideo?: boolean
  /** One-line description from the official model table. */
  description?: string
  /** Subscription tier the model needs, when not every member has it. */
  minimumPlan?: string | null
  /**
   * Whether the model supports dynamically loaded tools.
   *
   * K3 advertises this: extra tool definitions can be injected mid-conversation
   * as a system message carrying a `tools` array, keeping the top-level list
   * small and stable. DSH has no equivalent concept, so this is reported for
   * information rather than acted on.
   */
  supportsDynamicTools?: boolean
  /**
   * Server-declared toggle support for thinking.
   *
   * The three-state declaration, and the one that wins over the older
   * `supports_reasoning` boolean: `only` means the model reasons at every
   * level and cannot be turned off, `no` means it does not reason at all, and
   * `both` means it can be toggled. A model declaring `only` must not be
   * offered a `none` effort, because the service rejects one.
   *
   * Absent on older servers, where the effort list alone is the evidence.
   */
  thinkingType?: KimiCodeThinkingType
  /**
   * Largest prompt the model accepts, when it is smaller than the window.
   *
   * A model can have a 1M window and a lower input cap. The window still
   * bounds the completion budget, but prompt budgeting has to use this, or a
   * session is allowed to grow past what the endpoint will accept and the
   * request fails instead of compacting first.
   */
  maxInputTokens?: number
  /**
   * Whether the model accepts tool declarations at all.
   *
   * Absent means the server said nothing, which is not the same as a denial —
   * the parser keeps that distinction, so a silent listing does not disable
   * tools on a model that still takes them.
   */
  supportsToolUse?: boolean
}

export interface KimiCodeModelSettings {
  enabled?: boolean
  enabledModelIds: string[]
  catalogModels: KimiCodeCatalogModel[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: KimiCodeReasoningEffort | null
  /** Compact the main conversation once its delegated work has finished. Default off. */
  autoCompactAfterTasks: boolean
}

export interface KimiCodePreferenceStore {
  status(): KimiCodeModelSettings
  update(patch: {
    enabled?: boolean
    enabledModelIds?: string[]
    /** `null` deletes one override and falls back to the catalog default. */
    contextWindowOverrides?: ContextWindowOverridePatch
    defaultReasoningEffort?: KimiCodeReasoningEffort | null
    autoCompactAfterTasks?: boolean
  }): Promise<KimiCodeModelSettings>
}

const DEFAULT_ENABLED_MODEL_IDS = FALLBACK_MODELS.map((model) => model.id)

/**
 * Bind the model selection to the DSH settings document when the harness still
 * offers one, and to the JSON file beside it otherwise: a harness without the
 * register seam (0.1.7, and a headless test) reads that file back on boot.
 */
export function registerKimiCodePreferenceStore(
  settings?: unknown,
  fallbackStore = new FileModelSettingsStore(),
): KimiCodePreferenceStore {
  if (!hasRegister(settings)) {
    // With no settings namespace to persist in, the JSON file beside the
    // credentials is the store. It is read once here, so a selection saved by an
    // earlier run is still the selection on the next boot.
    let snapshot: KimiCodeModelSettings = {
      enabled: true,
      enabledModelIds: [...DEFAULT_ENABLED_MODEL_IDS],
      catalogModels: [],
      contextWindowOverrides: {},
      defaultReasoningEffort: null,
      autoCompactAfterTasks: false,
    }
    void fallbackStore.read().then((stored) => { snapshot = stored }).catch(() => undefined)
    return {
      status: () => snapshot,
      update: async (patch) => {
        snapshot = await fallbackStore.updateSettings(patch)
        return snapshot
      },
    }
  }

  const scope = settings.register(resolveSettingsNamespace(KIMI_CODE_PREFERENCES_NAMESPACE), z.object({
    enabled: z.boolean().default(true),
    enabledModelIds: z.array(z.string()).default([...DEFAULT_ENABLED_MODEL_IDS]),
    contextWindowOverrides: z.dict(z.number()).default({}),
    defaultReasoningEffort: z
      .union([
        ...KIMI_CODE_REASONING_EFFORTS.map((effort) => z.const(effort)),
        z.const(null),
      ])
      .default(null),
    autoCompactAfterTasks: z.boolean().default(false),
  })) as SettingsScope<{
    enabled: boolean
    enabledModelIds: string[]
    contextWindowOverrides: Record<string, number>
    defaultReasoningEffort: KimiCodeReasoningEffort | null
    autoCompactAfterTasks: boolean
  }>

  return {
    status: () => {
      const value = scope.get()
      return {
        enabled: value.enabled !== false,
        enabledModelIds: value.enabledModelIds,
        catalogModels: [],
        contextWindowOverrides: value.contextWindowOverrides,
        defaultReasoningEffort: value.defaultReasoningEffort,
        autoCompactAfterTasks: value.autoCompactAfterTasks === true,
      }
    },
    update: async (patch) => {
      const current = scope.get()
      const normalized = {
        enabled: patch.enabled !== undefined ? patch.enabled : (current.enabled !== false),
        enabledModelIds: patch.enabledModelIds ?? current.enabledModelIds,
        contextWindowOverrides: patch.contextWindowOverrides
          ? mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides)
          : current.contextWindowOverrides,
        defaultReasoningEffort: patch.defaultReasoningEffort !== undefined
          ? patch.defaultReasoningEffort
          : current.defaultReasoningEffort,
        autoCompactAfterTasks: patch.autoCompactAfterTasks !== undefined
          ? patch.autoCompactAfterTasks
          : current.autoCompactAfterTasks,
      }
      await scope.update(normalized)
      void fallbackStore.updateSettings(patch).catch(() => undefined)
      return { ...normalized, catalogModels: [] }
    },
  }
}

export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'kimi-code-credentials.json')
}

export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'kimi-code-models.json')
}

/** File the install channel uses to pin a region before the first login. */
export function regionMarkerPath(): string {
  return path.join(dshHomeDir(), 'kimi-code-region')
}

/**
 * Stable per-installation device id the managed service expects.
 *
 * The official client writes this once and reuses it; it is not a secret, only
 * an identity marker, so it lives beside the other plugin state.
 */
export function deviceIdPath(): string {
  return path.join(dshHomeDir(), 'storages', 'kimi-code-device-id')
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('Kimi Code credential payload is invalid')
  return value
}

function isRegion(value: unknown): value is KimiCodeRegion {
  return value === 'mainland-cn' || value === 'global'
}

export function parseKimiCodeCredentials(value: unknown): KimiCodeCredentials {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Kimi Code credential payload is invalid')
  }
  const record = value as Record<string, unknown>
  const accessToken = record.accessToken
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new Error('Kimi Code credential is missing its access token')
  }
  // An API key has no refresh token and no clock expiry; an OAuth pair must
  // carry both, exactly as before.
  const isApiKey = record.authKind === 'api-key'
  const refreshToken = record.refreshToken ?? (isApiKey ? '' : undefined)
  if (typeof refreshToken !== 'string' || (refreshToken === '' && !isApiKey)) {
    throw new Error('Kimi Code credential is missing its refresh token')
  }
  const expiresAt = record.expiresAt ?? (isApiKey ? 0 : undefined)
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new Error('Kimi Code credential expiry is invalid')
  }
  const region = isRegion(record.region) ? record.region : 'mainland-cn'
  const credentials: KimiCodeCredentials = {
    accessToken,
    refreshToken,
    expiresAt,
    expiresIn: typeof record.expiresIn === 'number' && Number.isFinite(record.expiresIn) ? record.expiresIn : 0,
    region,
    // A stored host wins only when it looks like an absolute origin, so a
    // corrupted file cannot redirect a refresh at an attacker-chosen host.
    oauthHost: safeHost(optionalString(record, 'oauthHost')) ?? oauthHost(region),
    baseUrl: safeHost(optionalString(record, 'baseUrl')) ?? codingBaseUrl(region),
  }
  if (isApiKey) credentials.authKind = 'api-key'
  for (const key of ['scope', 'tokenType', 'userId', 'nickname', 'email', 'planName'] as const) {
    const parsed = optionalString(record, key)
    if (parsed !== undefined) credentials[key] = parsed
  }
  const authenticatedAt = record.authenticatedAt
  if (authenticatedAt !== undefined) {
    if (typeof authenticatedAt !== 'number' || !Number.isFinite(authenticatedAt)) {
      throw new Error('Kimi Code credential timestamp is invalid')
    }
    credentials.authenticatedAt = authenticatedAt
  }
  return credentials
}

/** Accept a stored absolute https origin, or nothing at all. */
function safeHost(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:') return undefined
    return trimmed.replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}

function createCredentialBackend(filePath: string): CredentialStore<KimiCodeCredentials> {
  if (process.platform === 'win32') {
    return new WindowsDpapiCredentialStore(`${filePath}.dpapi`, parseKimiCodeCredentials)
  }
  if (process.platform === 'darwin') {
    return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseKimiCodeCredentials)
  }
  if (process.platform === 'linux') {
    return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseKimiCodeCredentials)
  }
  throw new Error('Kimi Code credential storage requires Windows, macOS, or Linux.')
}

// Login, quota requests, and adapter streams share migration ordering.
const credentialOperations = new Map<string, Promise<void>>()

/** Encrypted credential store; the plaintext JSON is only a migration source. */
export class FileCredentialStore {
  constructor(
    private readonly filePath = credentialPath(),
    private readonly backend: CredentialStore<KimiCodeCredentials> = createCredentialBackend(filePath),
  ) {}

  path(): string {
    if (process.platform === 'win32') return `${this.filePath}.dpapi`
    const kind = process.platform === 'darwin' ? 'Keychain' : 'Secret Service'
    return `${kind}: ${PROVIDER_ID}/${credentialAccount(this.filePath)}`
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.filePath)
    const result = (credentialOperations.get(key) || Promise.resolve()).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    credentialOperations.set(key, settled)
    void settled.then(() => {
      if (credentialOperations.get(key) === settled) credentialOperations.delete(key)
    })
    return result
  }

  private async removeLegacy(): Promise<void> {
    try {
      await fs.unlink(this.filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Kimi Code legacy credential removal failed')
      }
    }
  }

  private async saveVerified(credentials: KimiCodeCredentials): Promise<void> {
    await this.backend.save(credentials)
    const restored = await this.backend.load()
    if (!isDeepStrictEqual(restored, credentials)) {
      throw new Error('Kimi Code encrypted credential verification failed')
    }
    await this.removeLegacy()
  }

  read(): Promise<KimiCodeCredentials | null> {
    return this.serialize(async () => {
      // A damaged/locked secure store must never fall back to stale plaintext.
      const current = await this.backend.load()
      if (current !== null) {
        await this.removeLegacy()
        return current
      }
      let legacy: string
      try {
        const stats = await fs.lstat(this.filePath)
        if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('Invalid credential file')
        if (process.getuid && stats.uid !== process.getuid()) throw new Error('Invalid credential owner')
        if (process.platform !== 'win32') await fs.chmod(this.filePath, 0o600)
        legacy = await fs.readFile(this.filePath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw new Error('Kimi Code legacy credential read failed')
      }
      let credentials: KimiCodeCredentials
      try {
        credentials = parseKimiCodeCredentials(JSON.parse(legacy) as unknown)
      } catch {
        throw new Error('Kimi Code legacy credential payload is invalid')
      }
      await this.saveVerified(credentials)
      return credentials
    })
  }

  write(credentials: KimiCodeCredentials): Promise<void> {
    return this.serialize(() => this.saveVerified(parseKimiCodeCredentials(credentials)))
  }

  delete(): Promise<void> {
    return this.serialize(async () => {
      // Remove the migration source first so a failed logout cannot resurrect it.
      await this.removeLegacy()
      await this.backend.clear()
    })
  }
}

/** Plain-JSON model settings used when the settings service is unavailable. */
export class FileModelSettingsStore {
  constructor(private readonly filePath = modelSettingsPath()) {}

  path(): string {
    return this.filePath
  }

  async read(): Promise<KimiCodeModelSettings> {
    try {
      const content = await fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(content) as unknown
      if (typeof parsed === 'object' && parsed !== null) {
        const record = parsed as Record<string, unknown>
        const enabledModelIds = Array.isArray(record.enabledModelIds)
          ? record.enabledModelIds.filter((id): id is string => typeof id === 'string')
          : [...DEFAULT_ENABLED_MODEL_IDS]
        const catalogModels = Array.isArray(record.catalogModels)
          ? (record.catalogModels as KimiCodeCatalogModel[])
          : []
        const contextWindowOverrides =
          typeof record.contextWindowOverrides === 'object' && record.contextWindowOverrides !== null
            ? (record.contextWindowOverrides as Record<string, number>)
            : {}
        const defaultReasoningEffort = isReasoningEffort(record.defaultReasoningEffort)
          ? record.defaultReasoningEffort
          : null
        const enabled = record.enabled !== false
        const autoCompactAfterTasks = record.autoCompactAfterTasks === true
        return { enabled, enabledModelIds, catalogModels, contextWindowOverrides, defaultReasoningEffort, autoCompactAfterTasks }
      }
    } catch {
      // A missing or unreadable settings file falls back to the shipped defaults.
    }
    return {
      enabled: true,
      enabledModelIds: [...DEFAULT_ENABLED_MODEL_IDS],
      catalogModels: [],
      contextWindowOverrides: {},
      defaultReasoningEffort: null,
      autoCompactAfterTasks: false,
    }
  }

  async write(settings: KimiCodeModelSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp.${Date.now()}`
    await fs.writeFile(tmp, JSON.stringify(settings, null, 2), 'utf8')
    await fs.rename(tmp, this.filePath)
  }

  async updateSettings(patch: {
    enabled?: boolean
    enabledModelIds?: string[]
    /** `null` deletes one override and falls back to the catalog default. */
    contextWindowOverrides?: ContextWindowOverridePatch
    defaultReasoningEffort?: KimiCodeReasoningEffort | null
    autoCompactAfterTasks?: boolean
  }): Promise<KimiCodeModelSettings> {
    const current = await this.read()
    const next: KimiCodeModelSettings = {
      ...current,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.enabledModelIds !== undefined ? { enabledModelIds: patch.enabledModelIds } : {}),
      ...(patch.contextWindowOverrides !== undefined
        ? { contextWindowOverrides: mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides) }
        : {}),
      ...(patch.defaultReasoningEffort !== undefined
        ? { defaultReasoningEffort: patch.defaultReasoningEffort }
        : {}),
      ...(patch.autoCompactAfterTasks !== undefined
        ? { autoCompactAfterTasks: patch.autoCompactAfterTasks }
        : {}),
    }
    await this.write(next)
    return next
  }

  async setCatalogModels(
    catalogModels: KimiCodeCatalogModel[],
    options?: { enabledModelIds?: string[] },
  ): Promise<KimiCodeModelSettings> {
    const current = await this.read()
    const next: KimiCodeModelSettings = {
      ...current,
      enabledModelIds: options?.enabledModelIds ?? current.enabledModelIds,
      catalogModels,
    }
    await this.write(next)
    return next
  }
}

/**
 * Resolve the region this installation belongs to.
 *
 * Read locally, never probed: an environment pin wins, then the marker file the
 * install channel may have written, then the default. A region only selects
 * hosts, so an unknown marker is ignored rather than fatal.
 */
export async function resolveRegion(env: NodeJS.ProcessEnv = process.env): Promise<KimiCodeRegion> {
  const pinned = (env.DSH_KIMI_CODE_OAUTH_HOST || env.KIMI_CODE_OAUTH_HOST || env.KIMI_CODE_BASE_URL || '').trim()
  if (pinned !== '') {
    for (const [region, hosts] of Object.entries(REGION_HOSTS) as Array<[KimiCodeRegion, { oauth: string; coding: string }]>) {
      if (pinned.startsWith(hosts.oauth) || pinned.startsWith(hosts.coding)) return region
    }
    // An unrecognized host is still served by the mainland endpoints unless it
    // is explicitly one of the global properties.
    return pinned.includes('.ai') ? 'global' : 'mainland-cn'
  }
  try {
    const marker = (await fs.readFile(regionMarkerPath(), 'utf8')).trim()
    if (isRegion(marker)) return marker
  } catch {
    // No marker: fall through to the default.
  }
  return 'mainland-cn'
}

/** Remember a region choice so a later status call reports the same one. */
export async function persistRegion(region: KimiCodeRegion): Promise<void> {
  try {
    const file = regionMarkerPath()
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, region, 'utf8')
  } catch {
    // A marker is an optimization; failing to write it must not fail a login.
  }
}

export { DEFAULT_OAUTH_HOST }
