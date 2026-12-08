import path from 'node:path'
import { isRecord } from '../../common/json-utils.ts'
import { dshHomeDir } from '../../common/home.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  VerifiedJsonSettingsStore,
  parseNullableModelIdList,
  parsePositiveContextOverrides,
} from '../../infra/storage/platform-token-store.ts'
import {
  isCopilotReasoningEffort,
  type CopilotReasoningEffort,
  type CopilotSettingsUpdateDto,
} from '../../../shared/copilot-contracts.ts'
import type { CopilotCredentials } from './types.ts'

/** `enabledModelIds` is tri-state: `null` = unset, `[]` = all off, list = explicit selection. */
export interface CopilotSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: CopilotReasoningEffort | null
  selectedAccountId: string | null
}

type CopilotPatch = CopilotSettingsUpdateDto & { contextWindowOverrides?: ContextWindowOverridePatch }

/** Validate one pooled credential; a partial payload is a corrupt row, not a default. */
export function parseCopilotCredentials(value: unknown): CopilotCredentials {
  if (!isRecord(value)) throw new Error('Copilot credential payload is invalid')
  const githubToken = typeof value.githubToken === 'string' ? value.githubToken.trim() : ''
  const login = typeof value.login === 'string' ? value.login.trim() : ''
  if (githubToken === '') throw new Error('Copilot GitHub token is required')
  if (login === '') throw new Error('Copilot credential names no GitHub login')
  return {
    githubToken,
    login,
    plan: typeof value.plan === 'string' ? value.plan : '',
    accessTypeSku: typeof value.accessTypeSku === 'string' ? value.accessTypeSku : '',
    planLabel: typeof value.planLabel === 'string' ? value.planLabel : '',
    host: typeof value.host === 'string' && value.host !== '' ? value.host : 'github.com',
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
  }
}

export function defaultCopilotSettings(): CopilotSettings {
  return { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, selectedAccountId: null }
}

export function parseCopilotSettings(value: unknown): CopilotSettings {
  if (!isRecord(value)) return defaultCopilotSettings()
  return {
    enabled: value.enabled !== false,
    enabledModelIds: parseNullableModelIdList(value.enabledModelIds),
    contextWindowOverrides: parsePositiveContextOverrides(value.contextWindowOverrides),
    defaultReasoningEffort: isCopilotReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    selectedAccountId: typeof value.selectedAccountId === 'string' && value.selectedAccountId !== '' ? value.selectedAccountId : null,
  }
}

export function mergeCopilotSettings(current: CopilotSettings, patch: CopilotPatch): CopilotSettings {
  return parseCopilotSettings({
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

export function copilotSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'copilot-settings.json')
}

export class CopilotSettingsStore extends VerifiedJsonSettingsStore<CopilotSettings, CopilotPatch> {
  constructor(filePath: string = copilotSettingsPath()) {
    super({
      filePath,
      defaults: defaultCopilotSettings,
      parse: parseCopilotSettings,
      merge: mergeCopilotSettings,
      verifyFailedMessage: () => 'Copilot settings verification failed',
    })
  }
  update(patch: CopilotPatch): Promise<CopilotSettings> { return this.updateSerialized(patch) }
}
