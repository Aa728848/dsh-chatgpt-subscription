import z from '@deepseek-ai/schemastery'
import type { CommandCodeApiEnv, CommandCodeReasoningEffort } from '../../../shared/command-code-contracts.ts'
import { COMMAND_CODE_REASONING_EFFORTS } from '../../../shared/command-code-contracts.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  BaseFileModelSettingsStore,
  EncryptedFileCredentialStore,
  assignOptionalCredentialStrings,
  optionalCredentialTimestamp,
  registerCliPreferenceStore,
  storageFilePath,
  type CliModelSettingsBase,
  type CliModelSettingsPatchBase,
  type CliSettingsSpec,
} from '../_shared/cli-token-store.ts'
import { FALLBACK_MODELS, PROVIDER_ID, resolveApiEnv } from './types.ts'

export const COMMAND_CODE_PREFERENCES_NAMESPACE = 'dsh-command-code'

export type { CommandCodeReasoningEffort }

const CREDENTIAL_LABEL = 'Command Code'

/** Bearer API key issued by Command Code Studio; does not rotate or expire. */
export interface CommandCodeCredentials {
  /** Host-only; never sent to a browser. */
  apiKey: string
  userId?: string
  userName?: string
  email?: string
  keyName?: string
  organizationName?: string
  planLabel?: string
  planId?: string
  /** Unix milliseconds the key was obtained. */
  authenticatedAt?: number
  apiEnv?: CommandCodeApiEnv
}

export interface CommandCodeCatalogModel {
  id: string
  name?: string
  contextWindow?: number
  /** Verbatim endpoints published by the provider; absent falls back to the shipped table. */
  supportedEndpoints?: string[]
}

export interface CommandCodeModelSettings extends CliModelSettingsBase<CommandCodeCatalogModel, CommandCodeReasoningEffort> {
  /** Zero Data Retention routing chosen in the settings card (on by default); a set environment variable decides instead. */
  zeroDataRetention?: boolean
  /** Offer the local video reader to GPT-6.3 Astra while this line is selected. */
  videoRead?: boolean
}

export interface CommandCodePreferenceStore {
  status(): CommandCodeModelSettings
  update(patch: CliModelSettingsPatchBase<CommandCodeReasoningEffort> & { zeroDataRetention?: boolean; videoRead?: boolean }): Promise<CommandCodeModelSettings>
}

const SETTINGS_SPEC: CliSettingsSpec<
  CommandCodeCatalogModel,
  CommandCodeReasoningEffort,
  CommandCodeModelSettings,
  CliModelSettingsPatchBase<CommandCodeReasoningEffort> & { zeroDataRetention?: boolean; videoRead?: boolean }
> = {
  defaultEnabledModelIds: FALLBACK_MODELS.map((model) => model.id),
  reasoningEfforts: COMMAND_CODE_REASONING_EFFORTS,
  extraSchema: { zeroDataRetention: z.boolean().default(true), videoRead: z.boolean().default(false) },
  defaultExtra: () => ({ zeroDataRetention: true, videoRead: false }),
  readExtra: (record) => ({ zeroDataRetention: record.zeroDataRetention !== false, videoRead: record.videoRead === true }),
  mergeExtra: (current, patch) => ({
    zeroDataRetention: patch.zeroDataRetention !== undefined
      ? patch.zeroDataRetention
      : current.zeroDataRetention !== false,
    videoRead: patch.videoRead !== undefined ? patch.videoRead : current.videoRead === true,
  }),
}

/** Bind model selection to the DSH settings document when available, else to the sibling JSON file. */
export function registerCommandCodePreferenceStore(
  settings?: unknown,
  fallbackStore = new FileModelSettingsStore(),
): CommandCodePreferenceStore {
  return registerCliPreferenceStore(settings, COMMAND_CODE_PREFERENCES_NAMESPACE, fallbackStore, SETTINGS_SPEC)
}

export function credentialPath(): string {
  return storageFilePath('command-code-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('command-code-models.json')
}

export function parseCommandCodeCredentials(value: unknown): CommandCodeCredentials {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Command Code credential payload is invalid')
  }
  const record = value as Record<string, unknown>
  const apiKey = record.apiKey
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new Error('Command Code credential is missing its API key')
  }
  const credentials: CommandCodeCredentials = { apiKey }
  assignOptionalCredentialStrings(
    credentials,
    record,
    ['userId', 'userName', 'email', 'keyName', 'organizationName', 'planLabel', 'planId'] as const,
    CREDENTIAL_LABEL,
  )
  const authenticatedAt = optionalCredentialTimestamp(record, 'authenticatedAt', CREDENTIAL_LABEL)
  if (authenticatedAt !== undefined) credentials.authenticatedAt = authenticatedAt
  const apiEnv = record.apiEnv
  if (apiEnv !== undefined) {
    if (apiEnv !== 'prod' && apiEnv !== 'staging' && apiEnv !== 'local') {
      throw new Error('Command Code credential environment is invalid')
    }
    credentials.apiEnv = apiEnv
  }
  return credentials
}

/** Encrypted credential store; the plaintext JSON is only a migration source. */
export class FileCredentialStore extends EncryptedFileCredentialStore<CommandCodeCredentials> {
  constructor(
    filePath = credentialPath(),
    backend?: CredentialStore<CommandCodeCredentials>,
  ) {
    super({
      filePath,
      service: PROVIDER_ID,
      label: CREDENTIAL_LABEL,
      parse: parseCommandCodeCredentials,
      backend,
    })
  }
}

/** Plain-JSON model settings used when the settings service is unavailable. */
export class FileModelSettingsStore extends BaseFileModelSettingsStore<
  CommandCodeCatalogModel,
  CommandCodeReasoningEffort,
  CommandCodeModelSettings,
  CliModelSettingsPatchBase<CommandCodeReasoningEffort> & { zeroDataRetention?: boolean }
> {
  constructor(filePath = modelSettingsPath()) {
    super(filePath, SETTINGS_SPEC)
  }
}

/** Environment the credential was last used against; defaults to the current one. */
export function credentialApiEnv(credentials: CommandCodeCredentials | null): CommandCodeApiEnv {
  return credentials?.apiEnv ?? resolveApiEnv()
}
