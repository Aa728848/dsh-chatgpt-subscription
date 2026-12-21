import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { isRecord } from '../../common/json-utils.ts'
import { isSingleKeyImageDetail, type SingleKeyImageDetail, type SingleKeySettingsUpdateBase } from '../../../shared/single-key-contracts.ts'
import {
  SingleKeyCredentialStore,
  SingleKeySettingsStore,
  mergeSingleKeySettings,
  parseApiKeyCredentials,
  parseBaseSingleKeySettings,
  storageFilePath,
  type BaseApiKeyCredentials,
  type BaseSingleKeySettings,
} from '../_openai-chat/token-store.ts'
import { PROVIDER_ID } from './types.ts'
import { COMPOSIO_MIN_CONTEXT_WINDOW, type ComposioReasoningEffort } from '../../../shared/composio-contracts.ts'
import { canonicalComposioCredential } from './credentials.ts'

const PROVIDER_LABEL = 'Composio Sandbox'

export type ComposioCredentials = BaseApiKeyCredentials
export interface ComposioSettings extends BaseSingleKeySettings<ComposioReasoningEffort, SingleKeyImageDetail> {}
export interface ComposioSettingsPatch extends SingleKeySettingsUpdateBase<ComposioReasoningEffort> {}

export function parseComposioCredentials(value: unknown): ComposioCredentials {
  const credentials = parseApiKeyCredentials(value, PROVIDER_LABEL)
  return { ...credentials, apiKey: canonicalComposioCredential(credentials.apiKey) }
}

export function credentialPath(): string {
  return storageFilePath('composio-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('composio-settings.json')
}

const CREDENTIAL_CONFIG = { providerId: PROVIDER_ID, providerLabel: PROVIDER_LABEL, parse: parseComposioCredentials }

export class ComposioCredentialStore extends SingleKeyCredentialStore<ComposioCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<ComposioCredentials>) {
    super(CREDENTIAL_CONFIG, filePath, backend)
  }
}

export const COMPOSIO_SELECTION_VERSION = 2

export function defaultComposioSettings(): ComposioSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    selectionVersion: COMPOSIO_SELECTION_VERSION,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
  }
}

const REASONING_EFFORTS = new Set<ComposioReasoningEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const isComposioReasoningEffort = (value: unknown): value is ComposioReasoningEffort => typeof value === 'string' && REASONING_EFFORTS.has(value as ComposioReasoningEffort)

export function parseComposioSettings(value: unknown): ComposioSettings {
  if (!isRecord(value)) return defaultComposioSettings()
  const parsed = parseBaseSingleKeySettings<ComposioReasoningEffort, SingleKeyImageDetail>(value, {
    selectionVersion: COMPOSIO_SELECTION_VERSION,
    legacyDefaultIds: ['composio/remote-sandbox'],
    isReasoningEffort: isComposioReasoningEffort,
    isImageDetail: isSingleKeyImageDetail,
    defaultImageDetail: 'auto',
  })
  const validOverrides = Object.fromEntries(Object.entries(parsed.contextWindowOverrides)
    .filter(([, window]) => Number.isSafeInteger(window) && window >= COMPOSIO_MIN_CONTEXT_WINDOW))
  return { ...parsed, contextWindowOverrides: validOverrides }
}

export function mergeComposioSettings(current: ComposioSettings, patch: ComposioSettingsPatch): ComposioSettings {
  return mergeSingleKeySettings(
    current,
    { ...patch, contextWindowOverrides: patch.contextWindowOverrides as ContextWindowOverridePatch | undefined },
    COMPOSIO_SELECTION_VERSION,
    parseComposioSettings,
  )
}

const SETTINGS_CONFIG = {
  providerLabel: PROVIDER_LABEL,
  selectionVersion: COMPOSIO_SELECTION_VERSION,
  defaults: defaultComposioSettings,
  parse: parseComposioSettings,
  merge: mergeComposioSettings,
}

export class ComposioSettingsStore extends SingleKeySettingsStore<ComposioSettings, ComposioSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super(SETTINGS_CONFIG, filePath)
  }
}
