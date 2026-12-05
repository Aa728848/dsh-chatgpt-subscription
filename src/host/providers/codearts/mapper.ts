/** CodeArts Chat Completions wire mapping. No network I/O lives here. */
import { createHash } from 'node:crypto'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import {
  LlmError, extractSystemText, midConversationUpdateToUserMessage, type FinishReason, type GenerateOptions,
  type Message, type OutboundContentBlock, type StreamChunk, type TokenUsage,
} from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { chatReasoningReplayText, REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'
import { t } from '../../common/i18n/index.ts'
import {
  NO_RESOLVED_IMAGES, SUPPORTED_IMAGE_MEDIA_TYPES, attachmentLabel, imageBlockToInline,
  resolveRequestImages, unavailableImageText, type AttachmentImageReader, type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
const clean = (text: string): string => text.replace(/\0/g, '')
const CONCURRENCY_LIMIT_CODE = 'TM.00001041'
function isConcurrencyLimit(detail: string): boolean {
  return detail.includes(CONCURRENCY_LIMIT_CODE) || detail.includes('并发会话数已达上限')
}
function concurrencyLimitError(): LlmError {
  return new LlmError(t('sc.concurrencyLimit', { provider: PROVIDER_NAME }), 'RATE_LIMIT', { providerRetryAfterMs: 15_000 })
}
const asString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
function numberOr(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}
function safeJson(text: string): unknown { try { return JSON.parse(text) as unknown } catch { return undefined } }
function argsText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return '{}'
  try { return JSON.stringify(value) } catch { return '{}' }
}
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

function leadingSystemText(options: GenerateOptions): string {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(options.system)
  for (const message of options.messages) {
    if (message.role !== 'system' && message.role !== 'developer') break
    const text = extractSystemText(message.content, clean)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}
function isToolResult(message: Message): boolean { return message.source?.kind === 'tool' }

function wireUserContent(message: Message, images: ResolvedRequestImages, supportsImages: boolean): string | unknown[] {
  const parts: unknown[] = []
  let hasImage = false
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: clean(block.text) })
    else if (block.type === 'image') {
      const inline = supportsImages ? imageBlockToInline(block, images) : undefined
      if (inline === undefined || !SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
        parts.push({ type: 'text', text: supportsImages ? unavailableImageText(block) : '[image omitted: selected model does not declare image input.]' })
      } else {
        hasImage = true
        parts.push({ type: 'image_url', image_url: { url: 'data:' + inline.mediaType + ';base64,' + inline.data } })
      }
    } else if (block.type === 'tool-result') parts.push({ type: 'text', text: textOf(block.content) })
  }
  if (!hasImage) return parts.map(part => isRecord(part) && part.type === 'text' ? String(part.text) : '').join('')
  return parts
}

const CHAT_ID_RE = /^[0-9a-f]{32}$/
export function codeartsSessionId(chatId: string): string {
  return createHash('sha256').update('codearts-session:' + chatId).digest('hex').slice(0, 32)
}
export function deriveCodeartsChatId(options: GenerateOptions): string {
  // Seed examples are identical across conversations. Anchoring on one would
  // give every seeded session the same upstream chat_id and cache key.
  const firstUser = options.messages.find(message => message.role === 'user'
    && (message.source as { kind?: string } | undefined)?.kind !== REASONING_SEED_SOURCE_KIND)
  const anchor = firstUser === undefined ? '' : textOf(firstUser.content)
  const tools = options.tools !== undefined && options.tools.length > 0 ? '\u0000tools' : ''
  if (anchor === '' && typeof options.sessionId === 'string' && CHAT_ID_RE.test(options.sessionId)) return options.sessionId
  return createHash('sha256').update('user\u0000' + anchor + tools).digest('hex').slice(0, 32)
}

export interface CodeartsRequestBuild {
  body: Record<string, unknown>
  chatId: string
  sessionId: string
  /** Present when the prompt alone cannot fit; the adapter must fail without sending. */
  error?: string
}

export function buildCodeartsChatRequest(
  options: GenerateOptions,
  model: { id: string; contextWindow: number; maxOutputTokens: number; supportsImages: boolean },
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
): CodeartsRequestBuild {
  const messages: Record<string, unknown>[] = []
  const system = leadingSystemText(options)
  if (system !== '') messages.push({ role: 'system', content: system })
  let sawLeading = false
  let toolCallIndex = 0
  for (const message of options.messages) {
    if (!sawLeading && (message.role === 'system' || message.role === 'developer')) continue
    sawLeading = true
    if (message.role === 'system' || message.role === 'developer') {
      const reminder = midConversationUpdateToUserMessage(message, clean)
      if (reminder !== undefined) messages.push({ role: 'user', content: textOf(reminder.content) })
      continue
    }
    if (isToolResult(message)) {
      const first = message.content[0]
      const callId = isRecord(first) && typeof first.toolCallId === 'string' ? first.toolCallId : ''
      messages.push({ role: 'tool', tool_call_id: callId, content: textOf(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      const text: string[] = []
      const calls: Record<string, unknown>[] = []
      for (const block of message.content) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') text.push(clean(block.text))
        else if (block.type === 'tool-call' && typeof block.name === 'string') calls.push({
          id: typeof block.id === 'string' ? block.id : 'call_' + toolCallIndex++,
          type: 'function', function: { name: block.name, arguments: argsText(block.arguments) },
        })
      }
      // CodeArts accepts `reasoning_content` on assistant history: the seed turn
      // uses it to carry the concise-thinking example, and a DeepSeek model's own
      // reasoning is replayed only when provider and model both match exactly.
      const replay = chatReasoningReplayText(message, PROVIDER_ID, model.id)
      if (text.join('') !== '' || calls.length > 0 || replay !== null) messages.push({
        role: 'assistant', content: text.join(''), ...(calls.length === 0 ? {} : { tool_calls: calls }),
        ...(replay === null ? {} : { reasoning_content: replay }),
      })
      continue
    }
    const content = wireUserContent(message, images, model.supportsImages)
    if (content !== '') messages.push({ role: 'user', content })
  }
  const requestedEffort = typeof options.reasoningEffort === 'string' ? options.reasoningEffort : undefined
  const body: Record<string, unknown> = {
    model: model.id,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(requestedEffort === undefined ? {} : { reasoning_effort: requestedEffort }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(options.tools !== undefined && options.tools.length > 0 ? {
      tools: options.tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: stripMetaSchema(tool.parameters) } })),
      tool_choice: 'auto', parallel_tool_calls: true,
    } : {}),
  }
  const chatId = deriveCodeartsChatId(options)
  body.chat_id = chatId
  body.prompt_cache_key = chatId
  body.tool_stream = true
  if (options.maxTokens !== undefined) body.max_tokens = Math.min(options.maxTokens, model.maxOutputTokens)
  return { body, chatId, sessionId: codeartsSessionId(chatId) }
}

export interface CodeartsParsedUsage {
  promptTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  reasoningTokens: number
}
export function parseCodeartsUsage(raw: unknown): CodeartsParsedUsage | undefined {
  if (!isRecord(raw)) return undefined
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const promptTokens = numberOr(raw.prompt_tokens)
  const cacheReadTokens = numberOr(details.cached_tokens)
  return {
    promptTokens, cacheReadTokens,
    inputTokens: Math.max(0, promptTokens - cacheReadTokens),
    outputTokens: numberOr(raw.completion_tokens),
    reasoningTokens: numberOr(isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details.reasoning_tokens : raw.reasoning_tokens),
  }
}

interface OpenText { index: number; type: 'text' | 'reasoning'; text: string }
interface PendingTool { blockIndex: number; id: string; name: string; arguments: string; started: boolean }
export interface CodeartsStreamState {
  model: string
  blocks: OutboundContentBlock[]
  current: OpenText | null
  toolCalls: Map<number, PendingTool>
  hasToolCall: boolean
  finishReason: string | null
  done: boolean
  finished: boolean
  sawUsage: boolean
  usage: CodeartsParsedUsage
  lastLegacyText: string
}
const emptyUsage = (): CodeartsParsedUsage => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 })
export function createCodeartsStreamState(model: string): CodeartsStreamState {
  return {
    model, blocks: [], current: null, toolCalls: new Map(), hasToolCall: false,
    finishReason: null, done: false, finished: false, sawUsage: false, usage: emptyUsage(), lastLegacyText: '',
  }
}
function closeCurrent(state: CodeartsStreamState): StreamChunk[] {
  const current = state.current
  if (current === null) return []
  const block = { type: current.type, text: current.text } as OutboundContentBlock
  state.blocks[current.index] = block
  state.current = null
  return [{ type: 'block-end', index: current.index, block }]
}
function closeTools(state: CodeartsStreamState): StreamChunk[] {
  const out: StreamChunk[] = []
  for (const [wireIndex, call] of [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    const block = { type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: call.arguments === '' ? '{}' : call.arguments } as OutboundContentBlock
    state.blocks[call.blockIndex] = block
    out.push({ type: 'block-end', index: call.blockIndex, block })
    state.toolCalls.delete(wireIndex)
  }
  return out
}
function openText(state: CodeartsStreamState, type: 'text' | 'reasoning'): { out: StreamChunk[]; block: OpenText } {
  const out = closeCurrent(state)
  const block: OpenText = { index: state.blocks.length, type, text: '' }
  state.current = block
  state.blocks.push({ type, text: '' } as OutboundContentBlock)
  out.push({ type: 'block-start', index: block.index, blockType: type })
  return { out, block }
}
function appendText(state: CodeartsStreamState, type: 'text' | 'reasoning', text: string): StreamChunk[] {
  const out = [...closeTools(state)]
  let block = state.current
  if (block === null || block.type !== type) {
    const opened = openText(state, type)
    out.push(...opened.out)
    block = opened.block
  }
  block.text += text
  out.push(type === 'reasoning' ? { type: 'reasoning-delta', index: block.index, text } : { type: 'text-delta', index: block.index, text })
  return out
}
function applyTool(state: CodeartsStreamState, entry: Record<string, unknown>): StreamChunk[] {
  const wireIndex = typeof entry.index === 'number' ? entry.index : 0
  const fn = isRecord(entry.function) ? entry.function : {}
  const out: StreamChunk[] = [...closeCurrent(state)]
  let call = state.toolCalls.get(wireIndex)
  if (call === undefined) {
    call = { blockIndex: state.blocks.length, id: asString(entry.id) ?? 'call_' + wireIndex, name: asString(fn.name) ?? '', arguments: '', started: false }
    state.blocks.push({ type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: '' } as OutboundContentBlock)
    state.toolCalls.set(wireIndex, call)
  } else {
    const id = asString(entry.id)
    if (id !== undefined && call.id === 'call_' + wireIndex) call.id = id
    const name = asString(fn.name)
    if (name !== undefined && name !== '') call.name = name
  }
  const delta = asString(fn.arguments) ?? ''
  call.arguments += delta
  if (!call.started) {
    call.started = true
    state.hasToolCall = true
    out.push({ type: 'block-start', index: call.blockIndex, blockType: 'tool-call' })
  }
  out.push({ type: 'tool-call-delta', index: call.blockIndex, id: toToolCallId(call.id), ...(call.name === '' ? {} : { name: call.name }), argumentsDelta: delta })
  return out
}

function feedOpenAI(state: CodeartsStreamState, payload: Record<string, unknown>): StreamChunk[] {
  const usage = parseCodeartsUsage(payload.usage)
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
    for (const entry of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) if (isRecord(entry)) out.push(...applyTool(state, entry))
  }
  const finish = asString(choice?.finish_reason)
  if (finish !== undefined && finish !== '' && finish !== 'null') {
    state.finishReason = finish
    out.push(...closeCurrent(state), ...closeTools(state))
  }
  return out
}

export function feedCodeartsPayload(state: CodeartsStreamState, payload: unknown): StreamChunk[] {
  if (state.finished || !isRecord(payload)) return []
  if (isRecord(payload.error)) {
    const message = asString(payload.error.message) ?? 'unknown upstream error'
    if (isConcurrencyLimit(message)) throw concurrencyLimitError()
    throw new LlmError(PROVIDER_NAME + ' stream error: ' + message, isContextOverflow(payload.error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR')
  }
  const errorCode = asString(payload.error_code)
  if (errorCode !== undefined && errorCode !== '' && errorCode !== '0') {
    const detail = errorCode + ': ' + (asString(payload.error_msg) ?? 'upstream error')
    if (isConcurrencyLimit(detail)) throw concurrencyLimitError()
    throw new LlmError(PROVIDER_NAME + ': ' + detail, isContextOverflow(detail) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR')
  }
  if (Array.isArray(payload.choices)) return feedOpenAI(state, payload)
  const out: StreamChunk[] = []
  const delta = isRecord(payload.delta) ? asString(payload.delta.content) : undefined
  if (delta !== undefined && delta !== '') out.push(...appendText(state, 'text', clean(delta)))
  const cumulative = asString(payload.text)
  if (cumulative !== undefined && cumulative !== '[DONE]') {
    if (cumulative.length > state.lastLegacyText.length && cumulative.startsWith(state.lastLegacyText)) {
      out.push(...appendText(state, 'text', clean(cumulative.slice(state.lastLegacyText.length))))
    }
    state.lastLegacyText = cumulative
  }
  return out
}

function finishReason(state: CodeartsStreamState): FinishReason {
  if (state.finishReason === 'length' || state.finishReason === 'max_tokens') return { kind: 'max-tokens' }
  if (state.hasToolCall || state.finishReason === 'tool_calls' || state.finishReason === 'function_call') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}
export function codeartsTokenUsage(state: CodeartsStreamState): TokenUsage {
  return {
    inputTokens: state.usage.inputTokens, outputTokens: state.usage.outputTokens,
    ...(state.usage.cacheReadTokens > 0 ? { cacheReadTokens: state.usage.cacheReadTokens } : {}),
    ...(state.usage.reasoningTokens > 0 ? { reasoningTokens: state.usage.reasoningTokens } : {}),
  }
}
export function closeCodeartsStream(state: CodeartsStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = [...closeCurrent(state), ...closeTools(state)]
  if (state.sawUsage) out.push({ type: 'usage', usage: codeartsTokenUsage(state) })
  out.push({ type: 'finish', reason: finishReason(state) })
  return out
}
export function processCodeartsStreamLine(line: string, state: CodeartsStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || !trimmed.startsWith('data:')) return []
  const data = trimmed.slice(5).trim()
  if (data === '[DONE]') { state.done = true; return closeCodeartsStream(state) }
  if (data === '') return []
  return feedCodeartsPayload(state, safeJson(data))
}
export function assertCodeartsStreamComplete(state: CodeartsStreamState): void {
  if (!state.done && state.finishReason === null) throw new LlmError(PROVIDER_NAME + ' stream ended before its terminal event', 'TRANSPORT')
}
export function classifyCodeartsFailure(status: number, detail: string): LlmError {
  let parsed: unknown
  try { parsed = JSON.parse(detail) as unknown } catch { parsed = undefined }
  const record = isRecord(parsed) ? parsed : undefined
  const error = isRecord(record?.error) ? record.error : record
  const message = asString(error?.message) ?? detail.slice(0, 600) ?? 'HTTP ' + status
  if (isConcurrencyLimit(detail)) return concurrencyLimitError()
  const code = status === 401 || status === 403 ? 'INVALID_CREDENTIAL'
    : status === 402 ? 'QUOTA_EXCEEDED'
    : status === 429 ? 'RATE_LIMIT'
    : status >= 500 ? 'SERVER'
    : (error !== undefined && isContextOverflow(error)) || /context.*(length|overflow)|maximum context/i.test(message) ? CONTEXT_OVERFLOW_CODE
    : 'PROVIDER_ERROR'
  return new LlmError(PROVIDER_NAME + ': ' + message, code)
}

