import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  isVercelTokenPassImageDetail,
  isVercelTokenPassReasoningEffort,
  type VercelTokenPassImageDetail,
  type VercelTokenPassReasoningEffort,
} from '../../../shared/vercel-token-pass-contracts.ts'
import {
  SingleKeyCredentialStore,
  SingleKeySettingsStore,
  mergeSingleKeySettings,
  parseApiKeyCredentials,
  parseBaseSingleKeySettings,
  storageFilePath,
} from '../_openai-chat/token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface VercelTokenPassCredentials { apiKey: string; authenticatedAt: number }
export interface VercelTokenPassSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: VercelTokenPassReasoningEffort | null
  imageDetail: VercelTokenPassImageDetail
  cacheEnabled: boolean
}
export interface VercelTokenPassSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: VercelTokenPassReasoningEffort | null
  imageDetail?: VercelTokenPassImageDetail
  cacheEnabled?: boolean
}

export function parseVercelTokenPassCredentials(value: unknown): VercelTokenPassCredentials {
  return parseApiKeyCredentials(value, PROVIDER_NAME)
}
export function credentialPath(): string { return storageFilePath('vercel-token-pass-credentials.json') }
export function modelSettingsPath(): string { return storageFilePath('vercel-token-pass-settings.json') }

const CREDENTIAL_CONFIG = {
  providerId: PROVIDER_ID,
  providerLabel: PROVIDER_NAME,
  parse: parseVercelTokenPassCredentials,
}
export class VercelTokenPassCredentialStore extends SingleKeyCredentialStore<VercelTokenPassCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<VercelTokenPassCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

export const VERCEL_TOKEN_PASS_SELECTION_VERSION = 1
export function defaultVercelTokenPassSettings(): VercelTokenPassSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: VERCEL_TOKEN_PASS_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    cacheEnabled: true,
  }
}
export function parseVercelTokenPassSettings(value: unknown): VercelTokenPassSettings {
  if (!isRecord(value)) return defaultVercelTokenPassSettings()
  return {
    ...parseBaseSingleKeySettings(value, {
      selectionVersion: VERCEL_TOKEN_PASS_SELECTION_VERSION,
      isReasoningEffort: isVercelTokenPassReasoningEffort,
      isImageDetail: isVercelTokenPassImageDetail,
      defaultImageDetail: 'auto',
    }),
    cacheEnabled: value.cacheEnabled !== false,
  }
}
export function mergeVercelTokenPassSettings(
  current: VercelTokenPassSettings,
  patch: VercelTokenPassSettingsPatch,
): VercelTokenPassSettings {
  return mergeSingleKeySettings(current, patch, VERCEL_TOKEN_PASS_SELECTION_VERSION, parseVercelTokenPassSettings)
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_NAME,
  selectionVersion: VERCEL_TOKEN_PASS_SELECTION_VERSION,
  defaults: defaultVercelTokenPassSettings,
  parse: parseVercelTokenPassSettings,
  merge: mergeVercelTokenPassSettings,
}
export class VercelTokenPassSettingsStore extends SingleKeySettingsStore<VercelTokenPassSettings, VercelTokenPassSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) { super(SETTINGS_CONFIG, filePath) }
}
