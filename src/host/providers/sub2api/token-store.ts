import path from 'node:path'
import { createHash } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import { dshHomeDir } from '../../common/home.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  VerifiedJsonSettingsStore,
  parseNullableModelIdList,
  parsePositiveContextOverrides,
} from '../../infra/storage/platform-token-store.ts'
import {
  SUB2API_PROTOCOLS,
  isSub2ApiReasoningEffort,
  type Sub2ApiProtocol,
  type Sub2ApiReasoningEffort,
  type Sub2ApiResolvedProtocol,
  type Sub2ApiSettingsUpdateDto,
} from '../../../shared/sub2api-contracts.ts'
import {
  isAccountProtocolMode,
  isProtocolMode,
  mergeAccountProtocolOverrides,
  parseAccountProtocolOverrides,
  resolveProtocol,
  type AccountProtocolMode,
  type ProtocolResolution,
} from '../../../shared/protocol-preference.ts'
import { PROVIDER_NAME } from './types.ts'

export interface Sub2ApiCredentials {
  apiKey: string
  authenticatedAt: number
  /** Selected mode; a missing legacy value defaults to per-model auto routing. */
  protocol: Sub2ApiProtocol
}

export interface Sub2ApiPoolCredentials extends Sub2ApiCredentials {
  baseUrl: string
}

export interface Sub2ApiSettings {
  enabled: boolean
  /** Line-wide default; concrete selections are strict and never fall back to Chat. */
  protocol: Sub2ApiProtocol
  /** Explicit account modes; an explicit `inherit` also clears a legacy account value. */
  accountProtocols: Record<string, AccountProtocolMode<Sub2ApiResolvedProtocol>>
  /** Per-account opt-in for the local video reader; missing means off. */
  accountVideoRead?: Record<string, boolean>
  /** null = every currently listed model; [] = explicitly none. */
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  /** Global preference; a model that does not offer it keeps its own default. */
  defaultReasoningEffort: Sub2ApiReasoningEffort | null
  imageModel: string | null
  imageTools?: boolean
}

export interface Sub2ApiSettingsPatch {
  enabled?: boolean
  protocol?: Sub2ApiProtocol
  accountProtocols?: Record<string, AccountProtocolMode<Sub2ApiResolvedProtocol>>
  accountVideoRead?: Record<string, boolean>
  /** Route-only cleanup after deleting accounts; never accepted from an HTTP patch. */
  removeAccountProtocols?: readonly string[]
  removeAccountVideoRead?: readonly string[]
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: Sub2ApiReasoningEffort | null
  imageModel?: string | null
  imageTools?: boolean
}

export function parseAccountVideoRead(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
}

export function parseSub2ApiCredentials(value: unknown): Sub2ApiCredentials {
  if (!isRecord(value)) throw new Error(PROVIDER_NAME + ' credential payload is invalid.')
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error(PROVIDER_NAME + ' credential contains no API key.')
  return {
    apiKey,
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
    protocol: normalizeSub2ApiProtocol(value.protocol),
  }
}

export function normalizeSub2ApiProtocol(value: unknown): Sub2ApiProtocol {
  return isProtocolMode(value, SUB2API_PROTOCOLS) ? value : 'auto'
}

/** Legacy credentials stored the choice inline; `auto` never overrides the new line/account settings. */
export function sub2ApiLegacyAccountProtocol(
  credentials: Pick<Sub2ApiCredentials, 'protocol'>,
): AccountProtocolMode<Sub2ApiResolvedProtocol> | undefined {
  return credentials.protocol === 'auto' ? undefined : credentials.protocol
}

/** Explicit table entries (including `inherit`) beat the legacy credential value. */
export function sub2ApiAccountProtocolMode(
  settings: Pick<Sub2ApiSettings, 'accountProtocols'>,
  accountId: string,
  credentials: Pick<Sub2ApiCredentials, 'protocol'>,
): AccountProtocolMode<Sub2ApiResolvedProtocol> | undefined {
  return Object.prototype.hasOwnProperty.call(settings.accountProtocols, accountId)
    ? settings.accountProtocols[accountId]
    : sub2ApiLegacyAccountProtocol(credentials)
}

/** The one place request routing resolves model, line and account preferences. */
export function sub2ApiEffectiveProtocol(
  settings: Pick<Sub2ApiSettings, 'protocol' | 'accountProtocols'>,
  credentials: Pick<Sub2ApiCredentials, 'protocol'>,
  accountId: string,
  modelProtocol: Sub2ApiResolvedProtocol,
): ProtocolResolution<Sub2ApiResolvedProtocol> {
  return resolveProtocol(modelProtocol, settings.protocol, sub2ApiAccountProtocolMode(settings, accountId, credentials))
}

/** Status presents effective overrides for known accounts, filling gaps from legacy credentials. */
export function sub2ApiMergedAccountProtocols(
  settings: Pick<Sub2ApiSettings, 'accountProtocols'>,
  accounts: readonly { id: string; credentials: Pick<Sub2ApiCredentials, 'protocol'> }[],
): Record<string, AccountProtocolMode<Sub2ApiResolvedProtocol>> {
  const merged: Record<string, AccountProtocolMode<Sub2ApiResolvedProtocol>> = {}
  for (const account of accounts) {
    const mode = sub2ApiAccountProtocolMode(settings, account.id, account.credentials)
    if (mode !== undefined) merged[account.id] = mode
  }
  return merged
}

/** Pool identity is the key AND the deployment it is used against. */
export function sub2ApiCredentialFingerprint(credentials: Sub2ApiPoolCredentials): string {
  return createHash('sha256').update(credentials.apiKey).update('\n').update(credentials.baseUrl).digest('hex')
}

export function defaultSub2ApiSettings(): Sub2ApiSettings {
  return { enabled: true, protocol: 'auto', accountProtocols: {}, accountVideoRead: {}, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, imageModel: null, imageTools: false }
}

export function parseSub2ApiSettings(value: unknown): Sub2ApiSettings {
  if (!isRecord(value)) return defaultSub2ApiSettings()
  return {
    enabled: value.enabled !== false,
    protocol: normalizeSub2ApiProtocol(value.protocol),
    accountProtocols: parseAccountProtocolOverrides(value.accountProtocols, SUB2API_PROTOCOLS),
    accountVideoRead: parseAccountVideoRead(value.accountVideoRead),
    enabledModelIds: parseNullableModelIdList(value.enabledModelIds),
    contextWindowOverrides: parsePositiveContextOverrides(value.contextWindowOverrides, 10_000_000),
    defaultReasoningEffort: isSub2ApiReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    imageModel: typeof value.imageModel === 'string' && value.imageModel.trim() !== '' ? value.imageModel.trim() : null,
    imageTools: value.imageTools === true,
  }
}

export function mergeSub2ApiSettings(current: Sub2ApiSettings, patch: Sub2ApiSettingsPatch): Sub2ApiSettings {
  const accountProtocols = mergeAccountProtocolOverrides(current.accountProtocols, patch.accountProtocols ?? {}, SUB2API_PROTOCOLS)
  for (const accountId of patch.removeAccountProtocols ?? []) delete accountProtocols[accountId]
  const accountVideoRead = { ...(current.accountVideoRead ?? {}), ...(patch.accountVideoRead ?? {}) }
  for (const accountId of patch.removeAccountVideoRead ?? []) delete accountVideoRead[accountId]
  return parseSub2ApiSettings({
    ...current,
    ...patch,
    protocol: patch.protocol === undefined ? current.protocol : patch.protocol,
    accountProtocols,
    accountVideoRead,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
    imageModel: patch.imageModel === undefined ? current.imageModel : patch.imageModel,
    imageTools: patch.imageTools === undefined ? current.imageTools : patch.imageTools,
  })
}

/** True only for validated values accepted by the persisted patch DTO. */
export function isSub2ApiProtocol(value: unknown): value is Sub2ApiProtocol {
  return isProtocolMode(value, SUB2API_PROTOCOLS)
}

export function isSub2ApiAccountProtocolMode(value: unknown): value is AccountProtocolMode<Sub2ApiResolvedProtocol> {
  return isAccountProtocolMode(value, SUB2API_PROTOCOLS)
}

export function sub2ApiSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'sub2api-settings.json')
}

export class Sub2ApiSettingsStore extends VerifiedJsonSettingsStore<Sub2ApiSettings, Sub2ApiSettingsPatch | Sub2ApiSettingsUpdateDto> {
  constructor(filePath: string = sub2ApiSettingsPath()) {
    super({
      filePath,
      defaults: defaultSub2ApiSettings,
      parse: parseSub2ApiSettings,
      merge: mergeSub2ApiSettings,
      verifyFailedMessage: () => PROVIDER_NAME + ' settings write verification failed.',
    })
  }
  update(patch: Sub2ApiSettingsPatch | Sub2ApiSettingsUpdateDto): Promise<Sub2ApiSettings> { return this.updateSerialized(patch) }
}
