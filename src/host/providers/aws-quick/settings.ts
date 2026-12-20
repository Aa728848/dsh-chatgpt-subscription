import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import type { AwsQuickAccountProvider, AwsQuickDeliveryDto, AwsQuickEffort, AwsQuickMode, AwsQuickToolTransport, AwsQuickUsageDto } from '../../../shared/aws-quick-contracts.ts'
import { AWS_QUICK_EFFORTS, AWS_QUICK_MODES } from '../../../shared/aws-quick-contracts.ts'
import { isQuickContextWindow, type QuickObservedContextWindows } from './types.ts'

export const SETTINGS_VERSION = 1
export interface AwsQuickSettings {
  enabled: boolean
  enabledModelIds: string[] | null
  binaryPath: string | null
  accountProvider: AwsQuickAccountProvider
  region: string | null
  defaultMode: AwsQuickMode
  defaultReasoningEffort: AwsQuickEffort | null
  lastTurnAt?: number
  cloudAttachments: boolean
  maxConcurrentTurns: number
  toolTransport: AwsQuickToolTransport
  /** Capacity last reported by Quick for each logical mode; absent modes keep the conservative fallback. */
  observedContextWindows: QuickObservedContextWindows
  lastUsage?: AwsQuickUsageDto
  lastDelivery?: AwsQuickDeliveryDto
}
export function awsQuickSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'aws-quick-settings.json')
}
export function defaultAwsQuickSettings(): AwsQuickSettings {
  return { enabled: true, enabledModelIds: null, binaryPath: null, accountProvider: 'social', region: null, defaultMode: 'balanced', defaultReasoningEffort: null, cloudAttachments: true, maxConcurrentTurns: 4, toolTransport: process.env.DSH_AWS_QUICK_TOOL_TRANSPORT === 'connector' ? 'connector' : 'virtual', observedContextWindows: {} }
}
export function parseAwsQuickSettings(value: unknown): AwsQuickSettings {
  const defaults = defaultAwsQuickSettings()
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return defaults
  const r = value as Record<string, unknown>
  const lastUsage = validUsage(r.lastUsage)
  const observedContextWindows = validObservedContextWindows(r.observedContextWindows)
  const legacyMode = modeOfUsageModel(lastUsage?.model)
  // Older files only retained the last turn's telemetry. Adopt its window for that mode without inventing values for the others.
  if (lastUsage && legacyMode && observedContextWindows[legacyMode] === undefined && isQuickContextWindow(lastUsage.contextWindow)) {
    observedContextWindows[legacyMode] = {
      contextWindow: lastUsage.contextWindow,
      observedAt: lastUsage.recordedAt,
      ...(lastUsage.resolvedModelId ? { resolvedModelId: lastUsage.resolvedModelId } : {}),
    }
  }
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : r.enabled === undefined ? defaults.enabled : false,
    enabledModelIds: r.enabledModelIds === null ? null : Array.isArray(r.enabledModelIds) ? r.enabledModelIds.filter((x): x is string => typeof x === 'string') : null,
    binaryPath: typeof r.binaryPath === 'string' && r.binaryPath.trim() ? r.binaryPath : null,
    accountProvider: r.accountProvider === 'enterprise' ? 'enterprise' : 'social',
    region: typeof r.region === 'string' && r.region.trim() ? r.region.trim() : null,
    defaultMode: AWS_QUICK_MODES.includes(r.defaultMode as AwsQuickMode) ? r.defaultMode as AwsQuickMode : defaults.defaultMode,
    defaultReasoningEffort: AWS_QUICK_EFFORTS.includes(r.defaultReasoningEffort as AwsQuickEffort) ? r.defaultReasoningEffort as AwsQuickEffort : null,
    cloudAttachments: r.cloudAttachments !== false,
    maxConcurrentTurns: typeof r.maxConcurrentTurns === 'number' && Number.isSafeInteger(r.maxConcurrentTurns) && r.maxConcurrentTurns >= 1 && r.maxConcurrentTurns <= 32 ? r.maxConcurrentTurns : defaults.maxConcurrentTurns,
    toolTransport: r.toolTransport === 'connector' || r.toolTransport === 'virtual' ? r.toolTransport : defaults.toolTransport,
    observedContextWindows,
    ...(typeof r.lastTurnAt === 'number' && Number.isFinite(r.lastTurnAt) ? { lastTurnAt: r.lastTurnAt } : {}),
    ...(lastUsage ? { lastUsage } : {}),
    ...(validDelivery(r.lastDelivery) ? { lastDelivery: validDelivery(r.lastDelivery)! } : {}),
  }
}
function finite(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined }
function modeOfUsageModel(value: unknown): AwsQuickMode | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase().replace(/^quick-/, '')
  return AWS_QUICK_MODES.find((mode) => mode === normalized)
}
function validObservedContextWindows(value: unknown): QuickObservedContextWindows {
  const out: QuickObservedContextWindows = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  const r = value as Record<string, unknown>
  for (const mode of AWS_QUICK_MODES) {
    const raw = r[mode]
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    const contextWindow = entry.contextWindow
    const observedAt = finite(entry.observedAt)
    if (!isQuickContextWindow(contextWindow) || observedAt === undefined) continue
    const resolvedModelId = typeof entry.resolvedModelId === 'string' && entry.resolvedModelId.trim()
      ? entry.resolvedModelId.trim().slice(0, 240) : undefined
    out[mode] = { contextWindow, observedAt, ...(resolvedModelId ? { resolvedModelId } : {}) }
  }
  return out
}
function validUsage(value: unknown): AwsQuickUsageDto | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const r = value as Record<string, unknown>; const inputTokens = finite(r.inputTokens); const outputTokens = finite(r.outputTokens); const recordedAt = finite(r.recordedAt)
  if (inputTokens === undefined || outputTokens === undefined || recordedAt === undefined) return undefined
  const optional = (key: string) => { const found = finite(r[key]); return found === undefined ? {} : { [key]: found } }
  return { inputTokens, outputTokens, recordedAt, ...optional('cacheReadTokens'), ...optional('cacheWriteTokens'), ...optional('costUsd'), ...optional('contextWindow'), ...(typeof r.model === 'string' && r.model ? { model: r.model.slice(0, 120) } : {}), ...(typeof r.resolvedModelId === 'string' && r.resolvedModelId ? { resolvedModelId: r.resolvedModelId.slice(0, 240) } : {}) }
}
function validDelivery(value: unknown): AwsQuickDeliveryDto | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const r = value as Record<string, unknown>; const recordedAt = finite(r.recordedAt)
  if (recordedAt === undefined || !['inline', 'uploaded', 'trimmed', 'rejected'].includes(String(r.mode))) return undefined
  return { mode: r.mode as AwsQuickDeliveryDto['mode'], recordedAt, ...(typeof r.detail === 'string' && r.detail ? { detail: r.detail.slice(0, 300) } : {}) }
}

export class AwsQuickSettingsStore {
  private cached: AwsQuickSettings | null = null
  private loading: Promise<AwsQuickSettings> | null = null
  private writeTail: Promise<void> = Promise.resolve()
  constructor(private readonly filePath = awsQuickSettingsPath()) {}
  async read(): Promise<AwsQuickSettings> {
    if (this.cached) return this.cached
    if (this.loading) return this.loading
    this.loading = fs.readFile(this.filePath, 'utf8')
      .then((body) => parseAwsQuickSettings(JSON.parse(body)))
      .catch(() => defaultAwsQuickSettings())
      .then((value) => { this.cached = value; return value })
      .finally(() => { this.loading = null })
    return this.loading
  }
  /** Serialize read-modify-write so concurrent usage observations for different modes cannot overwrite each other. */
  private async persistChange<T>(change: (current: AwsQuickSettings) => Promise<{ next: AwsQuickSettings; result: T }>): Promise<T> {
    const previous = this.writeTail
    let release!: () => void
    this.writeTail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      const { next, result } = await change(await this.read())
      await fs.mkdir(path.dirname(this.filePath), { recursive: true })
      const temp = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
      await fs.writeFile(temp, JSON.stringify({ version: SETTINGS_VERSION, ...next }, null, 2), 'utf8')
      await fs.rename(temp, this.filePath)
      this.cached = next
      return result
    } finally {
      release()
    }
  }
  async update(patch: Partial<AwsQuickSettings>): Promise<AwsQuickSettings> {
    return this.persistChange(async (current) => {
      const next = { ...current, ...patch }
      return { next, result: next }
    })
  }
  /** Persist upstream telemetry and adopt a reported capacity only for the mode that actually requested it. */
  async recordUsage(mode: AwsQuickMode, diagnostic: AwsQuickUsageDto): Promise<AwsQuickSettings> {
    return this.persistChange(async (current) => {
      const usage = validUsage(diagnostic)
      if (!usage) return { next: current, result: current }
      const observedContextWindows = isQuickContextWindow(usage.contextWindow)
        ? {
            ...current.observedContextWindows,
            [mode]: {
              contextWindow: usage.contextWindow,
              observedAt: usage.recordedAt,
              ...(usage.resolvedModelId ? { resolvedModelId: usage.resolvedModelId } : {}),
            },
          }
        : current.observedContextWindows
      const next = { ...current, lastUsage: usage, observedContextWindows }
      return { next, result: next }
    })
  }
}
