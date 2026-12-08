import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  EncryptedFileCredentialStore,
  JsonModelSettingsStore,
  createPlatformCredentialBackend,
  optionalCredentialString,
  parseBaseModelSettings,
  parseKeyOrOAuthCredentials,
  positiveInteger,
  readCatalogModels,
  sha256Hex,
  storageFilePath,
  type BaseCatalogModel,
  type BaseModelSettings,
  type KeyCredentialBase,
  type PreferenceStore,
  type StaticApiKeyCredentials,
} from '../_shared/key-token-store.ts'
import {
  DEFAULT_BASE_URL,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  PROVIDER_ID,
} from './types.ts'

const LABEL = 'Cline Pass'

const SETTINGS_DEFAULTS = {
  baseURL: DEFAULT_BASE_URL,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxTokens: DEFAULT_MAX_TOKENS,
  maxConcurrentRequests: DEFAULT_MAX_CONCURRENT_REQUESTS,
  streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
}

/** Static host-only API key fallback; has no refresh lifecycle. */
export interface ClinePassApiKeyCredentials extends StaticApiKeyCredentials {}

/**
 * Cline account signed in through WorkOS device authorization. `access` is the raw token
 * (wire bearer adds `workos:`); `refresh` rotates on every refresh and must be persisted
 * before the new access token is used.
 */
export interface ClinePassOAuthCredentials extends KeyCredentialBase {
  kind: 'oauth'
  access: string
  refresh: string
  /** Unix milliseconds the access token expires. */
  expires: number
  /** Cline's stable user id, when the token registration returned one. */
  accountId?: string
  email?: string
  name?: string
  metadata?: Record<string, unknown>
}

export type ClinePassCredentials = ClinePassOAuthCredentials | ClinePassApiKeyCredentials

/** Cline's own clients send OAuth access tokens with this prefix. */
export const CLINE_WORKOS_TOKEN_PREFIX = 'workos:'

/** Whether one credential is an OAuth session rather than a static key. */
export function isOAuthCredentials(credentials: ClinePassCredentials): credentials is ClinePassOAuthCredentials {
  return credentials.kind === 'oauth' || 'access' in credentials
}

/** The `Authorization: Bearer` value for one credential. */
export function bearerFor(credentials: ClinePassCredentials): string {
  if (!isOAuthCredentials(credentials)) return credentials.apiKey
  // External tools may already persist the prefix; doubling it triggers an opaque 401.
  return credentials.access.toLowerCase().startsWith(CLINE_WORKOS_TOKEN_PREFIX)
    ? credentials.access
    : `${CLINE_WORKOS_TOKEN_PREFIX}${credentials.access}`
}

/** Stable identity two credentials share when they are the same Cline account. */
export function credentialsIdentity(credentials: ClinePassCredentials): string {
  if (isOAuthCredentials(credentials)) {
    if (credentials.accountId !== undefined && credentials.accountId !== '') return `oauth:${credentials.accountId}`
    if (credentials.email !== undefined && credentials.email !== '') return `email:${credentials.email.toLowerCase()}`
    return `refresh:${sha256Hex(credentials.refresh)}`
  }
  return `key:${sha256Hex(credentials.apiKey)}`
}

/** Unix milliseconds the credential expires, when it has an expiry. */
export function credentialsExpiresAt(credentials: ClinePassCredentials): number | undefined {
  return isOAuthCredentials(credentials) && credentials.expires > 0 ? credentials.expires : undefined
}

/** The user-facing label for one credential, when it states one. */
export function credentialsLabel(credentials: ClinePassCredentials): string | undefined {
  if (isOAuthCredentials(credentials)) {
    return credentials.name?.trim() || credentials.email?.trim() || undefined
  }
  return credentials.alias?.trim() || undefined
}

/** Decode a JWT's `exp` claim, without trusting anything else in it. */
export function jwtExpiryMs(token: string): number | undefined {
  const payload = token.split('.')[1]
  if (payload === undefined) return undefined
  try {
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/')
    const parsed: unknown = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const exp = (parsed as { exp?: unknown }).exp
    return typeof exp === 'number' && exp > 0 ? exp * 1000 : undefined
  } catch {
    return undefined
  }
}

/** One catalog entry, as the last successful scan published it. */
export interface ClinePassCatalogModel extends BaseCatalogModel {
  /** Missing means a legacy row: `cline-pass/*` counts as official, anything else as gateway-only. */
  origin?: 'official' | 'custom' | 'gateway'
}

/** Whether a catalog row belongs in the compact, built-in + official + added list. */
export function isListedClinePassCatalogModel(model: ClinePassCatalogModel): boolean {
  if (model.origin === 'official' || model.origin === 'custom') return true
  if (model.origin === 'gateway') return false
  return model.id.startsWith('cline-pass/')
}

/** The catalog rows to display/advertise, never the whole gateway search index. */
export function listedClinePassCatalogModels(settings: { catalogModels: ClinePassCatalogModel[] }): ClinePassCatalogModel[] {
  return settings.catalogModels.filter(isListedClinePassCatalogModel)
}

export interface ClinePassModelSettings extends BaseModelSettings<ClinePassCatalogModel> {
  historyLimit: number
  exposeCatalog: boolean
  exposeTools: boolean
}

export interface ClinePassPreferenceStore extends PreferenceStore<ClinePassModelSettings> {}

export function credentialPath(): string {
  return storageFilePath('cline-pass-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('cline-pass-models.json')
}

/** Validate one stored credential: an OAuth session or a static API key. */
export function parseClinePassCredentials(value: unknown): ClinePassCredentials {
  return parseKeyOrOAuthCredentials<ClinePassOAuthCredentials, ClinePassApiKeyCredentials>(
    value,
    LABEL,
    (record, common) => {
      const access = record.access
      const refresh = record.refresh
      if (typeof access !== 'string' || access.trim() === '' || typeof refresh !== 'string' || refresh.trim() === '') {
        return null
      }
      const rawExpires = record.expires
      const parsedExpires = typeof rawExpires === 'number' && Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 0
      const credentials: ClinePassOAuthCredentials = {
        kind: 'oauth',
        access: access.trim(),
        refresh: refresh.trim(),
        expires: parsedExpires > 0 ? parsedExpires : (jwtExpiryMs(access.trim()) ?? 0),
        ...common,
      }
      const accountId = optionalCredentialString(record, 'accountId', LABEL)
      if (accountId !== undefined) credentials.accountId = accountId
      const email = optionalCredentialString(record, 'email', LABEL)
      if (email !== undefined) credentials.email = email
      const name = optionalCredentialString(record, 'name', LABEL)
      if (name !== undefined) credentials.name = name
      if (isRecord(record.metadata)) credentials.metadata = record.metadata
      return credentials
    },
  )
}

/** Encrypted credential store for the single-key (pre-pool) configuration. */
export class FileCredentialStore extends EncryptedFileCredentialStore<ClinePassCredentials> {
  constructor(
    filePath = credentialPath(),
    backend: CredentialStore<ClinePassCredentials> = createPlatformCredentialBackend(
      filePath,
      PROVIDER_ID,
      LABEL,
      parseClinePassCredentials,
    ),
  ) {
    super(filePath, backend)
  }
}

/**
 * Promote unmarked legacy gateway rows that the user is already using (enabled, pinned,
 * or given a context override) to `custom` so upgrading does not drop working models from
 * the picker. `enabledModelIds === null` means every catalogued model was enabled.
 */
function promoteInUseCatalogRows(
  models: ClinePassCatalogModel[],
  enabledModelIds: string[] | null,
  pins: Record<string, unknown>,
  contextWindowOverrides: Record<string, number>,
): ClinePassCatalogModel[] {
  const inUse = new Set<string>([
    ...(enabledModelIds === null ? models.map((model) => model.id) : enabledModelIds),
    ...Object.keys(pins),
    ...Object.keys(contextWindowOverrides),
  ])
  if (inUse.size === 0) return models
  return models.map((model) => model.origin !== undefined || model.id.startsWith('cline-pass/') || !inUse.has(model.id)
    ? model
    : { ...model, origin: 'custom' as const })
}

/** Parse one whole settings document. */
export function parseClinePassModelSettings(value: unknown): ClinePassModelSettings {
  const record = isRecord(value) ? value : {}
  const parsedModels = readCatalogModels<ClinePassCatalogModel>(record.catalogModels, {
    extend(entry, base) {
      const model: ClinePassCatalogModel = { ...base }
      if (entry.origin === 'official' || entry.origin === 'custom' || entry.origin === 'gateway') {
        model.origin = entry.origin
      }
      return model
    },
  })
  const base = parseBaseModelSettings(record, SETTINGS_DEFAULTS, parsedModels)
  // Legacy pin keys still prove a gateway-only row was in use without applying pin values.
  const legacyPins = isRecord(record.pins) ? record.pins : {}
  return {
    ...base,
    catalogModels: promoteInUseCatalogRows(base.catalogModels, base.enabledModelIds, legacyPins, base.contextWindowOverrides),
    historyLimit: positiveInteger(record.historyLimit, DEFAULT_HISTORY_LIMIT),
    exposeCatalog: record.exposeCatalog === true,
    exposeTools: record.exposeTools === true,
  }
}

export function defaultClinePassModelSettings(): ClinePassModelSettings {
  return parseClinePassModelSettings({})
}

/** Model and routing settings stored atomically beside the encrypted credential store. */
export class ClinePassModelSettingsStore
  extends JsonModelSettingsStore<ClinePassModelSettings>
  implements ClinePassPreferenceStore {
  constructor(filePath = modelSettingsPath()) {
    super(filePath, {
      version: 2,
      parse: parseClinePassModelSettings,
      defaults: defaultClinePassModelSettings,
    })
  }

  /** Record a catalog sync without touching the user's selection. */
  async storeCatalog(models: ClinePassCatalogModel[]): Promise<ClinePassModelSettings> {
    return await this.mutate((current) => ({ ...current, catalogModels: models }))
  }
}
