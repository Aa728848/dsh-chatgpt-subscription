import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import type { AwsQuickAccountProvider, AwsQuickDeliveryDto, AwsQuickEffort, AwsQuickMode, AwsQuickToolTransport, AwsQuickUsageDto } from '../../../shared/aws-quick-contracts.ts'
import { AWS_QUICK_EFFORTS, AWS_QUICK_MODES } from '../../../shared/aws-quick-contracts.ts'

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
  lastUsage?: AwsQuickUsageDto
  lastDelivery?: AwsQuickDeliveryDto
}
export function awsQuickSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'aws-quick-settings.json')
}
export function defaultAwsQuickSettings(): AwsQuickSettings {
  return { enabled: true, enabledModelIds: null, binaryPath: null, accountProvider: 'social', region: null, defaultMode: 'balanced', defaultReasoningEffort: null, cloudAttachments: true, maxConcurrentTurns: 4, toolTransport: process.env.DSH_AWS_QUICK_TOOL_TRANSPORT === 'connector' ? 'connector' : 'virtual' }
}
export function parseAwsQuickSettings(value: unknown): AwsQuickSettings {
  const defaults = defaultAwsQuickSettings()
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return defaults
  const r = value as Record<string, unknown>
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
    ...(typeof r.lastTurnAt === 'number' && Number.isFinite(r.lastTurnAt) ? { lastTurnAt: r.lastTurnAt } : {}),
    ...(validUsage(r.lastUsage) ? { lastUsage: validUsage(r.lastUsage)! } : {}),
    ...(validDelivery(r.lastDelivery) ? { lastDelivery: validDelivery(r.lastDelivery)! } : {}),
  }
}
function finite(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined }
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
  async update(patch: Partial<AwsQuickSettings>): Promise<AwsQuickSettings> {
    const next = { ...(await this.read()), ...patch }
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`
    await fs.writeFile(temp, JSON.stringify({ version: SETTINGS_VERSION, ...next }, null, 2), 'utf8')
    await fs.rename(temp, this.filePath)
    this.cached = next
    return next
  }
}
