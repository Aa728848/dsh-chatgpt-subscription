/** Grok Responses API request mapping. The stream parser is the shared DSH Responses reader. */
import { extractSystemText, midConversationUpdateToUserMessage, type GenerateOptions, type Message } from '../../common/llm-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { NO_RESOLVED_IMAGES, SUPPORTED_IMAGE_MEDIA_TYPES, attachmentLabel, imageBlockToInline, unavailableImageText, type ResolvedRequestImages } from '../../common/request-images.ts'
import { defaultGrokSettings, type GrokSettings } from './token-store.ts'
import { resolveGrokModel, type GrokModelEntry, GROK_MODEL_CATALOG } from './model-catalog.ts'
import { relayOneReplayOutputItems } from '../relayone/mapper-shared.ts'
import { PROVIDER_ID } from './types.ts'

type ResponsesItem = Record<string, unknown>
type ResponsesContent = Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
const clean = (text: string): string => text.replace(/\0/g, '')
function textOf(content: unknown): string {
  if (typeof content === 'string') return clean(content)
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (!isRecord(block)) return ''
    if (block.type === 'text' && typeof block.text === 'string') return clean(block.text)
    if (block.type === 'tool-result') return textOf(block.content)
    if (block.type === 'image') return '[image: ' + (attachmentLabel(block) ?? 'attached image') + ']'
    return ''
  }).join('')
}
function argsText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return '{}'
  try { return JSON.stringify(value) } catch { return '{}' }
}
function leadingInstructionEndIndex(messages: readonly Message[]): number {
  let end = 0
  while (end < messages.length && (messages[end]?.role === 'system' || messages[end]?.role === 'developer')) end += 1
  return end
}
function leadingSystemText(options: GenerateOptions): string {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(options.system)
  const end = leadingInstructionEndIndex(options.messages)
  for (let index = 0; index < end; index += 1) {
    const text = extractSystemText(options.messages[index]!.content, clean)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}
function imageContent(block: Record<string, unknown>, images: ResolvedRequestImages, supportsImages: boolean): ResponsesContent {
  const inline = supportsImages ? imageBlockToInline(block, images) : undefined
  if (inline === undefined || !SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) return { type: 'input_text', text: supportsImages ? unavailableImageText(block) : '[image omitted: selected model does not declare image input.]' }
  return { type: 'input_image', image_url: 'data:' + inline.mediaType + ';base64,' + inline.data }
}
function userContent(message: Message, images: ResolvedRequestImages, supportsImages: boolean): ResponsesContent[] {
  const out: ResponsesContent[] = []
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') out.push({ type: 'input_text', text: clean(block.text) })
    else if (block.type === 'image') out.push(imageContent(block, images, supportsImages))
    else if (block.type === 'tool-result') out.push({ type: 'input_text', text: textOf(block.content) })
  }
  return out
}
function toolResultImages(content: unknown, images: ResolvedRequestImages, supportsImages: boolean): ResponsesContent[] {
  if (!Array.isArray(content)) return []
  const out: ResponsesContent[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') out.push(imageContent(block, images, supportsImages))
    else if (block.type === 'tool-result') out.push(...toolResultImages(block.content, images, supportsImages))
  }
  return out
}

export function buildGrokResponsesRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: GrokSettings = defaultGrokSettings(),
  entries: readonly GrokModelEntry[] = GROK_MODEL_CATALOG,
): Record<string, unknown> {
  const entry = resolveGrokModel(entries, options.model)
  const input: ResponsesItem[] = []
  const leadingEnd = leadingInstructionEndIndex(options.messages)
  const conversation: Message[] = []
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (message.role !== 'system' && message.role !== 'developer') { conversation.push(message); continue }
    const reminder = midConversationUpdateToUserMessage(message, clean)
    if (reminder !== undefined) conversation.push(reminder)
  }
  for (let index = 0; index < conversation.length; index += 1) {
    const message = conversation[index]
    if (message.source?.kind === 'tool') {
      const imageParts: ResponsesContent[] = []
      while (index < conversation.length && conversation[index]?.source?.kind === 'tool') {
        const current = conversation[index]
        const first = current.content[0]
        const callId = isRecord(first) && typeof first.toolCallId === 'string' ? first.toolCallId : ''
        input.push({ type: 'function_call_output', call_id: callId, output: textOf(current.content) })
        imageParts.push(...toolResultImages(current.content, images, entry.supportsImages))
        index += 1
      }
      index -= 1
      if (imageParts.length > 0) input.push({ role: 'user', content: imageParts })
      continue
    }
    if (message.role === 'assistant') {
      const replay = relayOneReplayOutputItems(message, { provider: PROVIDER_ID, model: options.model })
      if (replay !== null) {
        input.push(...replay)
        continue
      }
      const text: string[] = []
      const calls: ResponsesItem[] = []
      for (const block of message.content) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') text.push(clean(block.text))
        else if (block.type === 'tool-call' && typeof block.name === 'string') calls.push({
          type: 'function_call',
          call_id: typeof block.id === 'string' ? block.id : 'call_' + input.length,
          name: block.name,
          arguments: argsText(block.arguments),
        })
      }
      if (text.join('') !== '') input.push({ role: 'assistant', content: text.join('') })
      input.push(...calls)
      continue
    }
    const content = userContent(message, images, entry.supportsImages)
    if (content.length > 0) input.push({ role: 'user', content })
  }
  const requested = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== '' ? options.reasoningEffort.trim() : settings.defaultReasoningEffort
  const effort = requested !== null && entry.reasoningEfforts.includes(requested as typeof entry.reasoningEfforts[number]) ? requested : null
  const instructions = leadingSystemText(options)
  const body: Record<string, unknown> = {
    model: options.model,
    input,
    stream: true,
    store: false,
    ...(instructions === '' ? {} : { instructions }),
    ...(options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(effort === null ? {} : { reasoning: { effort } }),
    ...(options.sessionId === undefined || options.purpose !== undefined ? {} : { prompt_cache_key: options.sessionId }),
    ...(entry.supportsTools && options.tools !== undefined && options.tools.length > 0 ? {
      tools: options.tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: stripMetaSchema(tool.parameters), strict: false })),
      tool_choice: 'auto',
      parallel_tool_calls: true,
    } : {}),
  }
  return body
}
