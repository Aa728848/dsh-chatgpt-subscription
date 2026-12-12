/**
 * Shared OpenAI Chat Completions request builder and SSE stream parser for OpenCode Go and OpenCode Zen.
 */
import {
  extractSystemText,
  formatMidConversationSystemReminder,
  formatToolUpdateNotice,
  LlmError,
  type ContentBlock,
  type GenerateOptions,
  type Message,
  type OutboundContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { isRecord, safeJsonParse, stripNul, toolArgsText } from '../../common/json-utils.ts'
import {
  attachmentLabel,
  imageBlockToInline,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { chatReasoningReplayText } from '../../common/reasoning-seed-replay.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'

export { isRecord }
export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
export function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}
function validArguments(value: string): boolean {
  return isRecord(safeJsonParse(value === '' ? '{}' : value))
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return stripNul(content)
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (!isRecord(block)) return ''
    if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') return stripNul(block.text)
    if (block.type === 'tool-result') return textOf(block.content)
    if (block.type === 'image') return '[image: ' + (attachmentLabel(block) ?? 'attached image') + ']'
    return ''
  }).filter(Boolean).join('\n')
}

function toolResult(message: Message): (ContentBlock & { type: 'tool-result' }) | undefined {
  return message.content.find((block): block is ContentBlock & { type: 'tool-result' } => block.type === 'tool-result')
}

/**
 * Tool results nest content, and a read_image result can sit several levels down.
 * The depth cap keeps a malformed or cyclic history from recursing forever.
 */
function toolResultImageBlocks(content: readonly ContentBlock[], depth = 0): ContentBlock[] {
  if (depth >= 64) return []
  const images: ContentBlock[] = []
  for (const block of content) {
    if (block.type === 'image') images.push(block)
    else if (block.type === 'tool-result') images.push(...toolResultImageBlocks(block.content, depth + 1))
  }
  return images
}

function instructionText(message: Message): string {
  const toolNotice = formatToolUpdateNotice(message.content)
  const filtered = message.content.filter(block => block.type !== 'tool-addition' && block.type !== 'tool-removal')
  const extracted = message.role === 'system' ? extractSystemText(filtered, stripNul) : ''
  const text = extracted !== '' ? extracted : textOf(filtered).trim()
  return [toolNotice, text].filter(Boolean).join('\n\n')
}

function leadingInstructionEndIndex(messages: readonly Message[]): number {
  let end = 0
  while (end < messages.length && (messages[end]?.role === 'system' || messages[end]?.role === 'developer')) end += 1
  return end
}

function systemText(options: GenerateOptions): string {
  const parts = [typeof options.system === 'string' ? options.system.trim() : '']
  for (let index = 0; index < leadingInstructionEndIndex(options.messages); index += 1) {
    const text = instructionText(options.messages[index]!)
    if (text !== '') parts.push(text)
  }
  return parts.filter(Boolean).join('\n\n')
}

export function openCodeImageParts(
  content: readonly ContentBlock[],
  images: ResolvedRequestImages,
  accepted: boolean,
  brandLabel: string,
): Array<{ mediaType: string; data: string } | { unavailable: string }> {
  const result: Array<{ mediaType: string; data: string } | { unavailable: string }> = []
  for (const block of content) {
    if (block.type !== 'image') continue
    if (!accepted) {
      result.push({ unavailable: `[image omitted: the selected ${brandLabel} model does not declare image input]` })
      continue
    }
    const inline = imageBlockToInline(block as unknown as Record<string, unknown>, images)
    result.push(inline ?? { unavailable: unavailableImageText(block as unknown as Record<string, unknown>) })
  }
  return result
}

function chatContent(
  message: Message,
  images: ResolvedRequestImages,
  accepted: boolean,
  brandLabel: string,
): string | Record<string, unknown>[] {
  const text = message.content
    .filter(block => block.type === 'text' || (block.type === 'reasoning' && message.role !== 'assistant'))
    .map(block => block.type === 'text' || block.type === 'reasoning' ? block.text : '')
    .join('')
  const parts = openCodeImageParts(message.content, images, accepted, brandLabel)
  if (parts.length === 0) return text
  const out: Record<string, unknown>[] = []
  if (text !== '') out.push({ type: 'text', text })
  for (const image of parts) {
    if ('unavailable' in image) out.push({ type: 'text', text: image.unavailable })
    else out.push({ type: 'image_url', image_url: { url: 'data:' + image.mediaType + ';base64,' + image.data } })
  }
  return out
}

export interface OpenCodeChatModelEntryLike {
  readonly supportsImages: boolean
  readonly supportsTools: boolean
  readonly reasoningEfforts: readonly string[]
}

export interface OpenCodeChatConfig<TState extends OpenCodeBaseChatStreamState> {
  readonly providerId: 'opencode-go' | 'opencode-zen'
  readonly brandLabel: string
  readonly isValidReasoningEffort: (value: string) => boolean
  readonly formatInBandError: (payload: Record<string, unknown>) => string
  readonly parseUsage: (raw: unknown) => TokenUsage | null
  readonly onUsagePayload?: (state: TState, rawUsage: unknown) => void
  readonly extraReplayFields?: (state: TState) => Record<string, unknown>
}

interface OpenText { index: number; kind: 'text' | 'reasoning'; text: string }
interface PendingTool { index: number; id: string; name: string; arguments: string; started: boolean }

export interface OpenCodeBaseChatStreamState {
  blocks: OutboundContentBlock[]
  open: OpenText | null
  tools: Map<string, PendingTool>
  finishReason: string | null
  sawDone: boolean
  sawUsage: boolean
  usage: TokenUsage | null
  finished: boolean
}

export function createBaseOpenCodeStreamState(): OpenCodeBaseChatStreamState {
  return { blocks: [], open: null, tools: new Map(), finishReason: null, sawDone: false, sawUsage: false, usage: null, finished: false }
}

function closeChatText(state: OpenCodeBaseChatStreamState): StreamChunk[] {
  const open = state.open
  if (open === null) return []
  state.open = null
  const block = open.kind === 'text' ? { type: 'text' as const, text: open.text } : { type: 'reasoning' as const, text: open.text }
  state.blocks[open.index] = block
  return [{ type: 'block-end', index: open.index, block }]
}

function appendChatText(state: OpenCodeBaseChatStreamState, kind: 'text' | 'reasoning', delta: string): StreamChunk[] {
  if (delta === '') return []
  const out: StreamChunk[] = []
  if (state.open?.kind !== kind) {
    out.push(...closeChatText(state))
    const index = state.blocks.length
    state.blocks.push({ type: kind, text: '' } as OutboundContentBlock)
    state.open = { index, kind, text: '' }
    out.push({ type: 'block-start', index, blockType: kind })
  }
  state.open!.text += delta
  out.push({ type: kind === 'text' ? 'text-delta' : 'reasoning-delta', index: state.open!.index, text: delta } as StreamChunk)
  return out
}

function toolKey(raw: Record<string, unknown>, position: number): string {
  const index = numberValue(raw.index)
  return index !== undefined ? 'index:' + index : 'id:' + (stringValue(raw.id) ?? position.toString())
}

export function buildSharedOpenCodeChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: OpenCodeChatModelEntryLike,
  defaultReasoningEffort: string | null,
  config: Pick<OpenCodeChatConfig<OpenCodeBaseChatStreamState>, 'brandLabel' | 'isValidReasoningEffort'>,
): Record<string, unknown> {
  const messages: Record<string, unknown>[] = []
  const system = systemText(options)
  if (system !== '') messages.push({ role: 'system', content: system })
  const knownCalls = new Set<string>()
  // Chat Completions tool messages cannot carry images. Images read by a tool
  // ride one user message after the contiguous tool-result segment, so several
  // results do not produce a run of separate user turns.
  const pendingToolImages: Record<string, unknown>[] = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    messages.push({ role: 'user', content: pendingToolImages.splice(0) })
  }
  for (let index = leadingInstructionEndIndex(options.messages); index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    const result = toolResult(message)
    if (result === undefined) flushToolImages()
    if (message.role === 'system' || message.role === 'developer') {
      const text = instructionText(message)
      if (text !== '') messages.push({ role: 'user', content: formatMidConversationSystemReminder(text) })
      continue
    }
    if (result !== undefined) {
      const callId = String(result.toolCallId)
      const output = textOf(result.content)
      if (knownCalls.has(callId)) messages.push({ role: 'tool', tool_call_id: callId, content: output })
      else messages.push({ role: 'user', content: 'Tool result for unavailable call ' + callId + ':\n' + output })
      if (entry.supportsImages) {
        for (const image of openCodeImageParts(toolResultImageBlocks(result.content), images, true, config.brandLabel)) {
          if ('unavailable' in image) pendingToolImages.push({ type: 'text', text: image.unavailable })
          else pendingToolImages.push({ type: 'image_url', image_url: { url: 'data:' + image.mediaType + ';base64,' + image.data } })
        }
      }
      continue
    }
    if (message.role === 'assistant') {
      const toolCalls = message.content.filter(block => block.type === 'tool-call').map(block => {
        if (block.type !== 'tool-call') throw new Error('unreachable')
        const id = String(block.id)
        knownCalls.add(id)
        return { id, type: 'function', function: { name: block.name, arguments: toolArgsText(block.arguments) } }
      })
      const content = chatContent(message, images, false, config.brandLabel)
      // OpenCode DeepSeek chat routes read `reasoning_content` (models.dev `interleaved`).
      const seedReasoning = chatReasoningReplayText(message, options.provider, options.model)
      if (content !== '' || toolCalls.length > 0 || seedReasoning !== null) {
        messages.push({
          role: 'assistant',
          content,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(seedReasoning === null ? {} : { reasoning_content: seedReasoning }),
        })
      }
      continue
    }
    messages.push({ role: 'user', content: chatContent(message, images, entry.supportsImages, config.brandLabel) })
  }
  flushToolImages()
  const tools = entry.supportsTools
    ? (options.tools ?? []).map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: stripMetaSchema(tool.parameters) } }))
    : []
  const requested = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
    ? options.reasoningEffort.trim()
    : defaultReasoningEffort
  const effort = requested !== null && config.isValidReasoningEffort(requested) && entry.reasoningEfforts.includes(requested) ? requested : undefined
  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
  }
}

export function feedSharedOpenCodeChatPayload<TState extends OpenCodeBaseChatStreamState>(
  state: TState,
  payload: unknown,
  config: OpenCodeChatConfig<TState>,
): StreamChunk[] {
  if (state.finished || !isRecord(payload)) return []
  if (isRecord(payload.error)) throw new LlmError(config.formatInBandError(payload), 'PROVIDER_ERROR')
  const usage = config.parseUsage(payload.usage)
  if (usage !== null) { state.sawUsage = true; state.usage = usage }
  config.onUsagePayload?.(state, payload.usage)
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const choice = choices.length > 0 && isRecord(choices[0]) ? choices[0] : null
  if (choice === null) return []
  const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : {}
  const out: StreamChunk[] = []
  const content = stringValue(delta.content)
  if (content !== undefined) out.push(...appendChatText(state, 'text', content))
  const reasoning = stringValue(delta.reasoning_content) ?? stringValue(delta.reasoning)
  if (reasoning !== undefined) out.push(...appendChatText(state, 'reasoning', reasoning))
  if (Array.isArray(delta.tool_calls)) {
    out.push(...closeChatText(state))
    delta.tool_calls.forEach((raw, position) => {
      if (!isRecord(raw)) return
      const key = toolKey(raw, position)
      let tool = state.tools.get(key)
      const fn = isRecord(raw.function) ? raw.function : {}
      if (tool === undefined) {
        tool = { index: state.blocks.length, id: stringValue(raw.id) ?? 'call_' + key, name: stringValue(fn.name) ?? '', arguments: '', started: false }
        state.tools.set(key, tool)
        state.blocks.push({ type: 'tool-call', id: toToolCallId(tool.id), name: tool.name, arguments: '' })
      }
      tool.id = stringValue(raw.id) ?? tool.id
      // Argument-only deltas can carry an empty name; it must not erase the initial tool name.
      const name = stringValue(fn.name)
      if (name !== undefined && name !== '') tool.name = name
      const args = stringValue(fn.arguments) ?? ''
      if (!tool.started) { tool.started = true; out.push({ type: 'block-start', index: tool.index, blockType: 'tool-call' }) }
      tool.arguments += args
      out.push({ type: 'tool-call-delta', index: tool.index, id: toToolCallId(tool.id), ...(tool.name === '' ? {} : { name: tool.name }), argumentsDelta: args })
    })
  }
  const finish = stringValue(choice.finish_reason)
  if (finish !== undefined && finish !== '') state.finishReason = finish
  return out
}

export function closeSharedOpenCodeStream<TState extends OpenCodeBaseChatStreamState>(
  state: TState,
  config: OpenCodeChatConfig<TState>,
): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = closeChatText(state)
  let validTools = 0
  for (const tool of state.tools.values()) {
    if (!tool.started) continue
    if (!validArguments(tool.arguments) || tool.name === '') {
      throw new LlmError(`${config.brandLabel} returned invalid JSON arguments for tool ${tool.name || '(unnamed)'}.`, 'INVALID_TOOL_ARGUMENTS')
    }
    validTools += 1
    out.push({ type: 'block-end', index: tool.index, block: { type: 'tool-call', id: toToolCallId(tool.id), name: tool.name, arguments: tool.arguments || '{}' } })
  }
  if (state.sawUsage && state.usage !== null) out.push({ type: 'usage', usage: state.usage })
  const reason = state.finishReason === 'length'
    ? { kind: 'max-tokens' as const }
    : state.finishReason === 'content_filter'
      ? { kind: 'error' as const, failure: { message: `${config.brandLabel} content filter stopped the response.`, code: 'CONTENT_FILTER' } }
      : validTools > 0 || state.finishReason === 'tool_calls'
        ? { kind: 'tool-calls' as const }
        : { kind: 'stop' as const }
  out.push({
    type: 'finish',
    reason,
    replayState: { response: { provider: config.providerId, protocol: 'openai-chat', ...(config.extraReplayFields?.(state) ?? {}) } },
  })
  return out
}

export function processSharedOpenCodeStreamLine<TState extends OpenCodeBaseChatStreamState>(
  line: string,
  state: TState,
  config: OpenCodeChatConfig<TState>,
): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || trimmed === '' || trimmed.startsWith(':') || trimmed.startsWith('event:')) return []
  if (!trimmed.startsWith('data:')) return []
  const data = trimmed.slice(5).trim()
  if (data === '') return []
  if (data === '[DONE]') { state.sawDone = true; return closeSharedOpenCodeStream(state, config) }
  const parsed = safeJsonParse(data)
  if (!isRecord(parsed)) throw new LlmError(`${config.brandLabel} returned malformed streaming JSON.`, 'PROTOCOL_ERROR')
  return feedSharedOpenCodeChatPayload(state, parsed, config)
}

export function assertSharedOpenCodeStreamComplete(state: OpenCodeBaseChatStreamState, brandLabel: string): void {
  if (!state.sawDone && state.finishReason === null) {
    throw new LlmError(`${brandLabel} chat stream ended before its terminal event.`, 'PROTOCOL_ERROR')
  }
}
