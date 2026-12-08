import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  VerifiedCredentialStore,
  VerifiedJsonSettingsStore,
  parseNullableModelIdList,
  parsePositiveContextOverrides,
  serializePathOperation,
} from '../../infra/storage/platform-token-store.ts'
import { dshHomeDir } from '../../common/home.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  CLAUDE_API_DEFAULT_BASE_URL,
  isClaudeApiCacheTtl,
  isClaudeApiReasoningEffort,
  normalizeClaudeApiBaseUrl,
  type ClaudeApiCacheTtl,
  type ClaudeApiReasoningEffort,
} from '../../../shared/claude-api-contracts.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface ClaudeApiCredentials {
  apiKey: string
  authenticatedAt: number
}

export interface ClaudeApiSettings {
  enabled: boolean
  baseUrl: string
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: ClaudeApiReasoningEffort | null
  cacheTtl: ClaudeApiCacheTtl
  subagentCacheTtl: ClaudeApiCacheTtl
  fastMode: boolean
  serverCompaction: boolean
  autoCompactSubagents: boolean
  autoCompactAfterTasks: boolean
  /** 64 hex chars, generated once per install; '' until ensureDeviceId ran. Never sent to the client. */
  deviceId: string
}

export interface ClaudeApiSettingsPatch {
  enabled?: boolean
  baseUrl?: string | null
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: ClaudeApiReasoningEffort | null
  cacheTtl?: ClaudeApiCacheTtl
  subagentCacheTtl?: ClaudeApiCacheTtl
  fastMode?: boolean
  serverCompaction?: boolean
  autoCompactSubagents?: boolean
  autoCompactAfterTasks?: boolean
}

const DEVICE_ID_PATTERN = /^[0-9a-f]{64}$/

export function parseClaudeApiCredentials(value: unknown): ClaudeApiCredentials {
  if (!isRecord(value)) throw new Error(PROVIDER_NAME + ' credential payload is invalid.')
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error(PROVIDER_NAME + ' credential contains no API key.')
  return {
    apiKey,
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
  }
}

export function claudeApiCredentialPath(): string { return path.join(dshHomeDir(), 'storages', 'claude-api-credentials.json') }
export function claudeApiSettingsPath(): string { return path.join(dshHomeDir(), 'storages', 'claude-api-settings.json') }
export function claudeApiCredentialFingerprint(credentials: ClaudeApiCredentials, baseUrl: string): string {
  return createHash('sha256').update(credentials.apiKey).update('\n').update(baseUrl).digest('hex')
}

export class ClaudeApiCredentialStore extends VerifiedCredentialStore<ClaudeApiCredentials> {
  constructor(filePath: string = claudeApiCredentialPath(), backend?: CredentialStore<ClaudeApiCredentials>) {
    super({
      filePath,
      service: PROVIDER_ID,
      parse: parseClaudeApiCredentials,
      unsupportedMessage: () => PROVIDER_NAME + ' credential storage is unsupported on this platform.',
      verifyFailedMessage: () => PROVIDER_NAME + ' encrypted credential write verification failed.',
      backend,
    })
  }
}

export function defaultClaudeApiSettings(): ClaudeApiSettings {
  return {
    enabled: true,
    baseUrl: CLAUDE_API_DEFAULT_BASE_URL,
    enabledModelIds: null,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    cacheTtl: '5m',
    subagentCacheTtl: '5m',
    fastMode: false,
    serverCompaction: true,
    autoCompactSubagents: true,
    autoCompactAfterTasks: false,
    deviceId: '',
  }
}

export function parseClaudeApiSettings(value: unknown): ClaudeApiSettings {
  const fallback = defaultClaudeApiSettings()
  if (!isRecord(value)) return fallback
  const baseUrl = normalizeClaudeApiBaseUrl(value.baseUrl)
  return {
    enabled: value.enabled !== false,
    baseUrl: baseUrl.ok ? baseUrl.value : fallback.baseUrl,
    enabledModelIds: parseNullableModelIdList(value.enabledModelIds),
    contextWindowOverrides: parsePositiveContextOverrides(value.contextWindowOverrides, 10_000_000),
    defaultReasoningEffort: isClaudeApiReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    cacheTtl: isClaudeApiCacheTtl(value.cacheTtl) ? value.cacheTtl : fallback.cacheTtl,
    subagentCacheTtl: isClaudeApiCacheTtl(value.subagentCacheTtl) ? value.subagentCacheTtl : fallback.subagentCacheTtl,
    fastMode: value.fastMode === true,
    serverCompaction: value.serverCompaction !== false,
    autoCompactSubagents: value.autoCompactSubagents !== false,
    autoCompactAfterTasks: value.autoCompactAfterTasks === true,
    deviceId: typeof value.deviceId === 'string' && DEVICE_ID_PATTERN.test(value.deviceId) ? value.deviceId : '',
  }
}

export function mergeClaudeApiSettings(current: ClaudeApiSettings, patch: ClaudeApiSettingsPatch): ClaudeApiSettings {
  return parseClaudeApiSettings({
    ...current,
    ...patch,
    baseUrl: patch.baseUrl === undefined ? current.baseUrl : patch.baseUrl === null ? CLAUDE_API_DEFAULT_BASE_URL : patch.baseUrl,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
    // The device id is install state, never a patchable preference.
    deviceId: current.deviceId,
  })
}

export class ClaudeApiSettingsStore extends VerifiedJsonSettingsStore<ClaudeApiSettings, ClaudeApiSettingsPatch> {
  constructor(filePath: string = claudeApiSettingsPath()) {
    super({
      filePath,
      defaults: defaultClaudeApiSettings,
      parse: parseClaudeApiSettings,
      merge: mergeClaudeApiSettings,
      verifyFailedMessage: () => PROVIDER_NAME + ' settings write verification failed.',
    })
  }
  update(patch: ClaudeApiSettingsPatch): Promise<ClaudeApiSettings> { return this.updateSerialized(patch) }
  async ensureDeviceId(): Promise<string> {
    return serializePathOperation(this.filePath, async () => {
      const current = await this.read()
      if (current.deviceId !== '') return current.deviceId
      const deviceId = randomBytes(32).toString('hex')
      await this.write({ ...current, deviceId })
      return deviceId
    })
  }
}
