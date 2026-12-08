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
  isQianfanDeploymentId,
  isQianfanImageDetail,
  isQianfanReasoningEffort,
  type QianfanDeploymentId,
  type QianfanImageDetail,
  type QianfanReasoningEffort,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import { PROVIDER_ID } from './types.ts'

const PROVIDER_LABEL = '千帆 Token Plan'

export interface QianfanCredentials {
  /** The plan's own inference key. */
  apiKey: string
  authenticatedAt: number
}

export interface QianfanSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: QianfanReasoningEffort | null
  imageDetail: QianfanImageDetail
  deployment: QianfanDeploymentId
}

export interface QianfanSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: QianfanReasoningEffort | null
  imageDetail?: QianfanImageDetail
  deployment?: QianfanDeploymentId
}

export function parseQianfanCredentials(value: unknown): QianfanCredentials {
  return parseApiKeyCredentials(value, PROVIDER_LABEL)
}

export function credentialPath(): string {
  return storageFilePath('qianfan-token-plan-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('qianfan-token-plan-settings.json')
}

const CREDENTIAL_CONFIG = { providerId: PROVIDER_ID, providerLabel: PROVIDER_LABEL, parse: parseQianfanCredentials }

export class QianfanCredentialStore extends SingleKeyCredentialStore<QianfanCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<QianfanCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

export const QIANFAN_SELECTION_VERSION = 2
/** Unedited pre-release defaults without the version marker migrate to `null`, not all-off. */
const PRE_RELEASE_DEFAULT_IDS = ['qianfan-code-latest', 'deepseek-v4.1-flash']

export function defaultQianfanSettings(): QianfanSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: QIANFAN_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    deployment: 'personal',
  }
}

export function parseQianfanSettings(value: unknown): QianfanSettings {
  if (!isRecord(value)) return defaultQianfanSettings()
  return {
    ...parseBaseSingleKeySettings(value, {
      selectionVersion: QIANFAN_SELECTION_VERSION,
      legacyDefaultIds: PRE_RELEASE_DEFAULT_IDS,
      isReasoningEffort: isQianfanReasoningEffort,
      isImageDetail: isQianfanImageDetail,
      defaultImageDetail: 'auto',
    }),
    deployment: isQianfanDeploymentId(value.deployment) ? value.deployment : 'personal',
  }
}

export function mergeQianfanSettings(current: QianfanSettings, patch: QianfanSettingsPatch): QianfanSettings {
  return mergeSingleKeySettings(current, patch, QIANFAN_SELECTION_VERSION, parseQianfanSettings)
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_LABEL,
  selectionVersion: QIANFAN_SELECTION_VERSION,
  defaults: defaultQianfanSettings,
  parse: parseQianfanSettings,
  merge: mergeQianfanSettings,
}

export class QianfanSettingsStore extends SingleKeySettingsStore<QianfanSettings, QianfanSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super(SETTINGS_CONFIG, filePath)
  }
}
