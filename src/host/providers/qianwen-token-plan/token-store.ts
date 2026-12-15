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
  isQianwenCacheTtl,
  isQianwenImageDetail,
  isQianwenImageModel,
  isQianwenReasoningEffort,
  isQianwenVideoModel,
  type QianwenCacheTtl,
  type QianwenImageDetail,
  type QianwenImageModel,
  type QianwenReasoningEffort,
  type QianwenVideoModel,
} from '../../../shared/qianwen-token-plan-contracts.ts'
import { PROVIDER_ID, QIANWEN_MAX_PIXELS, QIANWEN_MIN_PIXELS } from './types.ts'

const PROVIDER_LABEL = 'Qwen Token Plan'

export interface QianwenCredentials {
  apiKey: string
  authenticatedAt: number
}

export interface QianwenSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: QianwenReasoningEffort | null
  cacheEnabled: boolean
  cacheTtl: QianwenCacheTtl
  thinkingSummary: boolean
  imageDetail: QianwenImageDetail
  maxPixels: number | null
  imageTools: boolean
  imageModel: QianwenImageModel | null
  videoModel: QianwenVideoModel | null
}

export interface QianwenSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: QianwenReasoningEffort | null
  cacheEnabled?: boolean
  cacheTtl?: QianwenCacheTtl
  thinkingSummary?: boolean
  imageDetail?: QianwenImageDetail
  maxPixels?: number | null
  imageTools?: boolean
  imageModel?: QianwenImageModel | null
  videoModel?: QianwenVideoModel | null
}

export function parseQianwenCredentials(value: unknown): QianwenCredentials {
  return parseApiKeyCredentials(value, PROVIDER_LABEL)
}

export function credentialPath(): string {
  return storageFilePath('qianwen-token-plan-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('qianwen-token-plan-settings.json')
}

const CREDENTIAL_CONFIG = { providerId: PROVIDER_ID, providerLabel: PROVIDER_LABEL, parse: parseQianwenCredentials }

export class QianwenCredentialStore extends SingleKeyCredentialStore<QianwenCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<QianwenCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

export const QIANWEN_SELECTION_VERSION = 2
const V1_DEFAULT_IDS = ['qwen4-max', 'qwen4-max-preview', 'qwen4.0-max-preview']

export function defaultQianwenSettings(): QianwenSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: QIANWEN_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    cacheEnabled: true,
    cacheTtl: '5m',
    thinkingSummary: true,
    imageDetail: 'auto',
    maxPixels: null,
    imageTools: false,
    imageModel: null,
    videoModel: null,
  }
}

export function parseQianwenSettings(value: unknown): QianwenSettings {
  if (!isRecord(value)) return defaultQianwenSettings()
  return {
    ...parseBaseSingleKeySettings(value, {
      selectionVersion: QIANWEN_SELECTION_VERSION,
      legacyDefaultIds: V1_DEFAULT_IDS,
      isReasoningEffort: isQianwenReasoningEffort,
      isImageDetail: isQianwenImageDetail,
      defaultImageDetail: 'auto',
    }),
    cacheEnabled: value.cacheEnabled !== false,
    cacheTtl: isQianwenCacheTtl(value.cacheTtl) ? value.cacheTtl : '5m',
    thinkingSummary: value.thinkingSummary !== false,
    maxPixels: value.maxPixels === null ? null : validPixelBudget(value.maxPixels, QIANWEN_MIN_PIXELS, QIANWEN_MAX_PIXELS),
    imageTools: value.imageTools === true,
    imageModel: isQianwenImageModel(value.imageModel) ? value.imageModel : null,
    videoModel: isQianwenVideoModel(value.videoModel) ? value.videoModel : null,
  }
}

export function mergeQianwenSettings(current: QianwenSettings, patch: QianwenSettingsPatch): QianwenSettings {
  return mergeSingleKeySettings(current, patch, QIANWEN_SELECTION_VERSION, parseQianwenSettings)
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_LABEL,
  selectionVersion: QIANWEN_SELECTION_VERSION,
  defaults: defaultQianwenSettings,
  parse: parseQianwenSettings,
  merge: mergeQianwenSettings,
}

export class QianwenSettingsStore extends SingleKeySettingsStore<QianwenSettings, QianwenSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super(SETTINGS_CONFIG, filePath)
  }
}
