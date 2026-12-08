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
  isTokenHubDeployment,
  isTokenHubImageDetail,
  isTokenHubReasoningEffort,
  type TokenHubDeployment,
  type TokenHubImageDetail,
  type TokenHubReasoningEffort,
} from '../../../shared/tencent-tokenhub-contracts.ts'
import { PROVIDER_ID } from './types.ts'
import { defaultVisibleModelIds } from './model-catalog.ts'

const PROVIDER_LABEL = '腾讯 TokenHub'

export interface TokenHubCredentials {
  /** 套餐自己的推理 Key（`sk-tp-` 形态）。 */
  apiKey: string
  /** 可选的腾讯云账号密钥对，仅用于读套餐额度，永远不会发到推理端点。 */
  secretId: string | null
  secretKey: string | null
  authenticatedAt: number
}

export interface TokenHubSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: TokenHubReasoningEffort | null
  imageDetail: TokenHubImageDetail
  deployment: TokenHubDeployment
}

export interface TokenHubSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: TokenHubReasoningEffort | null
  imageDetail?: TokenHubImageDetail
  deployment?: TokenHubDeployment
}

export function parseTokenHubCredentials(value: unknown): TokenHubCredentials {
  const base = parseApiKeyCredentials(value, PROVIDER_LABEL)
  const record = value as Record<string, unknown>
  return {
    ...base,
    secretId: optionalTrimmedNull(record.secretId),
    secretKey: optionalTrimmedNull(record.secretKey),
  }
}

export function credentialPath(): string {
  return storageFilePath('tencent-tokenhub-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('tencent-tokenhub-settings.json')
}

const CREDENTIAL_CONFIG = { providerId: PROVIDER_ID, providerLabel: PROVIDER_LABEL, parse: parseTokenHubCredentials }

export class TokenHubCredentialStore extends SingleKeyCredentialStore<TokenHubCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<TokenHubCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

export const TOKENHUB_SELECTION_VERSION = 1

export function defaultTokenHubSettings(): TokenHubSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: TOKENHUB_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    deployment: 'cn',
  }
}

export function parseTokenHubSettings(value: unknown): TokenHubSettings {
  if (!isRecord(value)) return defaultTokenHubSettings()
  return {
    ...parseBaseSingleKeySettings(value, {
      selectionVersion: TOKENHUB_SELECTION_VERSION,
      isReasoningEffort: isTokenHubReasoningEffort,
      isImageDetail: isTokenHubImageDetail,
      defaultImageDetail: 'auto',
    }),
    deployment: isTokenHubDeployment(value.deployment) ? value.deployment : 'cn',
  }
}

export function mergeTokenHubSettings(current: TokenHubSettings, patch: TokenHubSettingsPatch): TokenHubSettings {
  return mergeSingleKeySettings(current, patch, TOKENHUB_SELECTION_VERSION, parseTokenHubSettings)
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_LABEL,
  selectionVersion: TOKENHUB_SELECTION_VERSION,
  defaults: defaultTokenHubSettings,
  parse: parseTokenHubSettings,
  merge: mergeTokenHubSettings,
  migrateOnRead: false,
}

export class TokenHubSettingsStore extends SingleKeySettingsStore<TokenHubSettings, TokenHubSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super(SETTINGS_CONFIG, filePath)
  }
}

/** 一个部署上「全部模型」的首发选择；设置页的「全选」也用它。 */
export function allModelIds(deployment: TokenHubDeployment): string[] {
  return defaultVisibleModelIds(deployment)
}
