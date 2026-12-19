import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  SingleKeyCredentialStore,
  SingleKeySettingsStore,
  mergeSingleKeySettings,
  optionalTrimmedNull,
  parseApiKeyCredentials,
  parseBaseSingleKeySettings,
  storageFilePath,
} from '../_openai-chat/token-store.ts'
import {
  isAtpDeploymentId,
  isAtpImageDetail,
  isAtpReasoningEffort,
  type AtpDeploymentId,
  type AtpImageDetail,
  type AtpReasoningEffort,
} from '../../../shared/alibaba-token-plan-contracts.ts'
import { PROVIDER_ID } from './types.ts'

const PROVIDER_LABEL = 'Alibaba Token Plan'

export interface AtpCredentials {
  /** The deployment's own inference key. */
  apiKey: string
  /**
   * Optional Alibaba Cloud account access key, used ONLY for the deployment's quota read.
   * It is never sent to the inference endpoint; that request carries `apiKey` alone.
   */
  accessKeyId: string | null
  secretAccessKey: string | null
  authenticatedAt: number
}

export interface AtpSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: AtpReasoningEffort | null
  imageDetail: AtpImageDetail
  /** Opt-in explicit prefix-cache markers (`cache_control: ephemeral`); plan-endpoint support is unverified. */
  explicitCache: boolean
  deployment: AtpDeploymentId
}

export interface AtpSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: AtpReasoningEffort | null
  imageDetail?: AtpImageDetail
  explicitCache?: boolean
  deployment?: AtpDeploymentId
}

export function parseAtpCredentials(value: unknown): AtpCredentials {
  const base = parseApiKeyCredentials(value, PROVIDER_LABEL)
  const record = value as Record<string, unknown>
  return {
    ...base,
    accessKeyId: optionalTrimmedNull(record.accessKeyId),
    secretAccessKey: optionalTrimmedNull(record.secretAccessKey),
  }
}

export function credentialPath(): string {
  return storageFilePath('alibaba-token-plan-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('alibaba-token-plan-settings.json')
}

const CREDENTIAL_CONFIG = { providerId: PROVIDER_ID, providerLabel: PROVIDER_LABEL, parse: parseAtpCredentials }

export class AtpCredentialStore extends SingleKeyCredentialStore<AtpCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<AtpCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

export const ATP_SELECTION_VERSION = 2
const V1_DEFAULT_IDS = [
  'auto', 'qwen4-max', 'qwen4-max-preview', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max',
  'qwen3.7-plus', 'qwen3.6-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214',
  'deepseek-v4.1-flash-1017', 'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731',
  'glm-5.3', 'glm-5.2',
]

export function defaultAtpSettings(): AtpSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: ATP_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    explicitCache: false,
    deployment: 'bailian',
  }
}

export function parseAtpSettings(value: unknown): AtpSettings {
  if (!isRecord(value)) return defaultAtpSettings()
  return {
    ...parseBaseSingleKeySettings(value, {
      selectionVersion: ATP_SELECTION_VERSION,
      legacyDefaultIds: V1_DEFAULT_IDS,
      isReasoningEffort: isAtpReasoningEffort,
      isImageDetail: isAtpImageDetail,
      defaultImageDetail: 'auto',
    }),
    explicitCache: value.explicitCache === true,
    deployment: isAtpDeploymentId(value.deployment) ? value.deployment : 'bailian',
  }
}

export function mergeAtpSettings(current: AtpSettings, patch: AtpSettingsPatch): AtpSettings {
  return mergeSingleKeySettings(current, patch, ATP_SELECTION_VERSION, parseAtpSettings)
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_LABEL,
  selectionVersion: ATP_SELECTION_VERSION,
  defaults: defaultAtpSettings,
  parse: parseAtpSettings,
  merge: mergeAtpSettings,
}

export class AtpSettingsStore extends SingleKeySettingsStore<AtpSettings, AtpSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super(SETTINGS_CONFIG, filePath)
  }
}
