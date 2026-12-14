import { isRecord } from '../../common/json-utils.ts'
import { openAiGptContextWindow } from '../../common/openai-gpt-defaults.ts'
import {
  CHATGPT_API_REASONING_EFFORTS,
  isChatGptApiReasoningEffort,
  type ChatGptApiModelDto,
  type ChatGptApiReasoningEffort,
} from '../../../shared/chatgpt-api-contracts.ts'
import {
  CODEX_DEFAULT_MAX_TOKENS,
  CODEX_MODEL_CATALOG,
  GPT_6_MAX_TOKENS,
  reasoningEffortsForModel,
} from '../../../shared/model-catalog.ts'
import type { ChatGptApiSettings } from './token-store.ts'

export interface ChatGptApiModelEntry {
  id: string
  name: string
  hint: string
  contextWindow: number
  maxOutputTokens: number
  reasoningEfforts: readonly ChatGptApiReasoningEffort[]
  supportsImages: boolean
  supportsAudio: boolean
  supportsVideo: boolean
  supportsReasoningSummary: boolean
  supportsVerbosity: boolean
  supportsServerCompaction: boolean
}

/** The one effective window reported to DSH and sent to the server compaction control. */
export function chatGptApiContextWindow(
  entry: ChatGptApiModelEntry,
  overrides?: Readonly<Record<string, number>>,
): number {
  return overrides?.[entry.id] ?? openAiGptContextWindow(entry.id) ?? entry.contextWindow
}

const FALLBACK_CONTEXT_WINDOW = 128_000
const FALLBACK_MAX_OUTPUT_TOKENS = 16_384
function hintFor(entry: { supportsImages: boolean; supportsAudio?: boolean; supportsVideo?: boolean; supportsVerbosity: boolean }): string {
  const inputs = ['text', ...(entry.supportsImages ? ['image'] : []), ...(entry.supportsAudio ? ['audio'] : []), ...(entry.supportsVideo ? ['video'] : [])]
  return 'Responses · ' + inputs.join('+') + (entry.supportsVerbosity ? ' · verbosity' : '')
}

/** Shipped catalog used before, or instead of, a live /v1/models listing. */
export function chatGptApiFallbackEntries(): ChatGptApiModelEntry[] {
  return CODEX_MODEL_CATALOG.map(entry => ({
    id: entry.id,
    name: entry.name,
    hint: hintFor({
      supportsImages: (entry.inputModalities as readonly string[]).includes('image'),
      supportsAudio: entry.id === 'gpt-6.3-astra',
      supportsVideo: entry.id === 'gpt-6.3-astra',
      supportsVerbosity: 'supportsOutputVerbosity' in entry && entry.supportsOutputVerbosity === true,
    }),
    contextWindow: openAiGptContextWindow(entry.id) ?? entry.contextWindow,
    maxOutputTokens: 'maxTokens' in entry && entry.maxTokens !== undefined ? entry.maxTokens : (entry.reasoningProfile === 'gpt-6' ? GPT_6_MAX_TOKENS : CODEX_DEFAULT_MAX_TOKENS),
    reasoningEfforts: (reasoningEffortsForModel(entry.id) as readonly string[]).filter(isChatGptApiReasoningEffort),
    supportsImages: (entry.inputModalities as readonly string[]).includes('image'),
    supportsAudio: entry.id === 'gpt-6.3-astra',
    supportsVideo: entry.id === 'gpt-6.3-astra',
    supportsReasoningSummary: entry.supportsReasoningSummary,
    supportsVerbosity: 'supportsOutputVerbosity' in entry && entry.supportsOutputVerbosity === true,
    supportsServerCompaction: true,
  }))
}

function knownEntry(id: string): ChatGptApiModelEntry | undefined {
  return chatGptApiFallbackEntries().find(entry => entry.id === id)
}

function defaultLiveEntry(id: string, name?: string): ChatGptApiModelEntry {
  const family = /^(gpt|chatgpt|o\d|codex)/i.test(id)
  return {
    id,
    name: name?.trim() || id,
    hint: 'Responses · live model',
    contextWindow: openAiGptContextWindow(id) ?? FALLBACK_CONTEXT_WINDOW,
    maxOutputTokens: FALLBACK_MAX_OUTPUT_TOKENS,
    reasoningEfforts: [...CHATGPT_API_REASONING_EFFORTS],
    supportsImages: family,
    supportsAudio: false,
    supportsVideo: false,
    supportsReasoningSummary: family,
    supportsVerbosity: family,
    supportsServerCompaction: true,
  }
}

/** Models a Responses chat line can call; media, embedding and audio endpoints are excluded. */
export function isChatGptApiChatModel(id: string): boolean {
  const normalized = id.trim().toLowerCase()
  if (normalized === '') return false
  if (/(embedding|whisper|tts|dall-e|moderation|transcribe|realtime|image-|audio|sora|babbage|davinci)/.test(normalized)) return false
  return /^(gpt|chatgpt|o\d|codex)/.test(normalized)
}

export function parseLiveChatGptApiModelEntries(value: unknown): ChatGptApiModelEntry[] | undefined {
  const data = isRecord(value) && Array.isArray(value.data) ? value.data : undefined
  if (data === undefined) return undefined
  const seen = new Set<string>()
  const entries: ChatGptApiModelEntry[] = []
  for (const raw of data) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue
    const id = raw.id.trim()
    if (!isChatGptApiChatModel(id) || seen.has(id)) continue
    seen.add(id)
    entries.push(knownEntry(id) ?? defaultLiveEntry(id, typeof raw.name === 'string' ? raw.name : undefined))
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id))
}

export function persistedChatGptApiModelRecord(entry: ChatGptApiModelEntry): Record<string, unknown> {
  return {
    id: entry.id,
    name: entry.name,
    hint: entry.hint,
    contextWindow: entry.contextWindow,
    maxOutputTokens: entry.maxOutputTokens,
    reasoningEfforts: [...entry.reasoningEfforts],
    supportsImages: entry.supportsImages,
    supportsAudio: entry.supportsAudio,
    supportsVideo: entry.supportsVideo,
    supportsReasoningSummary: entry.supportsReasoningSummary,
    supportsVerbosity: entry.supportsVerbosity,
    supportsServerCompaction: entry.supportsServerCompaction,
  }
}

export function parsePersistedChatGptApiModelEntries(value: unknown): ChatGptApiModelEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: ChatGptApiModelEntry[] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') continue
    const efforts = Array.isArray(raw.reasoningEfforts)
      ? raw.reasoningEfforts.filter(isChatGptApiReasoningEffort)
      : []
    const id = raw.id.trim()
    const contextWindow = openAiGptContextWindow(id)
      ?? (typeof raw.contextWindow === 'number' && Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0
        ? raw.contextWindow : FALLBACK_CONTEXT_WINDOW)
    const known = knownEntry(id)
    entries.push({
      id,
      name: typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : raw.id.trim(),
      hint: typeof raw.hint === 'string' && raw.hint.trim() !== '' ? raw.hint.trim() : 'Responses · live model',
      contextWindow,
      maxOutputTokens: typeof raw.maxOutputTokens === 'number' && Number.isSafeInteger(raw.maxOutputTokens) && raw.maxOutputTokens > 0
        ? raw.maxOutputTokens : FALLBACK_MAX_OUTPUT_TOKENS,
      reasoningEfforts: efforts.length > 0 ? efforts : [...CHATGPT_API_REASONING_EFFORTS],
      supportsImages: raw.supportsImages === true,
      // A snapshot written before native media support must not permanently hide
      // capabilities the shipped table already knows for a known model.
      supportsAudio: raw.supportsAudio === true || known?.supportsAudio === true,
      supportsVideo: raw.supportsVideo === true || known?.supportsVideo === true,
      supportsReasoningSummary: raw.supportsReasoningSummary !== false,
      supportsVerbosity: raw.supportsVerbosity === true,
      supportsServerCompaction: raw.supportsServerCompaction !== false,
    })
  }
  return entries.length > 0 ? entries : undefined
}

export function resolveChatGptApiModel(model: string, entries: readonly ChatGptApiModelEntry[]): ChatGptApiModelEntry {
  return entries.find(entry => entry.id === model)
    ?? knownEntry(model)
    ?? defaultLiveEntry(model)
}

/** The one selection rule shared by the picker, the card and the hub count. */
export function convergeChatGptApiSelection(
  entries: readonly ChatGptApiModelEntry[],
  settings: ChatGptApiSettings,
  live: boolean,
): Set<string> {
  if (settings.enabledModelIds !== null && settings.enabledModelIds.length === 0) return new Set()
  // A shipped fallback is a placeholder vocabulary, never a whitelist view.
  if (!live || settings.enabledModelIds === null) return new Set(entries.map(entry => entry.id))
  const selected = new Set(settings.enabledModelIds)
  return new Set(entries.filter(entry => selected.has(entry.id)).map(entry => entry.id))
}

export function chatGptApiModelOptions(
  entries: readonly ChatGptApiModelEntry[],
  settings: ChatGptApiSettings,
  live: boolean,
): ChatGptApiModelDto[] {
  const allowed = convergeChatGptApiSelection(entries, settings, live)
  return entries.map(entry => {
    const contextWindow = chatGptApiContextWindow(entry, settings.contextWindowOverrides)
    return {
      id: entry.id,
      name: entry.name,
      hint: entry.hint,
      enabled: allowed.has(entry.id),
      contextWindow,
      defaultContextWindow: chatGptApiContextWindow(entry),
      maxOutputTokens: entry.maxOutputTokens,
      reasoningEfforts: [...entry.reasoningEfforts],
      supportsImages: entry.supportsImages,
      supportsAudio: entry.supportsAudio,
      supportsVideo: entry.supportsVideo,
      supportsReasoningSummary: entry.supportsReasoningSummary,
      supportsVerbosity: entry.supportsVerbosity,
      supportsServerCompaction: entry.supportsServerCompaction,
    }
  })
}
