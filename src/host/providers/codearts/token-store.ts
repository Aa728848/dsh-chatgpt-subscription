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
import type { CodeartsReasoningEffort } from '../../../shared/codearts-contracts.ts'
import { isCodeartsReasoningEffort } from '../../../shared/codearts-contracts.ts'
import { parseCodeartsDpopKey, type CodeartsDpopPrivateJwk } from './dpop.ts'
import type { CodeartsOAuthToken } from './oauth.ts'
import { PROVIDER_ID } from './types.ts'

export interface CodeartsCredentials {
  userId: string
  userName: string
  domainId: string
  securityToken: string
  accessKeyId: string
  secretAccessKey: string
  expiration: string
  refreshToken: string
  clientId: string
  dpopPrivateKey: CodeartsDpopPrivateJwk
  authenticatedAt: number
}

export interface CodeartsSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: CodeartsReasoningEffort | null
}

export interface CodeartsSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[] | null
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: CodeartsReasoningEffort | null
}

function nonEmpty(value: unknown): string { return typeof value === 'string' ? value.trim() : '' }
export function credentialsFromOAuth(token: CodeartsOAuthToken): CodeartsCredentials { return { ...token, authenticatedAt: Date.now() } }

export function parseCodeartsCredentials(value: unknown): CodeartsCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: '华为云 CodeArts' }))
  const securityToken = nonEmpty(value.securityToken)
  const accessKeyId = nonEmpty(value.accessKeyId)
  const secretAccessKey = nonEmpty(value.secretAccessKey)
  const refreshToken = nonEmpty(value.refreshToken)
  if (securityToken === '' || accessKeyId === '' || secretAccessKey === '') {
    throw new Error('CodeArts credential is missing the STS security token or temporary AK/SK')
  }
  if (refreshToken === '') throw new Error('CodeArts credential is missing its refresh token')
  return {
    userId: nonEmpty(value.userId),
    userName: nonEmpty(value.userName),
    domainId: nonEmpty(value.domainId),
    securityToken, accessKeyId, secretAccessKey,
    expiration: nonEmpty(value.expiration),
    refreshToken,
    clientId: nonEmpty(value.clientId) === '' ? 'codearts-agent' : nonEmpty(value.clientId),
    dpopPrivateKey: parseCodeartsDpopKey(value.dpopPrivateKey),
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
  }
}

export function codeartsCredentialPath(): string { return path.join(dshHomeDir(), 'storages', 'codearts-credentials.json') }
export function codeartsSettingsPath(): string { return path.join(dshHomeDir(), 'storages', 'codearts-settings.json') }

export class CodeartsCredentialStore extends VerifiedCredentialStore<CodeartsCredentials> {
  constructor(filePath: string = codeartsCredentialPath(), backend?: CredentialStore<CodeartsCredentials>) {
    super({
      filePath,
      service: PROVIDER_ID,
      parse: parseCodeartsCredentials,
      unsupportedMessage: () => t('sc.storeUnsupportedPlatform', { label: '华为云 CodeArts' }),
      verifyFailedMessage: () => t('sc.encryptedWriteVerifyFailed', { provider: '华为云 CodeArts' }),
      backend,
    })
  }
}

export const CODEARTS_SELECTION_VERSION = 1

export function defaultCodeartsSettings(): CodeartsSettings {
  return { enabled: true, enabledModelIds: null, selectionVersion: CODEARTS_SELECTION_VERSION, contextWindowOverrides: {}, defaultReasoningEffort: null }
}

export function parseCodeartsSettings(value: unknown): CodeartsSettings {
  if (!isRecord(value)) return defaultCodeartsSettings()
  return {
    enabled: value.enabled !== false,
    enabledModelIds: parseNullableModelIdList(value.enabledModelIds),
    selectionVersion: CODEARTS_SELECTION_VERSION,
    contextWindowOverrides: parsePositiveContextOverrides(value.contextWindowOverrides, 10_000_000),
    defaultReasoningEffort: isCodeartsReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
  }
}

export function mergeCodeartsSettings(current: CodeartsSettings, patch: CodeartsSettingsPatch): CodeartsSettings {
  return parseCodeartsSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    selectionVersion: CODEARTS_SELECTION_VERSION,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
  })
}

export class CodeartsSettingsStore extends VerifiedJsonSettingsStore<CodeartsSettings, CodeartsSettingsPatch> {
  constructor(filePath: string = codeartsSettingsPath()) {
    super({
      filePath,
      defaults: defaultCodeartsSettings,
      parse: parseCodeartsSettings,
      merge: mergeCodeartsSettings,
      verifyFailedMessage: () => t('sc.modelSettingsWriteFailed', { provider: '华为云 CodeArts' }),
    })
  }
  updateSettings(patch: CodeartsSettingsPatch): Promise<CodeartsSettings> { return this.updateSerialized(patch) }
}
