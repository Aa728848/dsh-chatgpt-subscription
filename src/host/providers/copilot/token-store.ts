import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dshHomeDir } from '../../common/home.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  isCopilotReasoningEffort,
  type CopilotReasoningEffort,
  type CopilotSettingsUpdateDto,
} from '../../../shared/copilot-contracts.ts'
import type { CopilotCredentials } from './types.ts'

/**
 * One line's settings document.
 *
 * `enabledModelIds` is deliberately tri-state: `null` = the user never chose,
 * `[]` = everything off, a list = exactly those ids. Normalizing an absent
 * array to `[]` here would make "unset" and "none" the same value and silently
 * disable every model on the second start (see the line plan, tri-state note).
 */
export interface CopilotSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: CopilotReasoningEffort | null
  selectedAccountId: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate one pooled credential; a partial payload is a corrupt row, not a default. */
export function parseCopilotCredentials(value: unknown): CopilotCredentials {
  if (!isRecord(value)) throw new Error('Copilot credential payload is invalid')
  const githubToken = typeof value.githubToken === 'string' ? value.githubToken.trim() : ''
  const login = typeof value.login === 'string' ? value.login.trim() : ''
  if (githubToken === '') throw new Error('Copilot GitHub token is required')
  if (login === '') throw new Error('Copilot credential names no GitHub login')
  const plan = typeof value.plan === 'string' ? value.plan : ''
  const accessTypeSku = typeof value.accessTypeSku === 'string' ? value.accessTypeSku : ''
  return {
    githubToken,
    login,
    plan,
    accessTypeSku,
    planLabel: typeof value.planLabel === 'string' ? value.planLabel : '',
    host: typeof value.host === 'string' && value.host !== '' ? value.host : 'github.com',
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt)
      ? value.authenticatedAt
      : Date.now(),
  }
}

export function defaultCopilotSettings(): CopilotSettings {
  return { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, selectedAccountId: null }
}

export function parseCopilotSettings(value: unknown): CopilotSettings {
  const fallback = defaultCopilotSettings()
  if (!isRecord(value)) return fallback
  const overrides: Record<string, number> = {}
  if (isRecord(value.contextWindowOverrides)) {
    for (const [id, raw] of Object.entries(value.contextWindowOverrides)) {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) overrides[id] = raw
    }
  }
  return {
    enabled: value.enabled !== false,
    // An explicitly empty array is a decision, not a missing value.
    enabledModelIds: Array.isArray(value.enabledModelIds)
      ? [...new Set(value.enabledModelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
      : null,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isCopilotReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    selectedAccountId: typeof value.selectedAccountId === 'string' && value.selectedAccountId !== '' ? value.selectedAccountId : null,
  }
}

export function mergeCopilotSettings(
  current: CopilotSettings,
  patch: CopilotSettingsUpdateDto & { contextWindowOverrides?: ContextWindowOverridePatch },
): CopilotSettings {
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

export class CopilotSettingsStore {
  private sequence = 0
  private readonly filePath: string
  constructor(filePath: string = copilotSettingsPath()) { this.filePath = filePath }
  path(): string { return this.filePath }
  async read(): Promise<CopilotSettings> {
    try { return parseCopilotSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown) }
    catch { return defaultCopilotSettings() }
  }
  async write(settings: CopilotSettings): Promise<void> {
    const normalized = parseCopilotSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + (++this.sequence)
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseCopilotSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error('Copilot settings verification failed')
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  async update(patch: CopilotSettingsUpdateDto & { contextWindowOverrides?: ContextWindowOverridePatch }): Promise<CopilotSettings> {
    const next = mergeCopilotSettings(await this.read(), patch)
    await this.write(next)
    return next
  }
}
