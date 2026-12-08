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
  validPixelBudget,
} from '../_openai-chat/token-store.ts'
import {
  isXiaomiMimoCacheTtl,
  isXiaomiMimoImageDetail,
  isXiaomiMimoReasoningEffort,
  isXiaomiMimoRegion,
  type XiaomiMimoCacheTtl,
  type XiaomiMimoImageDetail,
  type XiaomiMimoReasoningEffort,
  type XiaomiMimoRegion,
} from '../../../shared/xiaomi-mimo-contracts.ts'
import { PROVIDER_ID, XIAOMI_MIMO_DEFAULT_REGION, XIAOMI_MIMO_MAX_PIXELS, XIAOMI_MIMO_MIN_PIXELS } from './types.ts'

const PROVIDER_LABEL = 'Xiaomi MiMo Token Plan'

export interface XiaomiMimoCredentials {
  apiKey: string
  authenticatedAt: number
}

export interface XiaomiMimoSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  region: XiaomiMimoRegion
  defaultReasoningEffort: XiaomiMimoReasoningEffort | null
  cacheEnabled: boolean
  cacheTtl: XiaomiMimoCacheTtl
  thinkingSummary: boolean
  imageDetail: XiaomiMimoImageDetail
  maxPixels: number | null
}

export interface XiaomiMimoSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  region?: XiaomiMimoRegion
  defaultReasoningEffort?: XiaomiMimoReasoningEffort | null
  cacheEnabled?: boolean
  cacheTtl?: XiaomiMimoCacheTtl
  thinkingSummary?: boolean
  imageDetail?: XiaomiMimoImageDetail
  maxPixels?: number | null
}

export function parseXiaomiMimoCredentials(value: unknown): XiaomiMimoCredentials {
  return parseApiKeyCredentials(value, PROVIDER_LABEL)
}

export function credentialPath(): string {
  return storageFilePath('xiaomi-mimo-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('xiaomi-mimo-settings.json')
}

const CREDENTIAL_CONFIG = { providerId: PROVIDER_ID, providerLabel: PROVIDER_LABEL, parse: parseXiaomiMimoCredentials }

export class XiaomiMimoCredentialStore extends SingleKeyCredentialStore<XiaomiMimoCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<XiaomiMimoCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

/** Guards future selection migrations; `null` means shipped default, `[]` means explicit all-off. */
export const XIAOMI_MIMO_SELECTION_VERSION = 1

export function defaultXiaomiMimoSettings(): XiaomiMimoSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: XIAOMI_MIMO_SELECTION_VERSION,
    contextWindowOverrides: {},
    region: XIAOMI_MIMO_DEFAULT_REGION,
    defaultReasoningEffort: null,
    cacheEnabled: true,
    cacheTtl: '5m',
    thinkingSummary: true,
    imageDetail: 'auto',
    maxPixels: null,
  }
}

export function parseXiaomiMimoSettings(value: unknown): XiaomiMimoSettings {
  if (!isRecord(value)) return defaultXiaomiMimoSettings()
  return {
    ...parseBaseSingleKeySettings(value, {
      selectionVersion: XIAOMI_MIMO_SELECTION_VERSION,
      isReasoningEffort: isXiaomiMimoReasoningEffort,
      isImageDetail: isXiaomiMimoImageDetail,
      defaultImageDetail: 'auto',
    }),
    region: isXiaomiMimoRegion(value.region) ? value.region : XIAOMI_MIMO_DEFAULT_REGION,
    cacheEnabled: value.cacheEnabled !== false,
    cacheTtl: isXiaomiMimoCacheTtl(value.cacheTtl) ? value.cacheTtl : '5m',
    thinkingSummary: value.thinkingSummary !== false,
    maxPixels: value.maxPixels === null ? null : validPixelBudget(value.maxPixels, XIAOMI_MIMO_MIN_PIXELS, XIAOMI_MIMO_MAX_PIXELS),
  }
}

export function mergeXiaomiMimoSettings(current: XiaomiMimoSettings, patch: XiaomiMimoSettingsPatch): XiaomiMimoSettings {
  return mergeSingleKeySettings(current, patch, XIAOMI_MIMO_SELECTION_VERSION, parseXiaomiMimoSettings)
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_LABEL,
  selectionVersion: XIAOMI_MIMO_SELECTION_VERSION,
  defaults: defaultXiaomiMimoSettings,
  parse: parseXiaomiMimoSettings,
  merge: mergeXiaomiMimoSettings,
}

export class XiaomiMimoSettingsStore extends SingleKeySettingsStore<XiaomiMimoSettings, XiaomiMimoSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super(SETTINGS_CONFIG, filePath)
  }
}
