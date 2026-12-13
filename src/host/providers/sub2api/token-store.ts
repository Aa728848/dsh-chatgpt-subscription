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
  isSub2ApiReasoningEffort,
  type Sub2ApiProtocol,
  type Sub2ApiReasoningEffort,
  type Sub2ApiResolvedProtocol,
  type Sub2ApiSettingsUpdateDto,
} from '../../../shared/sub2api-contracts.ts'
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
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: Sub2ApiReasoningEffort | null
  imageModel?: string | null
  imageTools?: boolean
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
  return value === 'auto' || value === 'responses' || value === 'chat' || value === 'messages' || value === 'gemini' ? value : 'auto'
}

export function sub2ApiEffectiveProtocol(
  credentials: Pick<Sub2ApiCredentials, 'protocol'>,
  modelProtocol: Sub2ApiResolvedProtocol,
): Sub2ApiResolvedProtocol {
  return credentials.protocol === 'auto' ? modelProtocol : credentials.protocol
}

/** Pool identity is the key AND the deployment it is used against. */
export function sub2ApiCredentialFingerprint(credentials: Sub2ApiPoolCredentials): string {
  return createHash('sha256').update(credentials.apiKey).update('\n').update(credentials.baseUrl).digest('hex')
}

export function defaultSub2ApiSettings(): Sub2ApiSettings {
  return { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, imageModel: null, imageTools: false }
}

export function parseSub2ApiSettings(value: unknown): Sub2ApiSettings {
  if (!isRecord(value)) return defaultSub2ApiSettings()
  return {
    enabled: value.enabled !== false,
    enabledModelIds: parseNullableModelIdList(value.enabledModelIds),
    contextWindowOverrides: parsePositiveContextOverrides(value.contextWindowOverrides, 10_000_000),
    defaultReasoningEffort: isSub2ApiReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    imageModel: typeof value.imageModel === 'string' && value.imageModel.trim() !== '' ? value.imageModel.trim() : null,
    imageTools: value.imageTools === true,
  }
}

export function mergeSub2ApiSettings(current: Sub2ApiSettings, patch: Sub2ApiSettingsPatch): Sub2ApiSettings {
  return parseSub2ApiSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
    imageModel: patch.imageModel === undefined ? current.imageModel : patch.imageModel,
    imageTools: patch.imageTools === undefined ? current.imageTools : patch.imageTools,
  })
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
