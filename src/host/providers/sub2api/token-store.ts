import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { dshHomeDir } from '../../common/home.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import type { Sub2ApiProtocol, Sub2ApiResolvedProtocol, Sub2ApiSettingsUpdateDto } from '../../../shared/sub2api-contracts.ts'
import { PROVIDER_NAME } from './types.ts'

export interface Sub2ApiCredentials {
  apiKey: string
  authenticatedAt: number
  /** Selected mode; old rows default to chat, which is what they were using. */
  protocol: Sub2ApiProtocol
  /** Effective native protocol when the selected mode is `auto`. */
  resolvedProtocol: Sub2ApiResolvedProtocol | null
}

export interface Sub2ApiPoolCredentials extends Sub2ApiCredentials {
  baseUrl: string
}

export interface Sub2ApiSettings {
  enabled: boolean
  /** null = every currently listed model; [] = explicitly none. */
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
}

export interface Sub2ApiSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
}

export function parseSub2ApiCredentials(value: unknown): Sub2ApiCredentials {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(PROVIDER_NAME + ' credential payload is invalid.')
  const record = value as Record<string, unknown>
  const apiKey = typeof record.apiKey === 'string' ? record.apiKey.trim() : ''
  if (apiKey === '') throw new Error(PROVIDER_NAME + ' credential contains no API key.')
  return {
    apiKey,
    authenticatedAt: typeof record.authenticatedAt === 'number' && Number.isFinite(record.authenticatedAt)
      ? record.authenticatedAt : Date.now(),
    protocol: normalizeSub2ApiProtocol(record.protocol),
    resolvedProtocol: normalizeSub2ApiResolvedProtocol(record.resolvedProtocol),
  }
}

export function normalizeSub2ApiProtocol(value: unknown): Sub2ApiProtocol {
  return value === 'auto' || value === 'responses' || value === 'chat' || value === 'messages' || value === 'gemini'
    ? value : 'chat'
}

export function normalizeSub2ApiResolvedProtocol(value: unknown): Sub2ApiResolvedProtocol | null {
  return value === 'responses' || value === 'chat' || value === 'messages' || value === 'gemini' ? value : null
}

export function sub2ApiEffectiveProtocol(credentials: Pick<Sub2ApiCredentials, 'protocol' | 'resolvedProtocol'>): Sub2ApiResolvedProtocol {
  return credentials.protocol === 'auto' ? credentials.resolvedProtocol ?? 'chat' : credentials.protocol
}

/** Pool identity is the key AND the deployment it is used against. */
export function sub2ApiCredentialFingerprint(credentials: Sub2ApiPoolCredentials): string {
  return createHash('sha256').update(credentials.apiKey).update('\n').update(credentials.baseUrl).digest('hex')
}

export function defaultSub2ApiSettings(): Sub2ApiSettings {
  return { enabled: true, enabledModelIds: null, contextWindowOverrides: {} }
}

export function parseSub2ApiSettings(value: unknown): Sub2ApiSettings {
  const fallback = defaultSub2ApiSettings()
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fallback
  const record = value as Record<string, unknown>
  const overrides: Record<string, number> = {}
  if (typeof record.contextWindowOverrides === 'object' && record.contextWindowOverrides !== null && !Array.isArray(record.contextWindowOverrides)) {
    for (const [id, raw] of Object.entries(record.contextWindowOverrides as Record<string, unknown>)) {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 && raw <= 10_000_000) overrides[id] = raw
    }
  }
  return {
    enabled: record.enabled !== false,
    enabledModelIds: Array.isArray(record.enabledModelIds)
      ? [...new Set(record.enabledModelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
      : null,
    contextWindowOverrides: overrides,
  }
}

export function mergeSub2ApiSettings(current: Sub2ApiSettings, patch: Sub2ApiSettingsPatch): Sub2ApiSettings {
  return parseSub2ApiSettings({
    ...current,
    ...patch,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
  })
}

export function sub2ApiSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'sub2api-settings.json')
}

let writeSequence = 0
const operations = new Map<string, Promise<void>>()
function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(key)
  const result = (operations.get(resolved) ?? Promise.resolve()).then(operation)
  const settled = result.then(() => undefined, () => undefined)
  operations.set(resolved, settled)
  void settled.then(() => { if (operations.get(resolved) === settled) operations.delete(resolved) })
  return result
}

export class Sub2ApiSettingsStore {
  constructor(private readonly filePath: string = sub2ApiSettingsPath()) {}
  path(): string { return this.filePath }
  async read(): Promise<Sub2ApiSettings> {
    try { return parseSub2ApiSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown) }
    catch { return defaultSub2ApiSettings() }
  }
  async write(settings: Sub2ApiSettings): Promise<void> {
    const normalized = parseSub2ApiSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseSub2ApiSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(PROVIDER_NAME + ' settings write verification failed.')
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  async update(patch: Sub2ApiSettingsPatch | Sub2ApiSettingsUpdateDto): Promise<Sub2ApiSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeSub2ApiSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}
