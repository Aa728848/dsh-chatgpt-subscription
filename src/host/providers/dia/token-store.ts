import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { isRecord } from '../../common/json-utils.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  VerifiedCredentialStore,
  VerifiedJsonSettingsStore,
  parseNullableModelIdList,
  parsePositiveContextOverrides,
} from '../../infra/storage/platform-token-store.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { DIA_MODELS, isDiaReasoningEffort, type DiaModelId, type DiaReasoningEffort } from '../../../shared/dia-contracts.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface DiaCredentials {
  accessToken: string
  refreshToken: string
  expiresAt: number
  email: string
  accountUuid: string
  authenticatedAt: number
}

export interface DiaDeviceRecord {
  seed: string
  deviceId: string
  telemetryId: string
}

export interface DiaSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  defaultReasoningEffort: DiaReasoningEffort | null
  contextWindowOverrides: Record<string, number>
}

export interface DiaSettingsPatch {
  enabled?: boolean
  enabledModelIds?: DiaModelId[]
  defaultReasoningEffort?: DiaReasoningEffort | null
  contextWindowOverrides?: ContextWindowOverridePatch
}

export function credentialPath(): string { return path.join(dshHomeDir(), 'storages', 'dia-credentials.json') }
export function devicePath(): string { return path.join(dshHomeDir(), 'storages', 'dia-device.json') }
export function settingsPath(): string { return path.join(dshHomeDir(), 'storages', 'dia-settings.json') }

export function parseDiaCredentials(value: unknown): DiaCredentials {
  if (!isRecord(value)) throw new Error(PROVIDER_NAME + ' credential payload is invalid.')
  const accessToken = typeof value.accessToken === 'string' ? value.accessToken.trim() : ''
  const refreshToken = typeof value.refreshToken === 'string' ? value.refreshToken.trim() : ''
  const expiresAt = typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) && value.expiresAt > 0 ? value.expiresAt : 0
  if (accessToken === '' || refreshToken === '' || expiresAt === 0) throw new Error(PROVIDER_NAME + ' login bundle is incomplete.')
  return {
    accessToken,
    refreshToken,
    expiresAt,
    email: typeof value.email === 'string' ? value.email.trim() : '',
    accountUuid: typeof value.accountUuid === 'string' ? value.accountUuid.trim() : '',
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TELEMETRY_RE = /^[0-9a-f]{64}$/
export function parseDiaDevice(value: unknown): DiaDeviceRecord {
  if (!isRecord(value)) throw new Error(PROVIDER_NAME + ' device identity is invalid.')
  const seed = typeof value.seed === 'string' ? value.seed : ''
  const deviceId = typeof value.deviceId === 'string' ? value.deviceId : ''
  const telemetryId = typeof value.telemetryId === 'string' ? value.telemetryId : ''
  if (Buffer.from(seed, 'base64url').length !== 32 || !UUID_RE.test(deviceId) || !TELEMETRY_RE.test(telemetryId)) {
    throw new Error(PROVIDER_NAME + ' device identity is corrupt; refusing to silently rotate it.')
  }
  return { seed, deviceId: deviceId.toUpperCase(), telemetryId }
}

export class DiaCredentialStore extends VerifiedCredentialStore<DiaCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<DiaCredentials>) {
    super({ filePath, service: PROVIDER_ID, parse: parseDiaCredentials, backend,
      unsupportedMessage: () => 'Secure credential storage is unavailable for ' + PROVIDER_NAME + '.',
      verifyFailedMessage: () => 'Encrypted credential write verification failed for ' + PROVIDER_NAME + '.' })
  }
}

export class DiaDeviceStore extends VerifiedCredentialStore<DiaDeviceRecord> {
  constructor(filePath: string = devicePath(), backend?: CredentialStore<DiaDeviceRecord>) {
    super({ filePath, service: PROVIDER_ID + '-device', parse: parseDiaDevice, backend,
      unsupportedMessage: () => 'Secure device identity storage is unavailable for ' + PROVIDER_NAME + '.',
      verifyFailedMessage: () => 'Encrypted device identity write verification failed for ' + PROVIDER_NAME + '.' })
  }
}

export function defaultDiaSettings(): DiaSettings { return { enabled: true, enabledModelIds: null, defaultReasoningEffort: null, contextWindowOverrides: {} } }
export function parseDiaSettings(value: unknown): DiaSettings {
  if (!isRecord(value)) return defaultDiaSettings()
  const known = new Set<string>(DIA_MODELS.map(model => model.id))
  const ids = parseNullableModelIdList(value.enabledModelIds)
  return {
    enabled: value.enabled !== false,
    enabledModelIds: ids === null ? null : ids.filter(id => known.has(id)),
    defaultReasoningEffort: isDiaReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    contextWindowOverrides: Object.fromEntries(Object.entries(parsePositiveContextOverrides(value.contextWindowOverrides, 10_000_000)).filter(([id]) => known.has(id))),
  }
}
export function mergeDiaSettings(current: DiaSettings, patch: DiaSettingsPatch): DiaSettings {
  return parseDiaSettings({
    ...current,
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.enabledModelIds === undefined ? {} : { enabledModelIds: patch.enabledModelIds }),
    ...(patch.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: patch.defaultReasoningEffort }),
    ...(patch.contextWindowOverrides === undefined ? {} : { contextWindowOverrides: mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides) }),
  })
}
export class DiaSettingsStore extends VerifiedJsonSettingsStore<DiaSettings, DiaSettingsPatch> {
  constructor(filePath: string = settingsPath()) {
    super({ filePath, defaults: defaultDiaSettings, parse: parseDiaSettings, merge: mergeDiaSettings,
      verifyFailedMessage: () => 'DIA settings write verification failed.' })
  }
  updateSettings(patch: DiaSettingsPatch): Promise<DiaSettings> { return this.updateSerialized(patch) }
}
