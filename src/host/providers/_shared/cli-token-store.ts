/**
 * Shared encrypted credential store, atomic JSON model-settings store,
 * schemastery preference registration, and credential parsing helpers for
 * CLI-backed subscription lines (`command-code` and `kimi-code`).
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { dshHomeDir } from '../../common/home.ts'
import { createRegisteredPreferenceStore, type RegisteredPreferenceStore } from '../../common/settings-compat.ts'
import { createPlatformCredentialStore } from '../../infra/storage/platform-token-store.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'

export function storageFilePath(fileName: string): string {
  return path.join(dshHomeDir(), 'storages', fileName)
}

export function optionalCredentialString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${label} credential payload is invalid`)
  return value
}

export function assignOptionalCredentialStrings<T extends object, K extends keyof T>(
  target: T,
  record: Record<string, unknown>,
  keys: readonly K[],
  label: string,
): void {
  for (const key of keys) {
    const parsed = optionalCredentialString(record, String(key), label)
    if (parsed !== undefined) target[key] = parsed as T[K]
  }
}

export function optionalCredentialTimestamp(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} credential timestamp is invalid`)
  }
  return value
}

// Login, quota requests, and adapter streams share per-file migration ordering.
const credentialOperations = new Map<string, Promise<void>>()

/** Encrypted credential store; the plaintext JSON file is only a one-way migration source. */
export class EncryptedFileCredentialStore<TCredentials> {
  private readonly filePath: string
  private readonly service: string
  private readonly label: string
  private readonly parse: (value: unknown) => TCredentials
  private readonly backend: CredentialStore<TCredentials>

  constructor(config: {
    filePath: string
    service: string
    label: string
    parse: (value: unknown) => TCredentials
    backend?: CredentialStore<TCredentials>
  }) {
    this.filePath = config.filePath
    this.service = config.service
    this.label = config.label
    this.parse = config.parse
    this.backend = config.backend ?? createPlatformCredentialStore({
      filePath: config.filePath,
      service: config.service,
      parse: config.parse,
      unsupportedMessage: `${config.label} credential storage requires Windows, macOS, or Linux.`,
    })
  }

  path(): string {
    if (process.platform === 'win32') return `${this.filePath}.dpapi`
    const kind = process.platform === 'darwin' ? 'Keychain' : 'Secret Service'
    const account = createHash('sha256').update(path.resolve(this.filePath)).digest('hex')
    return `${kind}: ${this.service}/${account}`
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.filePath)
    const result = (credentialOperations.get(key) || Promise.resolve()).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    credentialOperations.set(key, settled)
    void settled.then(() => {
      if (credentialOperations.get(key) === settled) credentialOperations.delete(key)
    })
    return result
  }

  private async removeLegacy(): Promise<void> {
    try {
      await fs.unlink(this.filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`${this.label} legacy credential removal failed`)
      }
    }
  }

  private async saveVerified(credentials: TCredentials): Promise<void> {
    await this.backend.save(credentials)
    const restored = await this.backend.load()
    if (!isDeepStrictEqual(restored, credentials)) {
      throw new Error(`${this.label} encrypted credential verification failed`)
    }
    await this.removeLegacy()
  }

  read(): Promise<TCredentials | null> {
    return this.serialize(async () => {
      // A damaged or locked secure store must never fall back to stale plaintext.
      const current = await this.backend.load()
      if (current !== null) {
        await this.removeLegacy()
        return current
      }
      let legacy: string
      try {
        const stats = await fs.lstat(this.filePath)
        if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('Invalid credential file')
        if (process.getuid && stats.uid !== process.getuid()) throw new Error('Invalid credential owner')
        if (process.platform !== 'win32') await fs.chmod(this.filePath, 0o600)
        legacy = await fs.readFile(this.filePath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw new Error(`${this.label} legacy credential read failed`)
      }
      let credentials: TCredentials
      try {
        credentials = this.parse(JSON.parse(legacy) as unknown)
      } catch {
        throw new Error(`${this.label} legacy credential payload is invalid`)
      }
      await this.saveVerified(credentials)
      return credentials
    })
  }

  write(credentials: TCredentials): Promise<void> {
    return this.serialize(() => this.saveVerified(this.parse(credentials)))
  }

  delete(): Promise<void> {
    return this.serialize(async () => {
      // Remove the migration source first so a failed logout cannot resurrect it.
      await this.removeLegacy()
      await this.backend.clear()
    })
  }
}

export interface CliModelSettingsBase<TModel, TEffort extends string> {
  enabled?: boolean
  enabledModelIds: string[]
  catalogModels: TModel[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: TEffort | null
}

export interface CliModelSettingsPatchBase<TEffort extends string> {
  enabled?: boolean
  enabledModelIds?: string[]
  /** `null` deletes one override and falls back to the catalog default. */
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: TEffort | null
}

export interface CliSettingsSpec<
  TModel,
  TEffort extends string,
  TSettings extends CliModelSettingsBase<TModel, TEffort>,
  TPatch extends CliModelSettingsPatchBase<TEffort>,
> {
  readonly defaultEnabledModelIds: readonly string[]
  readonly reasoningEfforts: readonly TEffort[]
  readonly extraSchema: Parameters<typeof z.object>[0]
  readonly defaultExtra: () => Omit<TSettings, keyof CliModelSettingsBase<TModel, TEffort>>
  readonly readExtra: (record: Record<string, unknown>) => Omit<TSettings, keyof CliModelSettingsBase<TModel, TEffort>>
  readonly mergeExtra: (current: TSettings, patch: TPatch) => Omit<TSettings, keyof CliModelSettingsBase<TModel, TEffort>>
}

function defaultCliSettings<
  TModel,
  TEffort extends string,
  TSettings extends CliModelSettingsBase<TModel, TEffort>,
  TPatch extends CliModelSettingsPatchBase<TEffort>,
>(spec: CliSettingsSpec<TModel, TEffort, TSettings, TPatch>): TSettings {
  return {
    enabled: true,
    enabledModelIds: [...spec.defaultEnabledModelIds],
    catalogModels: [],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    ...spec.defaultExtra(),
  } as unknown as TSettings
}

/** Bind model preferences to `settings.register` when available, else to the sibling JSON file. */
export function registerCliPreferenceStore<
  TModel,
  TEffort extends string,
  TSettings extends CliModelSettingsBase<TModel, TEffort>,
  TPatch extends CliModelSettingsPatchBase<TEffort>,
>(
  settings: unknown,
  namespace: string,
  fallbackStore: { read(): Promise<TSettings>; updateSettings(patch: TPatch): Promise<TSettings> },
  spec: CliSettingsSpec<TModel, TEffort, TSettings, TPatch>,
): RegisteredPreferenceStore<TSettings, TPatch> {
  return createRegisteredPreferenceStore({
    settings,
    namespace,
    fallbackStore,
    initialFallback: () => defaultCliSettings(spec),
    schema: z.object({
      enabled: z.boolean().default(true),
      enabledModelIds: z.array(z.string()).default([...spec.defaultEnabledModelIds]),
      contextWindowOverrides: z.dict(z.number()).default({}),
      defaultReasoningEffort: z.union([
        ...spec.reasoningEfforts.map((effort) => z.const(effort)),
        z.const(null),
      ]).default(null),
      ...spec.extraSchema,
    }),
    readStatus: (raw) => {
      const value = raw as Record<string, unknown> & CliModelSettingsBase<TModel, TEffort>
      return {
        enabled: value.enabled !== false,
        enabledModelIds: value.enabledModelIds,
        catalogModels: [],
        contextWindowOverrides: value.contextWindowOverrides,
        defaultReasoningEffort: value.defaultReasoningEffort,
        ...spec.readExtra(value),
      } as unknown as TSettings
    },
    merge: (current, patch) => ({
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled !== false,
      enabledModelIds: patch.enabledModelIds ?? current.enabledModelIds,
      catalogModels: [],
      contextWindowOverrides: patch.contextWindowOverrides
        ? mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides)
        : current.contextWindowOverrides,
      defaultReasoningEffort: patch.defaultReasoningEffort !== undefined
        ? patch.defaultReasoningEffort
        : current.defaultReasoningEffort,
      ...spec.mergeExtra(current, patch),
    }) as unknown as TSettings,
    toScopeUpdate: ({ catalogModels: _ignored, ...rest }) => rest,
  })
}

/** Plain-JSON atomic model settings store used when the settings service is unavailable. */
export class BaseFileModelSettingsStore<
  TModel,
  TEffort extends string,
  TSettings extends CliModelSettingsBase<TModel, TEffort>,
  TPatch extends CliModelSettingsPatchBase<TEffort>,
> {
  private readonly filePath: string
  private readonly spec: CliSettingsSpec<TModel, TEffort, TSettings, TPatch>

  constructor(filePath: string, spec: CliSettingsSpec<TModel, TEffort, TSettings, TPatch>) {
    this.filePath = filePath
    this.spec = spec
  }

  path(): string {
    return this.filePath
  }

  async read(): Promise<TSettings> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      if (typeof parsed === 'object' && parsed !== null) {
        const record = parsed as Record<string, unknown>
        const effort = record.defaultReasoningEffort
        return {
          enabled: record.enabled !== false,
          enabledModelIds: Array.isArray(record.enabledModelIds)
            ? record.enabledModelIds.filter((id): id is string => typeof id === 'string')
            : [...this.spec.defaultEnabledModelIds],
          catalogModels: Array.isArray(record.catalogModels) ? (record.catalogModels as TModel[]) : [],
          contextWindowOverrides: typeof record.contextWindowOverrides === 'object' && record.contextWindowOverrides !== null
            ? (record.contextWindowOverrides as Record<string, number>)
            : {},
          defaultReasoningEffort: typeof effort === 'string' && (this.spec.reasoningEfforts as readonly string[]).includes(effort)
            ? (effort as TEffort)
            : null,
          ...this.spec.readExtra(record),
        } as TSettings
      }
    } catch {
      // Missing or unreadable settings fall back to shipped defaults.
    }
    return defaultCliSettings(this.spec)
  }

  async write(settings: TSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp.${Date.now()}`
    await fs.writeFile(tmp, JSON.stringify(settings, null, 2), 'utf8')
    await fs.rename(tmp, this.filePath)
  }

  async updateSettings(patch: TPatch): Promise<TSettings> {
    const current = await this.read()
    const next: TSettings = {
      ...current,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.enabledModelIds !== undefined ? { enabledModelIds: patch.enabledModelIds } : {}),
      ...(patch.contextWindowOverrides !== undefined
        ? { contextWindowOverrides: mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides) }
        : {}),
      ...(patch.defaultReasoningEffort !== undefined
        ? { defaultReasoningEffort: patch.defaultReasoningEffort }
        : {}),
      ...this.spec.mergeExtra(current, patch),
    }
    await this.write(next)
    return next
  }

  async setCatalogModels(
    catalogModels: TModel[],
    options?: { enabledModelIds?: string[] },
  ): Promise<TSettings> {
    const current = await this.read()
    const next: TSettings = {
      ...current,
      enabledModelIds: options?.enabledModelIds ?? current.enabledModelIds,
      catalogModels,
    }
    await this.write(next)
    return next
  }
}
