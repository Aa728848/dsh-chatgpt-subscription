import path from 'node:path'
import { isRecord } from '../../common/json-utils.ts'
import { dshHomeDir } from '../../common/home.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  VerifiedJsonSettingsStore,
  parseNullableModelIdList,
  parsePositiveContextOverrides,
} from '../../infra/storage/platform-token-store.ts'
import { isOpenCodeGoReasoningEffort, type OpenCodeGoReasoningEffort, type OpenCodeGoSettingsUpdateDto } from '../../../shared/opencode-go-contracts.ts'
import type { OpenCodeGoCredentials } from './types.ts'

export interface OpenCodeGoSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: OpenCodeGoReasoningEffort | null
  selectedAccountId: string | null
}

type OpenCodeGoPatch = OpenCodeGoSettingsUpdateDto & { contextWindowOverrides?: ContextWindowOverridePatch }

export function parseOpenCodeGoCredentials(value: unknown): OpenCodeGoCredentials {
  if (!isRecord(value)) throw new Error('OpenCode Go credential payload is invalid')
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '') throw new Error('OpenCode Go API key is required')
  return {
    apiKey,
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
  }
}

export function defaultOpenCodeGoSettings(): OpenCodeGoSettings {
  return { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, selectedAccountId: null }
}

export function parseOpenCodeGoSettings(value: unknown): OpenCodeGoSettings {
  if (!isRecord(value)) return defaultOpenCodeGoSettings()
  return {
    enabled: value.enabled !== false,
    enabledModelIds: parseNullableModelIdList(value.enabledModelIds),
    contextWindowOverrides: parsePositiveContextOverrides(value.contextWindowOverrides),
    defaultReasoningEffort: isOpenCodeGoReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    selectedAccountId: typeof value.selectedAccountId === 'string' && value.selectedAccountId !== '' ? value.selectedAccountId : null,
  }
}

export function mergeOpenCodeGoSettings(current: OpenCodeGoSettings, patch: OpenCodeGoPatch): OpenCodeGoSettings {
  return parseOpenCodeGoSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
    selectedAccountId: patch.selectedAccountId === undefined ? current.selectedAccountId : patch.selectedAccountId,
  })
}

export function openCodeGoSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'opencode-go-settings.json')
}

export class OpenCodeGoSettingsStore extends VerifiedJsonSettingsStore<OpenCodeGoSettings, OpenCodeGoPatch> {
  constructor(filePath: string = openCodeGoSettingsPath()) {
    super({
      filePath,
      defaults: defaultOpenCodeGoSettings,
      parse: parseOpenCodeGoSettings,
      merge: mergeOpenCodeGoSettings,
      verifyFailedMessage: () => 'OpenCode Go settings verification failed',
    })
  }
  update(patch: OpenCodeGoPatch): Promise<OpenCodeGoSettings> { return this.updateSerialized(patch) }
}
