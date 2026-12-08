import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  SingleKeyCredentialStore,
  SingleKeySettingsStore,
  mergeSingleKeySettings,
  parseApiKeyCredentials,
  parseBaseSingleKeySettings,
  storageFilePath,
} from '../_openai-chat/token-store.ts'
import {
  isLongcatImageDetail,
  isLongcatReasoningEffort,
  type LongcatImageDetail,
  type LongcatReasoningEffort,
} from '../../../shared/longcat-contracts.ts'
import { PROVIDER_ID } from './types.ts'

const PROVIDER_LABEL = 'LongCat'

export interface LongcatCredentials {
  /** The plan's own API key; it never leaves the host. */
  apiKey: string
  authenticatedAt: number
}

export interface LongcatSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: LongcatReasoningEffort | null
  imageDetail: LongcatImageDetail
}

export interface LongcatSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: LongcatReasoningEffort | null
  imageDetail?: LongcatImageDetail
}

export function parseLongcatCredentials(value: unknown): LongcatCredentials {
  return parseApiKeyCredentials(value, PROVIDER_LABEL)
}

export function credentialPath(): string {
  return storageFilePath('longcat-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('longcat-settings.json')
}

const CREDENTIAL_CONFIG = { providerId: PROVIDER_ID, providerLabel: PROVIDER_LABEL, parse: parseLongcatCredentials }

export class LongcatCredentialStore extends SingleKeyCredentialStore<LongcatCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<LongcatCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

export const LONGCAT_SELECTION_VERSION = 1

export function defaultLongcatSettings(): LongcatSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: LONGCAT_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
  }
}

export function parseLongcatSettings(value: unknown): LongcatSettings {
  if (!isRecord(value)) return defaultLongcatSettings()
  return parseBaseSingleKeySettings(value, {
    selectionVersion: LONGCAT_SELECTION_VERSION,
    isReasoningEffort: isLongcatReasoningEffort,
    isImageDetail: isLongcatImageDetail,
    defaultImageDetail: 'auto',
  })
}

export function mergeLongcatSettings(current: LongcatSettings, patch: LongcatSettingsPatch): LongcatSettings {
  return mergeSingleKeySettings(current, patch, LONGCAT_SELECTION_VERSION, parseLongcatSettings)
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_LABEL,
  selectionVersion: LONGCAT_SELECTION_VERSION,
  defaults: defaultLongcatSettings,
  parse: parseLongcatSettings,
  merge: mergeLongcatSettings,
}

export class LongcatSettingsStore extends SingleKeySettingsStore<LongcatSettings, LongcatSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super(SETTINGS_CONFIG, filePath)
  }
}
