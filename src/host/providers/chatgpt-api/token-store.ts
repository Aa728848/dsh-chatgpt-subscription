import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dshHomeDir } from '../../common/home.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  CHATGPT_API_DEFAULT_BASE_URL,
  isChatGptApiCacheTtl,
  isChatGptApiReasoningEffort,
  isChatGptApiReasoningSummary,
  isChatGptApiVerbosity,
  normalizeChatGptApiBaseUrl,
  type ChatGptApiCacheTtl,
  type ChatGptApiReasoningEffort,
  type ChatGptApiReasoningSummary,
  type ChatGptApiVerbosity,
} from '../../../shared/chatgpt-api-contracts.ts'

export interface ChatGptApiSettings {
  enabled: boolean
  /** Normalized endpoint; always a valid http(s) origin with an optional path prefix. */
  baseUrl: string
  /** null = every live model; [] = explicitly none. */
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: ChatGptApiReasoningEffort | null
  /** null disables reasoning summaries; auto lets the model choose the detail. */
  reasoningSummary: ChatGptApiReasoningSummary | null
  /** null leaves text.verbosity at the model default. */
  verbosity: ChatGptApiVerbosity | null
  /** Sends service_tier=priority when the account has priority access. */
  fastMode: boolean
  serverCompaction: boolean
  /** auto leaves the model default; 30m/12h use prompt_cache_options on 5.6+, 24h uses retention on older models. */
  cacheTtl: ChatGptApiCacheTtl
}

export interface ChatGptApiSettingsPatch {
  enabled?: boolean
  baseUrl?: string | null
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: ChatGptApiReasoningEffort | null
  reasoningSummary?: ChatGptApiReasoningSummary | null
  verbosity?: ChatGptApiVerbosity | null
  fastMode?: boolean
  serverCompaction?: boolean
  cacheTtl?: ChatGptApiCacheTtl
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function chatGptApiSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'chatgpt-api-settings.json')
}

export function defaultChatGptApiSettings(): ChatGptApiSettings {
  return {
    enabled: true,
    baseUrl: CHATGPT_API_DEFAULT_BASE_URL,
    enabledModelIds: null,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    reasoningSummary: 'auto',
    verbosity: null,
    fastMode: false,
    serverCompaction: true,
    cacheTtl: 'auto',
  }
}

export function parseChatGptApiSettings(value: unknown): ChatGptApiSettings {
  const fallback = defaultChatGptApiSettings()
  if (!isRecord(value)) return fallback
  const overrides: Record<string, number> = {}
  if (isRecord(value.contextWindowOverrides)) {
    for (const [id, raw] of Object.entries(value.contextWindowOverrides)) {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 && raw <= 10_000_000) overrides[id] = raw
    }
  }
  const baseUrl = normalizeChatGptApiBaseUrl(value.baseUrl)
  return {
    enabled: value.enabled !== false,
    baseUrl: baseUrl.ok ? baseUrl.value : fallback.baseUrl,
    enabledModelIds: Array.isArray(value.enabledModelIds)
      ? [...new Set(value.enabledModelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
      : null,
    contextWindowOverrides: overrides,
    defaultReasoningEffort: isChatGptApiReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    reasoningSummary: value.reasoningSummary === null
      ? null
      : isChatGptApiReasoningSummary(value.reasoningSummary) ? value.reasoningSummary : fallback.reasoningSummary,
    verbosity: isChatGptApiVerbosity(value.verbosity) ? value.verbosity : null,
    fastMode: value.fastMode === true,
    serverCompaction: value.serverCompaction !== false,
    cacheTtl: isChatGptApiCacheTtl(value.cacheTtl) ? value.cacheTtl : fallback.cacheTtl,
  }
}

export function mergeChatGptApiSettings(current: ChatGptApiSettings, patch: ChatGptApiSettingsPatch): ChatGptApiSettings {
  return parseChatGptApiSettings({
    ...current,
    ...patch,
    baseUrl: patch.baseUrl === undefined ? current.baseUrl : patch.baseUrl === null ? CHATGPT_API_DEFAULT_BASE_URL : patch.baseUrl,
    contextWindowOverrides: patch.contextWindowOverrides === undefined
      ? current.contextWindowOverrides
      : mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides),
    enabledModelIds: patch.enabledModelIds === undefined ? current.enabledModelIds : patch.enabledModelIds,
    defaultReasoningEffort: patch.defaultReasoningEffort === undefined ? current.defaultReasoningEffort : patch.defaultReasoningEffort,
    reasoningSummary: patch.reasoningSummary === undefined ? current.reasoningSummary : patch.reasoningSummary,
    verbosity: patch.verbosity === undefined ? current.verbosity : patch.verbosity,
    cacheTtl: patch.cacheTtl === undefined ? current.cacheTtl : patch.cacheTtl,
  })
}

let writeSequence = 0
export class ChatGptApiSettingsStore {
  constructor(private readonly filePath: string = chatGptApiSettingsPath()) {}
  path(): string { return this.filePath }
  async read(): Promise<ChatGptApiSettings> {
    try { return parseChatGptApiSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown) }
    catch { return defaultChatGptApiSettings() }
  }
  async write(settings: ChatGptApiSettings): Promise<void> {
    const normalized = parseChatGptApiSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const temporary = this.filePath + '.tmp.' + process.pid + '.' + writeSequence
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, this.filePath)
      const restored = parseChatGptApiSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
      if (!isDeepStrictEqual(restored, normalized)) throw new Error('ChatGPT API settings write verification failed.')
    } finally {
      await fs.unlink(temporary).catch(() => undefined)
    }
  }
  async update(patch: ChatGptApiSettingsPatch): Promise<ChatGptApiSettings> {
    const next = mergeChatGptApiSettings(await this.read(), patch)
    await this.write(next)
    return next
  }
}
