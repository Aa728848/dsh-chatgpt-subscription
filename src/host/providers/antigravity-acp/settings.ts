/**
 * This line's atomically written preferences. Sign-in, catalogue, and conversation state
 * belong to the official process, server, and harness respectively; this file stores only
 * user choices, with a version marker that distinguishes schema changes.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dshHomeDir } from '../../common/home.ts'
import { asRecord } from '../../common/json-utils.ts'
import { serializePathOperation, writeAtomicPrivateFile } from '../../infra/storage/platform-token-store.ts'
import type {
  AntigravityAcpNativeToolPolicy,
  AntigravityAcpPermissionPolicy,
} from '../../../shared/antigravity-acp-contracts.ts'
import { STREAM_IDLE_TIMEOUT_MS } from '../../common/idle-watchdog.ts'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'

/** Schema version of the settings document this module writes. */
export const SETTINGS_VERSION = 2

const TOOL_DEFAULTS = { permissionPolicy: 'allow', nativeToolPolicy: 'allow', autoMode: true } as const

/** Everything this line stores about itself. */
export interface AntigravityAcpSettings {
  /** Whether the line serves requests at all. */
  enabled: boolean
  /** Model ids to offer; `null` means no filter. */
  enabledModelIds: string[] | null
  /** Thinking level new turns start at; `null` keeps the server's default. */
  defaultReasoningEffort: string | null
  /** How the agent's permission requests are answered. */
  permissionPolicy: AntigravityAcpPermissionPolicy
  /**
   * What happens when the agent uses one of its own tools instead of the bridge.
   *
   * `allow` lets the permission policy decide. `cancel` rejects that request,
   * not the whole turn. Native execution is outside DSH permissions.
   */
  nativeToolPolicy: AntigravityAcpNativeToolPolicy
  autoMode: boolean
  /** Idle deadline for one DSH consumer; a timeout leaves the native prompt running for retry. */
  streamIdleTimeoutMs: number
  /** Absolute executable path, or `null` for automatic resolution. */
  binaryPath: string | null
  /** Unix milliseconds of the last completed turn, if any. */
  lastTurnAt?: number
}

/** Where the settings document lives. */
export function antigravityAcpSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'antigravity-acp-settings.json')
}

export function allowsNativeTools(settings: AntigravityAcpSettings): boolean {
  return settings.enabled && settings.nativeToolPolicy === 'allow' && settings.permissionPolicy === 'allow'
}

/** The defaults a fresh install starts from. */
export function defaultAntigravityAcpSettings(): AntigravityAcpSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    defaultReasoningEffort: null,
    ...TOOL_DEFAULTS,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    binaryPath: null,
  }
}

/** Missing preferences inherit defaults. Invalid persisted values must not grant permissions. */
export function parseAntigravityAcpSettings(value: unknown): AntigravityAcpSettings {
  const defaults = defaultAntigravityAcpSettings()
  const record = asRecord(value)
  if (!record) return { ...defaults, permissionPolicy: 'reject', nativeToolPolicy: 'cancel', autoMode: false }
  const enabledModelIds = record.enabledModelIds === null
    ? null
    : Array.isArray(record.enabledModelIds)
      ? record.enabledModelIds.filter((id): id is string => typeof id === 'string')
      : defaults.enabledModelIds
  return {
    // An absent field has the same meaning as a missing document. A present
    // but unreadable flag stays OFF: corruption must not switch a line on.
    enabled: typeof record.enabled === 'boolean'
      ? record.enabled
      : record.enabled === undefined ? defaults.enabled : false,
    enabledModelIds,
    defaultReasoningEffort: typeof record.defaultReasoningEffort === 'string'
      ? record.defaultReasoningEffort
      : null,
    permissionPolicy: record.permissionPolicy === undefined ? defaults.permissionPolicy
      : record.permissionPolicy === 'allow' ? 'allow' : 'reject',
    nativeToolPolicy: record.nativeToolPolicy === undefined ? defaults.nativeToolPolicy
      : record.nativeToolPolicy === 'allow' ? 'allow' : 'cancel',
    autoMode: record.autoMode === undefined ? defaults.autoMode : record.autoMode === true,
    streamIdleTimeoutMs: typeof record.streamIdleTimeoutMs === 'number'
      && Number.isSafeInteger(record.streamIdleTimeoutMs) && record.streamIdleTimeoutMs > 0
      && record.streamIdleTimeoutMs <= MAX_TIMER_DELAY_MS
      ? record.streamIdleTimeoutMs
      : defaults.streamIdleTimeoutMs,
    binaryPath: typeof record.binaryPath === 'string' && record.binaryPath !== '' ? record.binaryPath : null,
    ...(typeof record.lastTurnAt === 'number' && Number.isFinite(record.lastTurnAt)
      ? { lastTurnAt: record.lastTurnAt }
      : {}),
  }
}

function shouldMigrateTools(record: Record<string, unknown>, parsed: AntigravityAcpSettings): boolean {
  if (record.version !== 1 && record.version !== undefined) return false
  if (record.version === undefined && !Object.keys(TOOL_DEFAULTS).some(key => Object.hasOwn(record, key))) return false
  // Never grant permissions by normalizing a malformed legacy document.
  return Object.entries(parsed).every(([key, value]) => record[key] === undefined || isDeepStrictEqual(record[key], value))
}

/** The same settings document, mirrored in one process's memory. */
export class AntigravityAcpSettingsStore {
  private cached: AntigravityAcpSettings | null = null
  private loading: Promise<AntigravityAcpSettings> | null = null

  constructor(private readonly filePath = antigravityAcpSettingsPath()) {}

  /** Absolute path of the backing file, for the status card. */
  path(): string {
    return this.filePath
  }

  /** The last read value without touching disk. */
  status(): AntigravityAcpSettings {
    return this.cached ?? defaultAntigravityAcpSettings()
  }

  /** Read the document, caching the result until the next write. */
  async read(): Promise<AntigravityAcpSettings> {
    if (this.cached !== null) return this.cached
    if (this.loading !== null) return this.loading
    this.loading = serializePathOperation(this.filePath, () => this.load()).finally(() => {
      this.loading = null
    })
    return this.loading
  }

  /** Caller owns the path lock. Apply an explicit patch after migration in the same atomic write. */
  private async load(patch?: Partial<AntigravityAcpSettings>): Promise<AntigravityAcpSettings> {
    let record: Record<string, unknown> | undefined
    let current: AntigravityAcpSettings
    try {
      const content = await fs.readFile(this.filePath, 'utf8')
      record = asRecord(JSON.parse(content))
      current = parseAntigravityAcpSettings(record)
    } catch (error) {
      // Only a missing file is a fresh install. A read or parse failure is not consent.
      current = asRecord(error)?.code === 'ENOENT' ? defaultAntigravityAcpSettings() : parseAntigravityAcpSettings(null)
    }
    const migrate = record && shouldMigrateTools(record, current)
    if (migrate || patch) {
      const changes = Object.fromEntries(Object.entries(patch ?? {}).filter(([, value]) => value !== undefined))
      const next = parseAntigravityAcpSettings({ ...current, ...(migrate ? TOOL_DEFAULTS : {}), ...changes })
      try {
        await this.save(next, record)
        return next
      } catch (error) {
        if (patch) throw error
        // A read-only profile keeps its previous policy until migration can be committed.
      }
    }
    this.cached = current
    return current
  }

  private async save(settings: AntigravityAcpSettings, record?: Record<string, unknown>): Promise<void> {
    const body = JSON.stringify({ ...record, ...settings, version: SETTINGS_VERSION }, null, 2)
    await writeAtomicPrivateFile(this.filePath, body)
    this.cached = settings
  }

  write(settings: AntigravityAcpSettings): Promise<void> {
    return serializePathOperation(this.filePath, () => this.save(settings))
  }

  /** Concurrent Auto and permission changes must not undo each other. */
  update(patch: Partial<AntigravityAcpSettings>): Promise<AntigravityAcpSettings> {
    return serializePathOperation(this.filePath, () => this.load(patch))
  }
}
