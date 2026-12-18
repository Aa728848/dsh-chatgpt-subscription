import path from 'node:path'
import { isRecord } from '../../common/json-utils.ts'
import { dshHomeDir } from '../../common/home.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  VerifiedJsonSettingsStore,
  parseNullableModelIdList,
  parsePositiveContextOverrides,
} from '../../infra/storage/platform-token-store.ts'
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
  reasoningSummary: ChatGptApiReasoningSummary | null
  verbosity: ChatGptApiVerbosity | null
  fastMode: boolean
  serverCompaction: boolean
  cacheTtl: ChatGptApiCacheTtl
  videoRead: boolean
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
  videoRead?: boolean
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
    videoRead: true,
  }
}

export function parseChatGptApiSettings(value: unknown): ChatGptApiSettings {
  const fallback = defaultChatGptApiSettings()
  if (!isRecord(value)) return fallback
  const baseUrl = normalizeChatGptApiBaseUrl(value.baseUrl)
  return {
    enabled: value.enabled !== false,
    baseUrl: baseUrl.ok ? baseUrl.value : fallback.baseUrl,
    enabledModelIds: parseNullableModelIdList(value.enabledModelIds),
    contextWindowOverrides: parsePositiveContextOverrides(value.contextWindowOverrides, 10_000_000),
    defaultReasoningEffort: isChatGptApiReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
    reasoningSummary: value.reasoningSummary === null
      ? null
      : isChatGptApiReasoningSummary(value.reasoningSummary) ? value.reasoningSummary : fallback.reasoningSummary,
    verbosity: isChatGptApiVerbosity(value.verbosity) ? value.verbosity : null,
    fastMode: value.fastMode === true,
    serverCompaction: value.serverCompaction !== false,
    cacheTtl: isChatGptApiCacheTtl(value.cacheTtl) ? value.cacheTtl : fallback.cacheTtl,
    videoRead: value.videoRead !== false,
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
    videoRead: patch.videoRead === undefined ? current.videoRead : patch.videoRead,
  })
}

export class ChatGptApiSettingsStore extends VerifiedJsonSettingsStore<ChatGptApiSettings, ChatGptApiSettingsPatch> {
  constructor(filePath: string = chatGptApiSettingsPath()) {
    super({
      filePath,
      defaults: defaultChatGptApiSettings,
      parse: parseChatGptApiSettings,
      merge: mergeChatGptApiSettings,
      verifyFailedMessage: () => 'ChatGPT API settings write verification failed.',
    })
  }
  update(patch: ChatGptApiSettingsPatch): Promise<ChatGptApiSettings> { return this.updateSerialized(patch) }
}
