/**
 * This line's atomically written preferences. Sign-in, catalogue, and conversation state
 * belong to the official process, server, and harness respectively; this file stores only
 * user choices, with a version marker that distinguishes schema changes.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import type {
  AntigravityAcpNativeToolPolicy,
  AntigravityAcpPermissionPolicy,
} from '../../../shared/antigravity-acp-contracts.ts'
import { STREAM_IDLE_TIMEOUT_MS } from '../../common/idle-watchdog.ts'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'

/** Schema version of the settings document this module writes. */
export const SETTINGS_VERSION = 1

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
   * `allow` records the call and keeps the turn alive, but the call bypasses DSH
   * permissions. `cancel` rejects that one call at the ACP permission boundary
   * and keeps the turn alive, so the agent can switch to a DSH bridge tool.
   */
  nativeToolPolicy: AntigravityAcpNativeToolPolicy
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

/** The defaults a fresh install starts from. */
export function defaultAntigravityAcpSettings(): AntigravityAcpSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    defaultReasoningEffort: null,
    // Allow by default. ACP cannot unload the agent's built-in tools, and a line
    // whose default answers "cancelled" to every request is a line where a
    // multi-step task never finishes - the user sees the model describe what it
    // would do and stop. The setting still exists for anyone who wants the strict
    // answer; the default now matches what the line is actually useful for.
    permissionPolicy: 'allow',
    // Strict by default: a native tool would run inside the official agent,
    // outside DSH's permission presets. A user who accepts that trade-off can
    // opt in explicitly; permission is never granted by default.
    nativeToolPolicy: 'cancel',
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    binaryPath: null,
  }
}

/**
 * Parse one stored document. A field that is present but of the wrong type is treated as absent rather
 * than as its zero value: a corrupt `enabledModelIds` must not become "every model off", and a corrupt
 * policy field falls back to that policy's own default instead of to whichever value a `=== 'x' ? … :
 * …` happens to have in the negative branch.
 */
export function parseAntigravityAcpSettings(value: unknown): AntigravityAcpSettings {
  const defaults = defaultAntigravityAcpSettings()
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return defaults
  const record = value as Record<string, unknown>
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
    // An explicit "reject" is kept; anything unreadable falls back to the default,
    // which is "allow". Written this way round on purpose: the negative branch of
    // a truthiness test is what a future rename silently inherits.
    permissionPolicy: record.permissionPolicy === 'reject' ? 'reject' : 'allow',
    // A corrupt or absent value falls back to the strict mode: native tools run
    // outside DSH's permission model, so permission must be explicit, not assumed.
    nativeToolPolicy: record.nativeToolPolicy === 'allow' ? 'allow' : 'cancel',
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
    this.loading = this.load().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  private async load(): Promise<AntigravityAcpSettings> {
    try {
      const content = await fs.readFile(this.filePath, 'utf8')
      this.cached = parseAntigravityAcpSettings(JSON.parse(content))
    } catch {
      // No document yet, or one that cannot be parsed: the defaults are the
      // honest empty state, and the next write replaces the file wholesale.
      this.cached = defaultAntigravityAcpSettings()
    }
    return this.cached
  }

  /** Replace the whole document. */
  async write(settings: AntigravityAcpSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`
    const body = JSON.stringify({ version: SETTINGS_VERSION, ...settings }, null, 2)
    await fs.writeFile(temp, body, 'utf8')
    await fs.rename(temp, this.filePath)
    this.cached = settings
  }

  /** Apply one patch, keeping every field the patch does not name. */
  async update(patch: Partial<AntigravityAcpSettings>): Promise<AntigravityAcpSettings> {
    const current = await this.read()
    const next: AntigravityAcpSettings = {
      ...current,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.enabledModelIds === undefined ? {} : { enabledModelIds: patch.enabledModelIds }),
      ...(patch.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: patch.defaultReasoningEffort }),
      ...(patch.permissionPolicy === undefined ? {} : { permissionPolicy: patch.permissionPolicy }),
      ...(patch.nativeToolPolicy === undefined ? {} : { nativeToolPolicy: patch.nativeToolPolicy }),
      ...(patch.streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs: patch.streamIdleTimeoutMs }),
      ...(patch.binaryPath === undefined ? {} : { binaryPath: patch.binaryPath }),
      ...(patch.lastTurnAt === undefined ? {} : { lastTurnAt: patch.lastTurnAt }),
    }
    await this.write(next)
    return next
  }
}
