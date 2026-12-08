import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  EncryptedFileCredentialStore,
  JsonModelSettingsStore,
  createPlatformCredentialBackend,
  parseBaseModelSettings,
  parseKeyOrOAuthCredentials,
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
  DEFAULT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  PROVIDER_ID,
} from './types.ts'

const LABEL = 'OpenDesign'

const SETTINGS_DEFAULTS = {
  baseURL: DEFAULT_BASE_URL,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxTokens: DEFAULT_MAX_TOKENS,
  maxConcurrentRequests: DEFAULT_MAX_CONCURRENT_REQUESTS,
  streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
}

/** Static host-only API key created in the OpenDesign Cloud console; has no expiry. */
export interface OpenDesignApiKeyCredentials extends StaticApiKeyCredentials {}

/**
 * Account signed in through browser device authorization. Approval issues both a
 * `vela_ctrl_…` control key (wallet/billing reads) and an `sk-amr-…` runtime key
 * (chat and live catalog). Neither expires on a schedule.
 */
export interface OpenDesignOAuthCredentials extends KeyCredentialBase {
  kind: 'oauth'
  /** Control-plane bearer (`vela_ctrl_…`): wallet reads, never chat. */
  controlKey: string
  /** Link-gateway bearer (`sk-amr-…`): chat and the live catalog. */
  runtimeKey: string
  /** The account's identity as the approval returned it. */
  user?: { id?: string; email?: string; name?: string; plan?: string }
}

export type OpenDesignCredentials = OpenDesignApiKeyCredentials | OpenDesignOAuthCredentials

export function isOpenDesignOAuthCredentials(credentials: OpenDesignCredentials): credentials is OpenDesignOAuthCredentials {
  return credentials.kind === 'oauth'
}

/** The chat bearer (`Authorization` value) for one credential. */
export function bearerFor(credentials: OpenDesignCredentials): string {
  return isOpenDesignOAuthCredentials(credentials) ? credentials.runtimeKey : credentials.apiKey
}

/** The control-plane bearer for one credential, when it has one. */
export function controlKeyFor(credentials: OpenDesignCredentials): string | undefined {
  return isOpenDesignOAuthCredentials(credentials) ? credentials.controlKey : undefined
}

/** Stable non-secret digest identifying an account inside the pool without exposing keys. */
export function credentialsIdentity(credentials: OpenDesignCredentials): string {
  if (isOpenDesignOAuthCredentials(credentials)) {
    if (credentials.user?.id !== undefined && credentials.user.id !== '') return `amr-user:${credentials.user.id}`
    if (credentials.user?.email !== undefined && credentials.user.email !== '') return `amr-email:${credentials.user.email.toLowerCase()}`
    return `ctrl:${sha256Hex(credentials.controlKey)}`
  }
  return `key:${sha256Hex(credentials.apiKey)}`
}

/** The user-facing label for one credential, when it states one. */
export function credentialsLabel(credentials: OpenDesignCredentials): string | undefined {
  if (isOpenDesignOAuthCredentials(credentials)) {
    return credentials.user?.name?.trim() || credentials.user?.email?.trim() || undefined
  }
  return credentials.alias?.trim() || undefined
}

/** One catalog entry, as the last successful gateway listing published it. */
export interface OpenDesignCatalogModel extends BaseCatalogModel {}

export interface OpenDesignModelSettings extends BaseModelSettings<OpenDesignCatalogModel> {
  /** Model ids returned by the last successful scan; `null` means no scan has succeeded yet
   * (kept distinct from `[]` so an unmeasured state never hides models). */
  servedModelIds: string[] | null
  /** Ids the user force-shows even though the plan's last scan did not list them. */
  forceVisibleModels: string[]
}

export interface OpenDesignPreferenceStore extends PreferenceStore<OpenDesignModelSettings> {}

export function credentialPath(): string {
  return storageFilePath('opendesign-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('opendesign-models.json')
}

export function parseOpenDesignCredentials(value: unknown): OpenDesignCredentials {
  return parseKeyOrOAuthCredentials<OpenDesignOAuthCredentials, OpenDesignApiKeyCredentials>(
    value,
    LABEL,
    (record, common) => {
      const controlKey = record.controlKey
      const runtimeKey = record.runtimeKey
      // Both halves of the key pair must be present for a usable OAuth session.
      if (typeof controlKey !== 'string' || controlKey.trim() === ''
        || typeof runtimeKey !== 'string' || runtimeKey.trim() === '') {
        return null
      }
      const credentials: OpenDesignOAuthCredentials = {
        kind: 'oauth',
        controlKey: controlKey.trim(),
        runtimeKey: runtimeKey.trim(),
        ...common,
      }
      if (isRecord(record.user)) {
        const user = record.user
        credentials.user = {
          ...(typeof user.id === 'string' && user.id !== '' ? { id: user.id } : {}),
          ...(typeof user.email === 'string' && user.email !== '' ? { email: user.email } : {}),
          ...(typeof user.name === 'string' && user.name !== '' ? { name: user.name } : {}),
          ...(typeof user.plan === 'string' && user.plan !== '' ? { plan: user.plan } : {}),
        }
      }
      return credentials
    },
  )
}

/** Encrypted credential store for the single-key (pre-pool) configuration. */
export class FileCredentialStore extends EncryptedFileCredentialStore<OpenDesignCredentials> {
  constructor(
    filePath = credentialPath(),
    backend: CredentialStore<OpenDesignCredentials> = createPlatformCredentialBackend(
      filePath,
      PROVIDER_ID,
      LABEL,
      parseOpenDesignCredentials,
    ),
  ) {
    super(filePath, backend)
  }
}

/** Normalize a stored id list while keeping `null` (never measured) distinct from `[]` (empty). */
function readIdList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (id === '' || ids.includes(id)) continue
    ids.push(id)
  }
  return ids
}

/** Parse one whole settings document. */
export function parseOpenDesignModelSettings(value: unknown): OpenDesignModelSettings {
  const record = isRecord(value) ? value : {}
  const catalogModels = readCatalogModels<OpenDesignCatalogModel>(record.catalogModels, { dropEmptyEfforts: true })
  return {
    ...parseBaseModelSettings(record, SETTINGS_DEFAULTS, catalogModels),
    // Documents predating plan tracking stay "never synced" (null) with nothing forced ([]).
    servedModelIds: readIdList(record.servedModelIds),
    forceVisibleModels: readIdList(record.forceVisibleModels) ?? [],
  }
}

export function defaultOpenDesignModelSettings(): OpenDesignModelSettings {
  return parseOpenDesignModelSettings({})
}

/** Model and connection settings stored atomically with serialized read-modify-write mutations. */
export class OpenDesignModelSettingsStore
  extends JsonModelSettingsStore<OpenDesignModelSettings>
  implements OpenDesignPreferenceStore {
  constructor(filePath = modelSettingsPath()) {
    super(filePath, {
      version: 1,
      parse: parseOpenDesignModelSettings,
      defaults: defaultOpenDesignModelSettings,
    })
  }

  /**
   * Record a catalog sync without touching the user's selection. Omit `servedModelIds`
   * when every scan failed so the prior measurement stays intact; pass `[]` to replace it.
   */
  async storeCatalog(models: OpenDesignCatalogModel[], servedModelIds?: string[] | null): Promise<OpenDesignModelSettings> {
    return await this.mutate((current) => (servedModelIds === undefined
      ? { ...current, catalogModels: models }
      : { ...current, catalogModels: models, servedModelIds }))
  }

  /**
   * Replace the model selection, dropping forced reveals excluded by an explicit whitelist
   * because un-ticking in the UI posts a selection patch rather than `{ visible: false }`.
   */
  async selectModels(ids: string[] | null): Promise<OpenDesignModelSettings> {
    return await this.mutate((current) => (ids === null
      ? { ...current, enabledModelIds: null }
      : { ...current, enabledModelIds: ids, forceVisibleModels: current.forceVisibleModels.filter((id) => ids.includes(id)) }))
  }
}
