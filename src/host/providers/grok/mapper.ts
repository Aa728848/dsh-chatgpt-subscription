/** Grok Chat Completions wire mapping. No network I/O lives here. */
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import { LlmError, extractSystemText, midConversationUpdateToUserMessage, type FinishReason, type GenerateOptions, type Message, type OutboundContentBlock, type StreamChunk, type TokenUsage } from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { NO_RESOLVED_IMAGES, SUPPORTED_IMAGE_MEDIA_TYPES, attachmentLabel, imageBlockToInline, offloadOldestRequestImages, resolveRequestImages, unavailableImageText, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import { defaultGrokSettings, type GrokSettings } from './token-store.ts'
import { resolveGrokModel, type GrokModelEntry } from './model-catalog.ts'
import { GROK_MODEL_CATALOG } from './model-catalog.ts'
import type { GrokCacheUsage } from './cache-stats.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const GROK_MAX_REQUEST_IMAGE_BYTES = 48 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
const asString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
const clean = (text: string): string => text.replace(/\0/g, '')
const numberOr = (value: unknown, fallback = 0): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
function safeJson(text: string): unknown { try { return JSON.parse(text) as unknown } catch { return undefined } }
function argsText(value: unknown): string { if (typeof value === 'string') return value; if (value === undefined || value === null) return '{}'; try { return JSON.stringify(value) } catch { return '{}' } }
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

export function offloadOldestGrokRequestImages(options: GenerateOptions, images: ResolvedRequestImages = NO_RESOLVED_IMAGES): GenerateOptions {
  return offloadOldestRequestImages(options, GROK_MAX_REQUEST_IMAGE_BYTES, images)
}
type WireBlock = Record<string, unknown>
type WireMessage = Record<string, unknown>

function replayAssistantReasoning(message: Message, model: string): string | null {
  const state = isRecord(message.source?.replayState) ? message.source.replayState : undefined
  const response = isRecord(state?.response) ? state.response : undefined
  if (response?.provider !== PROVIDER_ID || response.model !== model) return null
  const parts: string[] = []
  for (const block of message.content) {
    if (!isRecord(block) || block.type !== 'reasoning') continue
    if (typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.length === 0 ? null : parts.join('')
}
function leadingInstructionEndIndex(messages: readonly Message[]): number { let end = 0; while (end < messages.length && (messages[end]?.role === 'system' || messages[end]?.role === 'developer')) end += 1; return end }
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
const isToolResult = (message: Message): boolean => message.source?.kind === 'tool'
function imageBlock(block: Record<string, unknown>, images: ResolvedRequestImages, supportsImages: boolean): WireBlock {
  const inline = supportsImages ? imageBlockToInline(block, images) : undefined
  if (inline === undefined || !SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) return { type: 'text', text: supportsImages ? unavailableImageText(block) : '[image omitted: selected model does not declare image input.]' }
  return { type: 'image_url', image_url: { url: 'data:' + inline.mediaType + ';base64,' + inline.data, detail: 'auto' } }
}
function userBlocks(message: Message, images: ResolvedRequestImages, supportsImages: boolean): WireBlock[] {
  const out: WireBlock[] = []
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') out.push({ type: 'text', text: clean(block.text) })
    else if (block.type === 'image') out.push(imageBlock(block, images, supportsImages))
    else if (block.type === 'tool-result') out.push({ type: 'text', text: textOf(block.content) })
  }
  return out
}
function toolResultImages(content: unknown, images: ResolvedRequestImages, supportsImages: boolean): WireBlock[] {
  if (!Array.isArray(content)) return []
  const out: WireBlock[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') out.push(imageBlock(block, images, supportsImages))
    else if (block.type === 'tool-result') out.push(...toolResultImages(block.content, images, supportsImages))
  }
  return out
}

export function buildGrokChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: GrokSettings = defaultGrokSettings(),
  entries: readonly GrokModelEntry[] = GROK_MODEL_CATALOG,
): Record<string, unknown> {
  const entry = resolveGrokModel(entries, options.model)
  const messages: WireMessage[] = []
  const system = leadingSystemText(options)
  if (system !== '') messages.push({ role: 'system', content: system })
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
    if (isToolResult(message)) {
      const imageParts: WireBlock[] = []
      while (index < conversation.length && isToolResult(conversation[index])) {
        const current = conversation[index]
        const first = current.content[0]
        const callId = isRecord(first) && typeof first.toolCallId === 'string' ? first.toolCallId : ''
        messages.push({ role: 'tool', tool_call_id: callId, content: textOf(current.content) })
        imageParts.push(...toolResultImages(current.content, images, entry.supportsImages))
        index += 1
      }
      index -= 1
      if (imageParts.length > 0) messages.push({ role: 'user', content: imageParts })
      continue
    }
    if (message.role === 'assistant') {
      const text: string[] = []
      const calls: WireMessage[] = []
      for (const block of message.content) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') text.push(clean(block.text))
        else if (block.type === 'tool-call' && typeof block.name === 'string') calls.push({ id: typeof block.id === 'string' ? block.id : 'call_' + calls.length, type: 'function', function: { name: block.name, arguments: argsText(block.arguments) } })
      }
      const reasoning = replayAssistantReasoning(message, options.model)
      if (text.join('') !== '' || calls.length > 0 || reasoning !== null) messages.push({
        role: 'assistant',
        content: text.join(''),
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
        ...(reasoning === null ? {} : { reasoning_content: reasoning }),
      })
      continue
    }
    const content = userBlocks(message, images, entry.supportsImages)
    if (content.length > 0) messages.push({ role: 'user', content })
  }
  const requested = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== '' ? options.reasoningEffort.trim() : settings.defaultReasoningEffort
  const effort = requested !== null && entry.reasoningEfforts.includes(requested as typeof entry.reasoningEfforts[number]) ? requested : null
  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(effort === null ? {} : { reasoning_effort: effort }),
    ...(options.tools !== undefined && options.tools.length > 0 ? {
      tools: options.tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: stripMetaSchema(tool.parameters) } })),
      ...(entry.supportsTools ? { tool_choice: 'auto', parallel_tool_calls: true } : {}),
    } : {}),
  }
}

export interface GrokParsedUsage { promptTokens: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number }
export function parseGrokUsage(raw: unknown): GrokParsedUsage | undefined {
  if (!isRecord(raw)) return undefined
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {}
  const promptTokens = numberOr(raw.prompt_tokens, numberOr(raw.input_tokens))
  const cacheReadTokens = numberOr(promptDetails.cached_tokens, numberOr(raw.cached_prompt_text_tokens))
  const cacheWriteTokens = numberOr(promptDetails.cache_write_tokens)
  const completion = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : isRecord(raw.output_tokens_details) ? raw.output_tokens_details : {}
  return {
    promptTokens,
    inputTokens: Math.max(0, promptTokens - cacheReadTokens),
    outputTokens: numberOr(raw.completion_tokens, numberOr(raw.output_tokens)),
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: numberOr(completion.reasoning_tokens, numberOr(raw.reasoning_tokens)),
  }
}

interface OpenText { index: number; type: 'text' | 'reasoning'; text: string }
interface PendingTool { blockIndex: number; id: string; name: string; arguments: string; started: boolean }
export interface GrokStreamState {
  sessionId?: string
  model: string
  blocks: OutboundContentBlock[]
  current: OpenText | null
  toolCalls: Map<number, PendingTool>
  hasToolCall: boolean
  finishReason: string | null
  done: boolean
  finished: boolean
  sawUsage: boolean
  usage: GrokParsedUsage
}
const emptyUsage = (): GrokParsedUsage => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
export function createGrokStreamState(input: { sessionId?: string; model: string }): GrokStreamState {
  return { ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }), model: input.model, blocks: [], current: null, toolCalls: new Map(), hasToolCall: false, finishReason: null, done: false, finished: false, sawUsage: false, usage: emptyUsage() }
}
function closeCurrent(state: GrokStreamState): StreamChunk[] {
  const current = state.current
  if (current === null) return []
  const block = { type: current.type, text: current.text } as OutboundContentBlock
  state.blocks[current.index] = block
  state.current = null
  return [{ type: 'block-end', index: current.index, block }]
}
function closeTools(state: GrokStreamState): StreamChunk[] {
  const out: StreamChunk[] = []
  for (const [wireIndex, call] of [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    const block = { type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: call.arguments === '' ? '{}' : call.arguments } as OutboundContentBlock
    state.blocks[call.blockIndex] = block
    out.push({ type: 'block-end', index: call.blockIndex, block })
    state.toolCalls.delete(wireIndex)
  }
  return out
}
function openText(state: GrokStreamState, type: 'text' | 'reasoning'): { out: StreamChunk[]; block: OpenText } {
  const out = closeCurrent(state)
  const block: OpenText = { index: state.blocks.length, type, text: '' }
  state.current = block
  state.blocks.push({ type, text: '' } as OutboundContentBlock)
  out.push({ type: 'block-start', index: block.index, blockType: type })
  return { out, block }
}
function appendText(state: GrokStreamState, type: 'text' | 'reasoning', text: string): StreamChunk[] {
  const out = [...closeTools(state)]
  let block = state.current
  if (block === null || block.type !== type) { const opened = openText(state, type); out.push(...opened.out); block = opened.block }
  block.text += text
  out.push(type === 'reasoning' ? { type: 'reasoning-delta', index: block.index, text } : { type: 'text-delta', index: block.index, text })
  return out
}
function applyTool(state: GrokStreamState, entry: Record<string, unknown>): StreamChunk[] {
  const wireIndex = typeof entry.index === 'number' ? entry.index : 0
  const fn = isRecord(entry.function) ? entry.function : {}
  const out: StreamChunk[] = [...closeCurrent(state)]
  let call = state.toolCalls.get(wireIndex)
  if (call === undefined) {
    call = { blockIndex: state.blocks.length, id: asString(entry.id) ?? 'call_' + wireIndex, name: asString(fn.name) ?? '', arguments: '', started: false }
    state.blocks.push({ type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: '' } as OutboundContentBlock)
    state.toolCalls.set(wireIndex, call)
  } else {
    const id = asString(entry.id); if (id !== undefined && call.id === 'call_' + wireIndex) call.id = id
    const name = asString(fn.name); if (name !== undefined && name !== '') call.name = name
  }
  const delta = asString(fn.arguments) ?? ''
  call.arguments += delta
  if (!call.started) { call.started = true; state.hasToolCall = true; out.push({ type: 'block-start', index: call.blockIndex, blockType: 'tool-call' }) }
  out.push({ type: 'tool-call-delta', index: call.blockIndex, id: toToolCallId(call.id), ...(call.name === '' ? {} : { name: call.name }), argumentsDelta: delta })
  return out
}

export function feedGrokChatChunk(state: GrokStreamState, payload: unknown): StreamChunk[] {
  if (state.finished || !isRecord(payload)) return []
  if (isRecord(payload.error)) {
    const message = asString(payload.error.message) ?? 'unknown upstream error'
    throw new LlmError(PROVIDER_NAME + ' stream error: ' + message, isContextOverflow(payload.error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR')
  }
  const usage = parseGrokUsage(payload.usage)
  if (usage !== undefined) { state.sawUsage = true; state.usage = usage }
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const choice = isRecord(choices[0]) ? choices[0] : undefined
  const delta = isRecord(choice?.delta) ? choice.delta : undefined
  const out: StreamChunk[] = []
  if (delta !== undefined) {
    const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning)
    if (reasoning !== undefined && reasoning !== '') out.push(...appendText(state, 'reasoning', clean(reasoning)))
    const content = asString(delta.content)
    if (content !== undefined && content !== '') out.push(...appendText(state, 'text', clean(content)))
    const tools = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const entry of tools) if (isRecord(entry)) out.push(...applyTool(state, entry))
  }
  const finish = asString(choice?.finish_reason)
  if (finish !== undefined && finish !== '' && finish !== 'null') { state.finishReason = finish; out.push(...closeCurrent(state), ...closeTools(state)) }
  return out
}

function replayState(state: GrokStreamState): { response: unknown; blocks: unknown[] } | undefined {
  if (!state.blocks.some(block => block.type === 'reasoning')) return undefined
  return { response: { provider: PROVIDER_ID, model: state.model, form: 'full' }, blocks: state.blocks.map(block => block.type === 'reasoning' ? {} : null) }
}
function finishReason(state: GrokStreamState): FinishReason {
  if (state.finishReason === 'length' || state.finishReason === 'max_tokens') return { kind: 'max-tokens' }
  if (state.hasToolCall || state.finishReason === 'tool_calls' || state.finishReason === 'function_call') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}
export function streamGrokTokenUsage(state: GrokStreamState): TokenUsage {
  const usage = state.usage
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, ...(usage.cacheReadTokens > 0 ? { cacheReadTokens: usage.cacheReadTokens } : {}), ...(usage.reasoningTokens > 0 ? { reasoningTokens: usage.reasoningTokens } : {}) }
}
export function closeGrokStream(state: GrokStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = [...closeCurrent(state), ...closeTools(state)]
  if (state.sawUsage) out.push({ type: 'usage', usage: streamGrokTokenUsage(state) })
  const replay = replayState(state)
  out.push({ type: 'finish', reason: finishReason(state), ...(replay === undefined ? {} : { replayState: replay }) })
  return out
}
export function processGrokStreamLine(line: string, state: GrokStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || !trimmed.startsWith('data:')) return []
  const data = trimmed.slice(5).trim()
  if (data === '[DONE]') { state.done = true; return closeGrokStream(state) }
  if (data === '') return []
  return feedGrokChatChunk(state, safeJson(data))
}
export function assertGrokStreamComplete(state: GrokStreamState): void {
  if (!state.done && state.finishReason === null) throw new LlmError(PROVIDER_NAME + ' stream ended before its terminal event', 'TRANSPORT')
}
export function readGrokCacheUsage(state: GrokStreamState): GrokCacheUsage | undefined {
  if (!state.sawUsage) return undefined
  return { inputTokens: state.usage.inputTokens, outputTokens: state.usage.outputTokens, cacheReadTokens: state.usage.cacheReadTokens, cacheWriteTokens: state.usage.cacheWriteTokens, reasoningTokens: state.usage.reasoningTokens }
}
export function classifyGrokFailure(status: number, detail: string): LlmError {
  let parsed: unknown = undefined
  try { parsed = JSON.parse(detail) as unknown } catch { /* text below */ }
  const record = isRecord(parsed) ? parsed : undefined
  const error = isRecord(record?.error) ? record.error : record
  const message = asString(error?.message) ?? (detail.slice(0, 600) || 'HTTP ' + status)
  const code = status === 401 || status === 403 ? 'INVALID_CREDENTIAL'
    : status === 429 ? 'RATE_LIMIT'
    : status >= 500 ? 'SERVER'
    : (error !== undefined && isContextOverflow(error)) || /context.*(length|overflow)|maximum context/i.test(message) ? CONTEXT_OVERFLOW_CODE
    : 'PROVIDER_ERROR'
  return new LlmError(PROVIDER_NAME + ': ' + message, code)
}
