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
  isArkImageDetail,
  isArkPlanId,
  isArkReasoningEffort,
  type ArkImageDetail,
  type ArkPlanId,
  type ArkReasoningEffort,
} from '../../../shared/volcengine-ark-contracts.ts'
import { PROVIDER_ID } from './types.ts'

const PROVIDER_LABEL = 'Volcengine Ark'

export interface ArkCredentials {
  /** The plan's own inference key. */
  apiKey: string
  /**
   * Optional Volcengine account access key, used ONLY for the plan's quota read.
   * It is never sent to the inference endpoint; that request carries `apiKey` alone.
   */
  accessKeyId: string | null
  secretAccessKey: string | null
  authenticatedAt: number
}

export interface ArkSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: ArkReasoningEffort | null
  imageDetail: ArkImageDetail
  plan: ArkPlanId
}

export interface ArkSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: ArkReasoningEffort | null
  imageDetail?: ArkImageDetail
  plan?: ArkPlanId
}

export function parseArkCredentials(value: unknown): ArkCredentials {
  const base = parseApiKeyCredentials(value, PROVIDER_LABEL)
  const record = value as Record<string, unknown>
  return {
    ...base,
    accessKeyId: optionalTrimmedNull(record.accessKeyId),
    secretAccessKey: optionalTrimmedNull(record.secretAccessKey),
  }
}

export function credentialPath(): string {
  return storageFilePath('volcengine-ark-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('volcengine-ark-settings.json')
}

const CREDENTIAL_CONFIG = { providerId: PROVIDER_ID, providerLabel: PROVIDER_LABEL, parse: parseArkCredentials }

export class ArkCredentialStore extends SingleKeyCredentialStore<ArkCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<ArkCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

export const ARK_SELECTION_VERSION = 2
/** Unedited pre-release defaults without the version marker migrate to `null` (all models), not all-off. */
const PRE_RELEASE_DEFAULT_IDS = ['ark-code-latest', 'doubao-seed-2.1-pro']

export function defaultArkSettings(): ArkSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: ARK_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    plan: 'coding',
  }
}

export function parseArkSettings(value: unknown): ArkSettings {
  if (!isRecord(value)) return defaultArkSettings()
  return {
    ...parseBaseSingleKeySettings(value, {
      selectionVersion: ARK_SELECTION_VERSION,
      legacyDefaultIds: PRE_RELEASE_DEFAULT_IDS,
      isReasoningEffort: isArkReasoningEffort,
      isImageDetail: isArkImageDetail,
      defaultImageDetail: 'auto',
    }),
    plan: isArkPlanId(value.plan) ? value.plan : 'coding',
  }
}

export function mergeArkSettings(current: ArkSettings, patch: ArkSettingsPatch): ArkSettings {
  return mergeSingleKeySettings(current, patch, ARK_SELECTION_VERSION, parseArkSettings)
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_LABEL,
  selectionVersion: ARK_SELECTION_VERSION,
  defaults: defaultArkSettings,
  parse: parseArkSettings,
  merge: mergeArkSettings,
}

export class ArkSettingsStore extends SingleKeySettingsStore<ArkSettings, ArkSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super(SETTINGS_CONFIG, filePath)
  }
}
