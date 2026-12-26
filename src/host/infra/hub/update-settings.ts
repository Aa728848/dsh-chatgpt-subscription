import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { dshHomeDir } from '../../common/home.ts'
import { FilePreferencesStore } from '../../common/file-preferences.ts'
import { UPDATE_AUTO_INTERVAL_MS } from '../../../shared/update-contracts.ts'
import type {
  UpdateAutoPatchDto, UpdateAutoPhase, UpdateAutoSettingsDto, UpdateAutoStatusDto, UpdateInstallKind,
  UpdateManagerCapability, UpdateOutcomeCode, UpdateRollback,
} from '../../../shared/update-contracts.ts'

interface UpdateSettingsDocument {
  enabled: boolean
  registry: string | null
}

export interface UpdateStateDocument {
  operationId: number
  bootId: string
  trigger: 'manual' | 'auto' | null
  phase: UpdateAutoPhase
  current: string | null
  latest: string | null
  target: string | null
  registryUsed: string | null
  registryIsDefault: boolean
  checkedAt: number | null
  finishedAt: number | null
  outcomeCode: UpdateOutcomeCode | null
  outcomeFrom: string | null
  outcomeTo: string | null
  activeSessions: number | null
  rollback: UpdateRollback | null
  restoredVersion: string | null
  localDshVersion: string | null
  requirements: string[]
  message: string | null
  quarantineRegistry: string | null
  quarantineTarget: string | null
}

const settingsSchema = z.object({
  enabled: z.boolean().default(false),
  registry: z.union([z.string(), z.const(null)]).default(null),
}) as unknown as z<UpdateSettingsDocument>

const nullableString = () => z.union([z.string(), z.const(null)]).default(null)
const nullableNumber = () => z.union([z.number(), z.const(null)]).default(null)

const stateSchema = z.object({
  operationId: z.number().default(0),
  bootId: z.string().default(''),
  trigger: z.union([z.const('manual'), z.const('auto'), z.const(null)]).default(null),
  phase: z.union([
    z.const('idle'), z.const('scheduled'), z.const('checking'), z.const('updating'),
    z.const('succeeded'), z.const('skipped'), z.const('failed'), z.const('interrupted'),
  ]).default('idle'),
  current: nullableString(),
  latest: nullableString(),
  target: nullableString(),
  registryUsed: nullableString(),
  registryIsDefault: z.boolean().default(false),
  checkedAt: nullableNumber(),
  finishedAt: nullableNumber(),
  outcomeCode: z.union([
    z.const('up-to-date'), z.const('updated'), z.const('restart-required'), z.const('overridden'),
    z.const('incompatible'), z.const('prerelease'), z.const('deprecated'), z.const('not-a-bundle'),
    z.const('latest-unavailable'), z.const('network-error'), z.const('automatic-unavailable'),
    z.const('sessions-active'), z.const('activity-unavailable'),
   z.const('quarantined'), z.const('install-failed'), z.const('rollback-failed'), z.const('outcome-unknown'),
    z.const('cancelled'), z.const('exempted'), z.const('compatibility-unavailable'),
    z.const(null),
  ]).default(null),
  outcomeFrom: nullableString(),
  outcomeTo: nullableString(),
  activeSessions: nullableNumber(),
  rollback: z.union([z.const('restored'), z.const('failed'), z.const('skipped'), z.const(null)]).default(null),
  restoredVersion: nullableString(),
  localDshVersion: nullableString(),
  requirements: z.array(z.string()).default([]),
  message: nullableString(),
  quarantineRegistry: nullableString(),
  quarantineTarget: nullableString(),
}) as unknown as z<UpdateStateDocument>

const DEFAULT_SETTINGS: UpdateSettingsDocument = { enabled: false, registry: null }

const DEFAULT_STATE: UpdateStateDocument = {
  operationId: 0, bootId: '', trigger: null, phase: 'idle', current: null, latest: null, target: null,
  registryUsed: null, registryIsDefault: false, checkedAt: null, finishedAt: null, outcomeCode: null,
  outcomeFrom: null, outcomeTo: null, activeSessions: null, rollback: null, restoredVersion: null,
  localDshVersion: null, requirements: [], message: null, quarantineRegistry: null, quarantineTarget: null,
}

export function updateSettingsPath(): string {
  return join(dshHomeDir(), 'storages', 'dsh-chatgpt-subscription-update-settings.json')
}

export function updateStatePath(): string {
  return join(dshHomeDir(), 'storages', 'dsh-chatgpt-subscription-update-state.json')
}

export function normalizeRegistry(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === '') return null
  const trimmed = value.trim()
  if (trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new UpdateSettingsError('invalid-settings', 'The npm registry URL is too long or contains control characters.')
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new UpdateSettingsError('invalid-settings', 'The npm registry must be a valid absolute http(s) URL.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UpdateSettingsError('invalid-settings', 'The npm registry must use http or https.')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new UpdateSettingsError('invalid-settings', 'The npm registry URL cannot contain credentials, a query, or a fragment.')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

export class UpdateSettingsError extends Error {
  readonly code: 'invalid-settings' | 'auto-unavailable'

  constructor(code: 'invalid-settings' | 'auto-unavailable', message: string) {
    super(message)
    this.name = 'UpdateSettingsError'
    this.code = code
  }
}

export class UpdateSettingsStore {
  private readonly settingsStore: FilePreferencesStore<UpdateSettingsDocument>
  private readonly stateStore: FilePreferencesStore<UpdateStateDocument>
  private hydrated: Promise<void> | undefined

  constructor(settingsFilePath = updateSettingsPath(), stateFilePath = updateStatePath()) {
    this.settingsStore = new FilePreferencesStore<UpdateSettingsDocument>(settingsSchema, settingsFilePath)
    this.stateStore = new FilePreferencesStore<UpdateStateDocument>(stateSchema, stateFilePath)
  }

  hydrate(): Promise<void> {
    this.hydrated ??= this.load()
    return this.hydrated
  }

  // Nullable union defaults are absent when schemastery normalizes an empty document.
  // Overlay a complete baseline so absent and older files still satisfy the wire contract.
  private settingsDocument(): UpdateSettingsDocument {
    return { ...DEFAULT_SETTINGS, ...this.settingsStore.get() }
  }

  private stateDocument(): UpdateStateDocument {
    return { ...DEFAULT_STATE, ...this.stateStore.get() }
  }

  private async load(): Promise<void> {
    await Promise.all([this.settingsStore.hydrate(), this.stateStore.hydrate()])
    const current = this.settingsDocument()
    try {
      const registry = normalizeRegistry(current.registry)
      if (registry !== current.registry) await this.settingsStore.update({ registry })
    } catch {
      await this.settingsStore.update({ enabled: false, registry: null })
      await this.stateStore.update({
        ...this.stateDocument(),
        phase: 'failed', outcomeCode: 'automatic-unavailable',
        message: 'The stored npm registry was invalid and has been cleared. Automatic updates were disabled.',
      })
    }
  }

  settings(): UpdateAutoSettingsDto {
    return { ...this.settingsDocument(), intervalMs: UPDATE_AUTO_INTERVAL_MS }
  }

  state(): UpdateStateDocument {
    return this.stateDocument()
  }

  updateSettings(patch: UpdateAutoPatchDto): Promise<UpdateAutoSettingsDto> {
    const normalized: UpdateAutoPatchDto = { ...patch }
    if (patch.registry !== undefined) normalized.registry = normalizeRegistry(patch.registry)
    return this.settingsStore.update({ ...this.settingsDocument(), ...normalized })
      .then((value) => ({ ...value, intervalMs: UPDATE_AUTO_INTERVAL_MS }))
  }

  updateState(patch: Partial<UpdateStateDocument>): Promise<UpdateStateDocument> {
    return this.stateStore.update({ ...this.stateDocument(), ...patch })
  }
}

export function autoStatusOf(
  settings: UpdateAutoSettingsDto,
  state: UpdateStateDocument,
  installKind: UpdateInstallKind,
  capability: UpdateManagerCapability,
): UpdateAutoStatusDto {
  return {
    settings,
    installKind,
    capability,
    phase: state.phase,
    trigger: state.trigger,
    current: state.current,
    latest: state.latest,
    target: state.target,
    registryUsed: state.registryUsed,
    registryIsDefault: state.registryIsDefault,
    checkedAt: state.checkedAt,
    finishedAt: state.finishedAt,
    outcome: state.outcomeCode === null ? null : {
      code: state.outcomeCode,
      from: state.outcomeFrom,
      to: state.outcomeTo,
      ...(state.activeSessions === null ? {} : { activeSessions: state.activeSessions }),
      ...(state.rollback === null ? {} : { rollback: state.rollback }),
      ...(state.restoredVersion === null ? {} : { restoredVersion: state.restoredVersion }),
      ...(state.localDshVersion === null ? {} : { localDshVersion: state.localDshVersion }),
      ...(state.requirements.length === 0 ? {} : { requirements: [...state.requirements] }),
      ...(state.message === null ? {} : { message: state.message }),
    },
  }
}
