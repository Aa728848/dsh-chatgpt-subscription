/**
 * Shared credential field parsers, adopt-discriminator helpers, preference schema base,
 * and verified JSON settings store for regional CLI/OAuth lines
 * (`glm-coding-plan`, `step-code`, and `qoder`).
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { dshHomeDir } from '../../common/home.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  mergeContextWindowOverrides,
  type ContextWindowOverridePatch,
} from '../../common/context-window-overrides.ts'
import {
  serializePathOperation,
  writeAtomicPrivateFile,
} from '../../infra/storage/platform-token-store.ts'

export function storageFilePath(filename: string): string {
  return path.join(dshHomeDir(), 'storages', filename)
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Accept `undefined`/`null` as absent, preserve empty strings, and throw on non-string values. */
export function optionalTypedString(
  record: Record<string, unknown>,
  key: string,
  invalidMessage: (key: string) => string,
): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(invalidMessage(key))
  return value
}

/** Check persisted adopt discriminators on the credential record itself so the read-only guard survives restarts. */
export function isAdoptedSnapshot(value: Record<string, unknown>, source: string): boolean {
  return value.adopted === true && value.source === source
}

export function attachAdoptMetadata<TSource extends string>(
  target: { adopted?: true; source?: TSource; sourcePath?: string },
  source: TSource,
  sourcePath: string | undefined,
): void {
  target.adopted = true
  target.source = source
  if (sourcePath !== undefined) target.sourcePath = sourcePath
}

/** Floor positive finite context-window overrides and drop invalid entries from hand-edited files. */
export function parseFlooredPositiveOverrides(value: unknown): Record<string, number> {
  const overrides: Record<string, number> = {}
  if (!isRecord(value)) return overrides
  for (const [modelId, raw] of Object.entries(value)) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      overrides[modelId] = Math.floor(raw)
    }
  }
  return overrides
}

export interface RegionalModelSettingsBase<TEffort extends string> {
  enabled?: boolean
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: TEffort | null
  selectedAccountId: string | null
}

export interface RegionalSettingsPatchBase<TEffort extends string> {
  enabled?: boolean
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: TEffort | null
  selectedAccountId?: string | null
}

export interface RegionalPreferenceStore<TSettings, TPatch> {
  /** Await initial async file hydration before making startup decisions off `status()`. */
  ready(): Promise<void>
  status(): TSettings
  update(patch: TPatch): Promise<TSettings>
}

export function parseRegionalSettingsBase<TEffort extends string>(
  record: Record<string, unknown>,
  isEffort: (value: unknown) => value is TEffort,
): RegionalModelSettingsBase<TEffort> & { enabled: boolean } {
  return {
    // Only explicit `false` disables a line; missing keys keep factory-enabled state.
    enabled: record.enabled !== false,
    contextWindowOverrides: parseFlooredPositiveOverrides(record.contextWindowOverrides),
    defaultReasoningEffort: isEffort(record.defaultReasoningEffort) ? record.defaultReasoningEffort : null,
    selectedAccountId: nonEmptyString(record.selectedAccountId) ?? null,
  }
}

export function mergeRegionalSettingsBase<TEffort extends string>(
  current: RegionalModelSettingsBase<TEffort>,
  patch: RegionalSettingsPatchBase<TEffort>,
): RegionalModelSettingsBase<TEffort> & { enabled: boolean } {
  return {
    enabled: patch.enabled !== undefined ? patch.enabled : current.enabled !== false,
    contextWindowOverrides: patch.contextWindowOverrides !== undefined
      ? mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides)
      : current.contextWindowOverrides,
    defaultReasoningEffort: patch.defaultReasoningEffort !== undefined
      ? patch.defaultReasoningEffort
      : current.defaultReasoningEffort,
    selectedAccountId: patch.selectedAccountId !== undefined
      ? patch.selectedAccountId
      : current.selectedAccountId ?? null,
  }
}

export function regionalSettingsSchemaBase<TEffort extends string>(efforts: readonly TEffort[]) {
  return {
    enabled: z.boolean().default(true),
    contextWindowOverrides: z.dict(z.number()).default({}),
    defaultReasoningEffort: z.union([...efforts.map((effort) => z.const(effort)), z.const(null)]).default(null),
    selectedAccountId: z.union([z.string(), z.const(null)]).default(null),
  }
}

export interface RegionalModelSettingsStoreConfig<T, TPatch> {
  readonly filePath: string
  readonly parse: (value: unknown) => T
  readonly merge: (current: T, patch: TPatch) => T
  readonly verifyFailedMessage: () => string
  /** Optional document transform before write; defaults to writing the caller's object as-is. */
  readonly prepareWrite?: (settings: T) => T
  /** Optional one-shot migration predicate run inside the per-path queue during `read()`. */
  readonly needsMigration?: (raw: unknown) => boolean
}

/**
 * Atomic JSON settings store with read-back verification, per-path serialization, and optional
 * idempotent migration on read (without self-deadlocking `updateSettings`).
 */
export class RegionalModelSettingsStore<T, TPatch> {
  // Explicit fields instead of parameter properties for Node type-stripping compatibility.
  private readonly filePath: string
  private readonly config: RegionalModelSettingsStoreConfig<T, TPatch>

  constructor(config: RegionalModelSettingsStoreConfig<T, TPatch>) {
    this.filePath = config.filePath
    this.config = config
  }

  path(): string {
    return this.filePath
  }

  private async readRaw(): Promise<unknown> {
    try {
      return JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
    } catch {
      return undefined
    }
  }

  read(): Promise<T> {
    if (this.config.needsMigration === undefined) {
      return this.readRaw().then((raw) => this.config.parse(raw))
    }
    const needsMigration = this.config.needsMigration
    return serializePathOperation(this.filePath, async () => {
      const raw = await this.readRaw()
      const parsed = this.config.parse(raw)
      if (needsMigration(raw)) {
        try {
          await this.write(parsed)
        } catch {
          // A failed migration persist must not break reading; retry idempotently on next load.
        }
      }
      return parsed
    })
  }

  async write(settings: T): Promise<void> {
    const document = this.config.prepareWrite ? this.config.prepareWrite(settings) : settings
    await writeAtomicPrivateFile(this.filePath, JSON.stringify(document, null, 2) + '\n', 0o600)
    const restored = this.config.parse(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    if (!isDeepStrictEqual(restored, document)) {
      throw new Error(this.config.verifyFailedMessage())
    }
  }

  updateSettings(patch: TPatch): Promise<T> {
    return serializePathOperation(this.filePath, async () => {
      // Use readRaw() inside the queue so a migrating read() cannot deadlock on the same path lock.
      const next = this.config.merge(this.config.parse(await this.readRaw()), patch)
      await this.write(next)
      return next
    })
  }
}
