import { isRecord } from '../../common/json-utils.ts'
import type { ContentBlock, GenerateOptions, Message } from '../../common/llm-compat.ts'
import { extractSystemText, leadingSystemEndIndex } from '../../common/llm-compat.ts'
import { appendGptEngineeringGuidance } from '../../common/gpt-engineering-guidance.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  attachmentLabel,
  imageBlockToInline,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import type { ChatGptApiReasoningEffort } from '../../../shared/chatgpt-api-contracts.ts'
import { isPersistentReasoningRequest, PERSISTENT_MODE_INSTRUCTIONS, PERSISTENT_REASONING_DEADLINE, PERSISTENT_REASONING_EFFORT } from '../../../shared/persistent-mode.ts'
import { chatGptApiContextWindow, type ChatGptApiModelEntry } from './model-catalog.ts'
import { audioInputParts, createAudioWireState, resolvedAudioUrl, type AudioWireState, type ResolvedRequestAudios } from '../../common/audio-request.ts'
import { rememberVideo } from '../../common/video-ids.ts'
import { nativeVideoRefOf } from '../../common/video-label.ts'
import { parseVideoReadSummary, VIDEO_READ_TOOL_NAME } from '../../common/video-read-tool.ts'
import { codexModelSupportsAudioInput } from '../../../shared/model-catalog.ts'
import type { ChatGptApiSettings } from './token-store.ts'

type WireItem = Record<string, unknown>

export interface ChatGptApiRequestContext {
  entry: ChatGptApiModelEntry
  settings: ChatGptApiSettings
  promptCacheKey?: string
  /** Recordings read for this request; absent means none were read. */
  audio?: ResolvedRequestAudios
  /** Whether this model may use the API's client-executed video_read, answered locally. */
  videoRead?: boolean
}

type VideoCallType = 'video_metadata_call' | 'video_read_call'

interface MediaState {
  readonly audio: AudioWireState
  /** True when the request offers the video_read tool, so a video becomes a reference. */
  readonly video: boolean
}

function cleanText(text: string): string {
  return text.replace(/\0/g, '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
}

function textOf(content: readonly ContentBlock[], includeReasoning = true): string {
  return content.map(block => block.type === 'text' || (includeReasoning && block.type === 'reasoning') ? cleanText(block.text) : '')
    .filter(Boolean).join('')
}

function collectImageParts(content: readonly ContentBlock[], images: ResolvedRequestImages): WireItem[] {
  const parts: WireItem[] = []
  for (const block of content) {
    if (block.type === 'tool-result') {
      parts.push(...collectImageParts(block.content, images))
      continue
    }
    if (block.type !== 'image') continue
    const inline = imageBlockToInline(block as unknown as Record<string, unknown>, images)
    if (inline === undefined) {
      parts.push({ type: 'input_text', text: unavailableImageText(block as unknown as Record<string, unknown>) })
      continue
    }
    parts.push({ type: 'input_image', image_url: 'data:' + inline.mediaType + ';base64,' + inline.data })
  }
  return parts
}

function mediaParts(message: Message, media: MediaState): WireItem[] {
  if (message.role !== 'user') return []
  const parts: WireItem[] = []
  for (const block of message.content) {
    if (block.type === 'audio') parts.push(...audioInputParts(block as unknown as Record<string, unknown>, media.audio))
    if (block.type === 'video') {
      const ref = nativeVideoRefOf(block as unknown as Record<string, unknown>)
      parts.push(media.video && ref !== undefined
        ? { type: 'input_video_reference', execution: 'client', video_id: rememberVideo(ref) }
        : { type: 'input_text', text: '[video omitted: ' + (ref?.name ?? 'video') + ' - the selected model cannot inspect video on this route]' })
    }
  }
  return parts
}

function messageContent(message: Message, images: ResolvedRequestImages, media: MediaState): WireItem[] {
  const parts: WireItem[] = []
  // Never leak hidden assistant reasoning blocks into visible `output_text` when replay items are absent.
  const text = textOf(message.content, message.role !== 'assistant')
  if (text !== '') parts.push({ type: message.role === 'assistant' ? 'output_text' : 'input_text', text })
  parts.push(...collectImageParts(message.content, images))
  parts.push(...mediaParts(message, media))
  return parts
}

/**
 * Answer one client video call from the plugin video_read result. A failed or
 * empty read becomes a short explanation, as the API asks for unavailable media.
 */
function videoCallOutput(
  type: VideoCallType,
  callId: string,
  result: { readonly content: readonly ContentBlock[]; readonly isError?: boolean },
  images: ResolvedRequestImages,
  audio: AudioWireState,
): WireItem {
  const base: WireItem = type === 'video_metadata_call'
    ? { type: 'video_metadata_call_output', execution: 'client', call_id: callId }
    : { type: 'video_read_call_output', call_id: callId, execution: 'client', status: 'completed' }
  const text = textOf(result.content)
  const explain = (fallback: string): WireItem => ({ ...base, output: (text.trim() || fallback).slice(0, 2000) })
  if (result.isError === true) return explain('The video could not be read.')
  const first = result.content.find(block => block.type === 'text')
  const summary = first?.type === 'text' ? parseVideoReadSummary(first.text) : undefined
  if (type === 'video_metadata_call') {
    return summary?.metadata !== undefined ? { ...base, output: summary.metadata } : explain('The video metadata could not be read.')
  }
  const timestamps = summary?.frame_timestamps ?? []
  const frames: WireItem[] = []
  let index = 0
  for (const block of result.content) {
    if (block.type !== 'image') continue
    const timestamp = timestamps[index++]
    const inline = imageBlockToInline(block as unknown as Record<string, unknown>, images)
    if (timestamp === undefined || inline === undefined) continue
    frames.push({ timestamp_seconds: timestamp, image_url: 'data:' + inline.mediaType + ';base64,' + inline.data })
  }
  const audioBlock = result.content.find(block => (block as { type: string }).type === 'audio')
  const audioUrl = audioBlock === undefined ? undefined : resolvedAudioUrl(audioBlock as unknown as Record<string, unknown>, audio)
  const clip = audioUrl !== undefined && summary?.audio != null ? { start_seconds: summary.audio.start_seconds, audio_url: audioUrl } : undefined
  if (frames.length === 0 && clip === undefined) return explain(summary?.note ?? 'Nothing could be read for that range.')
  return { ...base, output: { frames, ...(clip !== undefined ? { audio: clip } : {}) } }
}

function replayItems(message: Message, targetModel?: string): WireItem[] | null {
  if (message.source?.kind !== 'model' || !isRecord(message.source.replayState)) return null
  const sourceProvider = typeof (message.source as { provider?: unknown }).provider === 'string'
    ? (message.source as { provider: string }).provider.trim()
    : undefined
  if (sourceProvider !== undefined && sourceProvider !== '' && sourceProvider !== 'chatgpt-api') return null
  const envelope = message.source.replayState
  const response = isRecord(envelope.response) ? envelope.response : undefined
  if (response?.provider !== 'chatgpt-api') return null
  if (targetModel !== undefined && targetModel.trim() !== '') {
    const rawSourceModel = (message.source as { model?: unknown }).model
    const originModel = (typeof response.model === 'string' && response.model.trim() !== '' ? response.model.trim() : undefined)
      ?? (typeof rawSourceModel === 'string' && rawSourceModel.trim() !== '' ? rawSourceModel.trim() : undefined)
    if (originModel !== undefined && originModel.toLowerCase() !== targetModel.trim().toLowerCase()) return null
  }
  const items = Array.isArray(envelope.outputItems) ? envelope.outputItems
    : response !== undefined && Array.isArray(response.outputItems) ? response.outputItems : null
  if (items === null) return null
  return items.filter((item): item is WireItem => isRecord(item)).map(item => structuredClone(item))
}

/** The latest assistant turn whose replay carries a server compaction item. */
export function latestChatGptApiCompactionIndex(messages: readonly Message[], targetModel?: string): number | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== 'assistant') continue
    const items = replayItems(message, targetModel)
    if (items?.some(item => item.type === 'compaction')) return index
  }
  return null
}

function toolCallsOf(message: Message): WireItem[] {
  return message.content.filter(block => block.type === 'tool-call').map(block => {
    if (block.type !== 'tool-call') throw new Error('unreachable')
    return {
      type: 'function_call',
      call_id: String(block.id),
      name: block.name,
      arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
    }
  })
}

function effortFor(options: GenerateOptions, settings: ChatGptApiSettings, entry: ChatGptApiModelEntry): ChatGptApiReasoningEffort | undefined {
  const requested = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
    ? options.reasoningEffort.trim() : settings.defaultReasoningEffort
  // The mode has its own wire field and is not a reasoning.effort value. An
  // auxiliary request may inherit it from session memory; drop it there too.
  return requested !== null && requested !== undefined && requested !== PERSISTENT_REASONING_EFFORT
    && (entry.reasoningEfforts as readonly string[]).includes(requested)
    ? requested as ChatGptApiReasoningEffort : undefined
}

function modelGeneration(id: string): { major: number; minor: number } | null {
  const match = /^gpt-(\d+)(?:\.(\d+))?/i.exec(id)
  if (match === null) return null
  return { major: Number(match[1]), minor: Number(match[2] ?? 0) }
}

/** GPT-6.2+ bills top-level instructions at the uncached rate; put them in input instead. */
function usesDeveloperCachePrefix(id: string): boolean {
  const version = modelGeneration(id)
  return version !== null && (version.major > 6 || (version.major === 6 && version.minor >= 2))
}

/** GPT-5.6+ supports prompt_cache_options.ttl and routes cache automatically. */
function supportsPromptCacheOptions(id: string): boolean {
  const version = modelGeneration(id)
  return version !== null && (version.major > 5 || (version.major === 5 && version.minor >= 6))
}

/** Models documented for the deprecated 24h prompt_cache_retention control. */
function supportsExtendedRetention(id: string): boolean {
  return /^gpt-(?:5\.5(?:-pro)?|5\.4|5\.2|5\.1(?:-codex(?:-max|-mini)?|-chat-latest)?|5(?:-codex)?|4\.1)/i.test(id)
}

function cacheControls(settings: ChatGptApiSettings, id: string): Record<string, unknown> {
  if (settings.cacheTtl === '30m' || settings.cacheTtl === '12h') {
    return supportsPromptCacheOptions(id) ? { prompt_cache_options: { ttl: settings.cacheTtl } } : {}
  }
  if (settings.cacheTtl === '24h') {
    return supportsExtendedRetention(id) ? { prompt_cache_retention: '24h' } : {}
  }
  return {}
}

export function chatGptApiCompactionThreshold(contextWindow: number, immediate = false): number {
  if (immediate) return 1000
  return Math.max(1000, Math.min(Math.floor(contextWindow * 0.9), 10_000_000))
}

/**
 * Pure DSH -> OpenAI Responses mapper. `store:false` keeps the request stateless, so
 * reasoning and compaction items are replayed from the previous response's saved
 * output items instead of relying on server-side conversation state.
 */
export function buildChatGptApiRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  context: ChatGptApiRequestContext,
): Record<string, unknown> {
  const { entry, settings } = context
  const leadingEnd = leadingSystemEndIndex(options.messages)
  const persistent = isPersistentReasoningRequest(options)
  const instructionParts = [
    options.system?.trim(),
    ...options.messages.slice(0, leadingEnd).map(message => extractSystemText(message.content)),
    persistent ? PERSISTENT_MODE_INSTRUCTIONS : undefined,
  ].filter((value): value is string => Boolean(value && value.trim() !== ''))
  const instructions = appendGptEngineeringGuidance(instructionParts.join('\n\n'), options.tools, options.model)
  const latestCompaction = latestChatGptApiCompactionIndex(options.messages, options.model)
  const audio = createAudioWireState(codexModelSupportsAudioInput(entry.id), context.audio)
  // Results must go back with the same tools, so once the conversation carries a
  // video every request offers video_read.
  const offersVideo = context.videoRead === true && options.messages.some(message => message.role === 'user'
    && message.content.some(block => block.type === 'video'))
  const media: MediaState = { audio, video: offersVideo }
  const videoCalls = new Map<string, VideoCallType>()
  const input: WireItem[] = []
  const knownCalls = new Set<string>()
  // Responses tool outputs carry text only. Lift every tool-produced image into a following user
  // turn after the contiguous tool outputs so parallel calls stay adjacent and pixels survive.
  const pendingToolImages: WireItem[] = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    input.push({ role: 'user', content: pendingToolImages.splice(0) })
  }
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    const isToolMessage = message.content.some(block => block.type === 'tool-result')
    if (!isToolMessage) flushToolImages()
    if (latestCompaction !== null && index < latestCompaction && message.role !== 'developer') continue
    if (message.role === 'system' || message.role === 'developer') {
      const text = extractSystemText(message.content) || textOf(message.content)
      if (text !== '') input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
      continue
    }
    const toolResult = message.content.find(block => block.type === 'tool-result')
    if (toolResult?.type === 'tool-result') {
      const callId = String(toolResult.toolCallId)
      const videoCall = videoCalls.get(callId)
      if (videoCall !== undefined) {
        input.push(videoCallOutput(videoCall, callId, toolResult, images, audio))
        continue
      }
      const output = textOf(toolResult.content)
      if (knownCalls.has(callId)) input.push({ type: 'function_call_output', call_id: callId, output })
      else input.push({ role: 'user', content: [{ type: 'input_text', text: 'Tool result for unavailable call ' + callId + ':\n' + output }] })
      pendingToolImages.push(...collectImageParts(toolResult.content, images))
      continue
    }
    const replay = message.role === 'assistant' ? replayItems(message, options.model) : null
    if (message.role === 'assistant' && replay !== null) {
      for (const item of replay) {
        if (item.type === 'function_call' && typeof item.call_id === 'string') knownCalls.add(item.call_id)
        if ((item.type === 'video_metadata_call' || item.type === 'video_read_call') && typeof item.call_id === 'string') {
          videoCalls.set(item.call_id, item.type)
        }
      }
      const hasText = replay.some(item => item.type === 'message' && Array.isArray(item.content)
        && item.content.some(part => isRecord(part) && part.type === 'output_text' && typeof part.text === 'string' && part.text.trim() !== ''))
      if (!hasText) {
        const content = messageContent(message, images, media)
        if (content.length > 0) replay.push({ role: 'assistant', content })
      }
      input.push(...replay)
      for (const call of toolCallsOf(message)) {
        if (knownCalls.has(String(call.call_id))) continue
        knownCalls.add(String(call.call_id))
        input.push(call)
      }
      continue
    }
    const content = messageContent(message, images, media)
    if (message.role === 'assistant') {
      for (const call of toolCallsOf(message)) {
        if (knownCalls.has(String(call.call_id))) continue
        knownCalls.add(String(call.call_id))
        input.push(call)
      }
    }
    if (content.length > 0) input.push({ role: message.role, content })
  }
  flushToolImages()

  // The plugin's video_read answers the API's own video calls here; it is never
  // a function the model calls on this line.
  const tools: Array<Record<string, unknown>> = (options.tools ?? []).filter(tool => tool.name !== VIDEO_READ_TOOL_NAME).map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: stripMetaSchema(tool.parameters),
    strict: false,
  }))
  if (offersVideo) tools.push({ type: 'video_read', execution: 'client' })
  // Persistent reasoning measures time with the hosted clock; it is not a DSH
  // tool, so the API executes it and returns clock_call/clock_call_output items.
  if (persistent) tools.push({ type: 'clock' })
  const developerPrefix = usesDeveloperCachePrefix(entry.id)
  if (developerPrefix && instructions !== '') {
    const at = input.findIndex(item => item.type !== 'compaction' && item.type !== 'configuration_update')
    input.splice(at < 0 ? input.length : at, 0, {
      type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructions }],
    })
  }
  // The beta rejects reasoning.effort alongside the persistent deadline.
  const effort = persistent ? undefined : effortFor(options, settings, entry)
  const compaction = settings.serverCompaction && entry.supportsServerCompaction
  const request: Record<string, unknown> = {
    model: options.model,
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    ...(developerPrefix || instructions === '' ? {} : { instructions }),
    input,
    ...(tools.length > 0 ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {}),
    // Persistent mode is a 24-hour background task; a local output cap would
    // truncate the very work the mode was chosen for.
    ...(!persistent && options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
    ...(persistent ? { background: true } : {}),
    ...(persistent
      ? { reasoning: { experimental: { persistent: { deadline: PERSISTENT_REASONING_DEADLINE } } } }
      : effort === undefined ? {} : {
          reasoning: {
            effort,
            ...(settings.reasoningSummary !== null && entry.supportsReasoningSummary
              ? { summary: settings.reasoningSummary } : {}),
          },
        }),
    ...(settings.verbosity !== null && entry.supportsVerbosity ? { text: { verbosity: settings.verbosity } } : {}),
    ...(settings.fastMode ? { service_tier: 'priority' } : {}),
    // GPT-5.6+ routes automatically; the key is still the documented control on older models.
    ...(supportsPromptCacheOptions(entry.id) || context.promptCacheKey === undefined
      ? {} : { prompt_cache_key: context.promptCacheKey }),
    ...cacheControls(settings, entry.id),
    // A DSH compaction transaction asks the provider to compress now, not only at
    // its automatic threshold. The endpoint's refusal path still removes the field.
    ...(compaction ? { context_management: [{ type: 'compaction', compact_threshold: chatGptApiCompactionThreshold(chatGptApiContextWindow(entry, settings.contextWindowOverrides), options.purpose === 'compaction') }] } : {}),
  }
  return request
}

/** A compact human label for one tool image occurrence in a function result. */
export function toolImageLabel(block: ContentBlock): string | undefined {
  if (block.type !== 'image') return undefined
  return attachmentLabel(block as unknown as Record<string, unknown>)
}
