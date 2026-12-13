import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isRecord } from '../../common/json-utils.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  VerifiedCredentialStore,
  VerifiedJsonSettingsStore,
  parseNullableModelIdList,
  parsePositiveContextOverrides,
} from '../../infra/storage/platform-token-store.ts'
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
  imageTools?: boolean
}

export interface GrokSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: GrokReasoningEffort | null
  imageTools?: boolean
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

export function credentialPath(): string { return path.join(dshHomeDir(), 'storages', 'grok-credentials.json') }
export function modelSettingsPath(): string { return path.join(dshHomeDir(), 'storages', 'grok-settings.json') }
/** Official Grok Build credential file. Read only; this plugin never writes or deletes it. */
export function grokBuildAuthPath(): string {
  const override = process.env.GROK_AUTH_PATH?.trim()
  return override !== undefined && override !== '' ? override : path.join(os.homedir(), '.grok', 'auth.json')
}

export class GrokCredentialStore extends VerifiedCredentialStore<GrokCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<GrokCredentials>) {
    super({
      filePath,
      service: PROVIDER_ID,
      parse: parseGrokCredentials,
      unsupportedMessage: () => t('sc.storeUnsupportedPlatform', { label: 'Grok' }),
      verifyFailedMessage: () => t('sc.encryptedWriteVerifyFailed', { provider: 'Grok' }),
      backend,
    })
  }
}

/** Reads the official Grok Build auth.json without modifying it (flat or keyed map). */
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
  return parseGrokCredentials({
    mode: 'subscription',
    accessToken: chosen.key,
    refreshToken: chosen.refresh_token,
    expiresAt: expiresAt !== null && Number.isFinite(expiresAt) ? expiresAt : null,
    issuer: text(chosen.oidc_issuer) ?? GROK_OAUTH_ISSUER,
    clientId: text(chosen.oidc_client_id) ?? GROK_OAUTH_CLIENT_ID,
    accountLabel: text(chosen.email) ?? text(chosen.user_id),
    principalType: text(chosen.principal_type),
    teamName: text(chosen.team_name),
    teamId: text(chosen.team_id),
    webCookie: null,
    authenticatedAt: Date.now(),
  })
}

export async function readGrokBuildCredentials(filePath: string = grokBuildAuthPath()): Promise<GrokCredentials> {
  return parseGrokBuildAuthFile(JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown)
}

export function defaultGrokSettings(): GrokSettings {
  return { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, imageTools: false }
}

export function parseGrokSettings(value: unknown): GrokSettings {
  if (!isRecord(value)) return defaultGrokSettings()
  return {
    enabled: value.enabled !== false,
    enabledModelIds: parseNullableModelIdList(value.enabledModelIds),
    contextWindowOverrides: parsePositiveContextOverrides(value.contextWindowOverrides),
    defaultReasoningEffort: isGrokReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    imageTools: value.imageTools === true,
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
    imageTools: patch.imageTools === undefined ? current.imageTools : patch.imageTools,
  })
}

export class GrokSettingsStore extends VerifiedJsonSettingsStore<GrokSettings, GrokSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super({
      filePath,
      defaults: defaultGrokSettings,
      parse: parseGrokSettings,
      merge: mergeGrokSettings,
      verifyFailedMessage: () => t('sc.modelSettingsWriteFailed', { provider: 'Grok' }),
    })
  }
  updateSettings(patch: GrokSettingsPatch): Promise<GrokSettings> { return this.updateSerialized(patch) }
}
