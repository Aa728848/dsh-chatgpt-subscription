import fs from 'node:fs/promises'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { KimiCodeReasoningEffort, KimiCodeRegion, KimiCodeThinkingType } from '../../../shared/kimi-code-contracts.ts'
import { KIMI_CODE_REASONING_EFFORTS } from '../../../shared/kimi-code-contracts.ts'
import { dshHomeDir } from '../../common/home.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  BaseFileModelSettingsStore,
  EncryptedFileCredentialStore,
  assignOptionalCredentialStrings,
  optionalCredentialString,
  optionalCredentialTimestamp,
  registerCliPreferenceStore,
  storageFilePath,
  type CliModelSettingsBase,
  type CliModelSettingsPatchBase,
  type CliSettingsSpec,
} from '../_shared/cli-token-store.ts'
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

const CREDENTIAL_LABEL = 'Kimi Code'

/** Rotating OAuth subscription pair or pasted membership API key (`authKind: 'api-key'`). */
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
  /** Present when pasted from the Kimi Code console instead of obtained via OAuth. */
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
  description?: string
  minimumPlan?: string | null
  /** Reported for information only; DSH does not inject mid-conversation tool arrays. */
  supportsDynamicTools?: boolean
  /** Three-state thinking toggle (`only` rejects `none`; wins over `supports_reasoning`). */
  thinkingType?: KimiCodeThinkingType
  /** Largest accepted prompt when smaller than `contextWindow` so budgeting compacts before failing. */
  maxInputTokens?: number
  /** Absent means the server stayed silent, which is distinct from denying tool declarations. */
  supportsToolUse?: boolean
}

export interface KimiCodeModelSettings extends CliModelSettingsBase<KimiCodeCatalogModel, KimiCodeReasoningEffort> {
  /** Compact the main conversation once its delegated work has finished. Default off. */
  autoCompactAfterTasks: boolean
}

export interface KimiCodePreferenceStore {
  /** Resolve after the fallback document loads; register-backed stores resolve immediately. */
  ready(): Promise<void>
  status(): KimiCodeModelSettings
  update(patch: CliModelSettingsPatchBase<KimiCodeReasoningEffort> & { autoCompactAfterTasks?: boolean }): Promise<KimiCodeModelSettings>
}

const SETTINGS_SPEC: CliSettingsSpec<
  KimiCodeCatalogModel,
  KimiCodeReasoningEffort,
  KimiCodeModelSettings,
  CliModelSettingsPatchBase<KimiCodeReasoningEffort> & { autoCompactAfterTasks?: boolean }
> = {
  defaultEnabledModelIds: FALLBACK_MODELS.map((model) => model.id),
  reasoningEfforts: KIMI_CODE_REASONING_EFFORTS,
  extraSchema: { autoCompactAfterTasks: z.boolean().default(false) },
  defaultExtra: () => ({ autoCompactAfterTasks: false }),
  readExtra: (record) => ({ autoCompactAfterTasks: record.autoCompactAfterTasks === true }),
  mergeExtra: (current, patch) => ({
    autoCompactAfterTasks: patch.autoCompactAfterTasks !== undefined
      ? patch.autoCompactAfterTasks
      : current.autoCompactAfterTasks,
  }),
}

/** Bind model selection to the DSH settings document when available, else to the sibling JSON file. */
export function registerKimiCodePreferenceStore(
  settings?: unknown,
  fallbackStore = new FileModelSettingsStore(),
): KimiCodePreferenceStore {
  return registerCliPreferenceStore(settings, KIMI_CODE_PREFERENCES_NAMESPACE, fallbackStore, SETTINGS_SPEC)
}

export function credentialPath(): string {
  return storageFilePath('kimi-code-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('kimi-code-models.json')
}

/** File the install channel uses to pin a region before the first login. */
export function regionMarkerPath(): string {
  return path.join(dshHomeDir(), 'kimi-code-region')
}

/** Non-secret per-installation device id persisted beside plugin state. */
export function deviceIdPath(): string {
  return storageFilePath('kimi-code-device-id')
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
  // An API key has no refresh token or clock expiry; an OAuth pair requires both.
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
    // Accept only absolute https origins so a corrupted file cannot redirect token refresh.
    oauthHost: safeHost(optionalCredentialString(record, 'oauthHost', CREDENTIAL_LABEL)) ?? oauthHost(region),
    baseUrl: safeHost(optionalCredentialString(record, 'baseUrl', CREDENTIAL_LABEL)) ?? codingBaseUrl(region),
  }
  if (isApiKey) credentials.authKind = 'api-key'
  assignOptionalCredentialStrings(
    credentials,
    record,
    ['scope', 'tokenType', 'userId', 'nickname', 'email', 'planName'] as const,
    CREDENTIAL_LABEL,
  )
  const authenticatedAt = optionalCredentialTimestamp(record, 'authenticatedAt', CREDENTIAL_LABEL)
  if (authenticatedAt !== undefined) credentials.authenticatedAt = authenticatedAt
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

/** Encrypted credential store; the plaintext JSON is only a migration source. */
export class FileCredentialStore extends EncryptedFileCredentialStore<KimiCodeCredentials> {
  constructor(
    filePath = credentialPath(),
    backend?: CredentialStore<KimiCodeCredentials>,
  ) {
    super({
      filePath,
      service: PROVIDER_ID,
      label: CREDENTIAL_LABEL,
      parse: parseKimiCodeCredentials,
      backend,
    })
  }
}

/** Plain-JSON model settings used when the settings service is unavailable. */
export class FileModelSettingsStore extends BaseFileModelSettingsStore<
  KimiCodeCatalogModel,
  KimiCodeReasoningEffort,
  KimiCodeModelSettings,
  CliModelSettingsPatchBase<KimiCodeReasoningEffort> & { autoCompactAfterTasks?: boolean }
> {
  constructor(filePath = modelSettingsPath()) {
    super(filePath, SETTINGS_SPEC)
  }
}

/** Resolve installation region locally: env pin > marker file > `mainland-cn`. */
export async function resolveRegion(env: NodeJS.ProcessEnv = process.env): Promise<KimiCodeRegion> {
  const pinned = (env.DSH_KIMI_CODE_OAUTH_HOST || env.KIMI_CODE_OAUTH_HOST || env.KIMI_CODE_BASE_URL || '').trim()
  if (pinned !== '') {
    for (const [region, hosts] of Object.entries(REGION_HOSTS) as Array<[KimiCodeRegion, { oauth: string; coding: string }]>) {
      if (pinned.startsWith(hosts.oauth) || pinned.startsWith(hosts.coding)) return region
    }
    return pinned.includes('.ai') ? 'global' : 'mainland-cn'
  }
  try {
    const marker = (await fs.readFile(regionMarkerPath(), 'utf8')).trim()
    if (isRegion(marker)) return marker
  } catch {
  }
  return 'mainland-cn'
}

/** Remember a region choice; failures are ignored so they never block login. */
export async function persistRegion(region: KimiCodeRegion): Promise<void> {
  try {
    const file = regionMarkerPath()
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, region, 'utf8')
  } catch {
  }
}

export { DEFAULT_OAUTH_HOST }
