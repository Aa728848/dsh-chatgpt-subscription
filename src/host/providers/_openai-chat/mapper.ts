/**
 * Parameterized Chat Completions wire mapper shared across single-key OpenAI-compatible
 * provider lines (both plain `reasoning_content` and extended encrypted-replay variants).
 */
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import {
  LlmError,
  extractSystemText,
  midConversationUpdateToUserMessage,
  type FinishReason,
  type GenerateOptions,
  type Message,
  type OutboundContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  asString,
  isRecord,
  nonNegativeNumber,
  safeJsonParse,
  stripNul,
  toolArgsText,
} from '../../common/json-utils.ts'
import {
  NO_RESOLVED_IMAGES,
  SUPPORTED_IMAGE_MEDIA_TYPES,
  attachmentLabel,
  imageBlockToInline,
  offloadOldestRequestImages,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import type { BasicCacheUsage, ExtendedCacheUsage } from '../../common/cache-stats-tracker.ts'

export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 48 * 1024 * 1024
export type WireBlock = Record<string, unknown>
export type WireMessage = Record<string, unknown>

const OVERFLOW_FALLBACK_RE = /context.*(length|overflow)|maximum context/i

function textOf(content: unknown): string {
  if (typeof content === 'string') return stripNul(content)
  if (!Array.isArray(content)) return ''
  let out = ''
  for (let i = 0; i < content.length; i++) {
    const block = content[i]
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') out += stripNul(block.text)
    else if (block.type === 'tool-result') out += textOf(block.content)
    else if (block.type === 'image') out += '[image: ' + (attachmentLabel(block) ?? 'attached image') + ']'
  }
  return out
}

function leadingInstructionEndIndex(messages: readonly Message[]): number {
  let end = 0
  while (end < messages.length && (messages[end]?.role === 'system' || messages[end]?.role === 'developer')) end += 1
  return end
}

function leadingSystemText(options: GenerateOptions): string {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(options.system)
  const leadingEnd = leadingInstructionEndIndex(options.messages)
  for (let i = 0; i < leadingEnd; i += 1) {
    const text = extractSystemText(options.messages[i]!.content, stripNul)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}

const isToolResult = (message: Message): boolean => message.source?.kind === 'tool'

function collectConversation(options: GenerateOptions): Message[] {
  const leadingEnd = leadingInstructionEndIndex(options.messages)
  const conversation: Message[] = []
  for (let i = leadingEnd; i < options.messages.length; i += 1) {
    const message = options.messages[i]!
    if (message.role !== 'system' && message.role !== 'developer') {
      conversation.push(message)
      continue
    }
    const reminder = midConversationUpdateToUserMessage(message, stripNul)
    if (reminder !== undefined) conversation.push(reminder)
  }
  return conversation
}

function buildImageBlock(
  block: Record<string, unknown>,
  images: ResolvedRequestImages,
  imageDetail: string,
  supportsImages: boolean,
  visualBudget?: { enabled: boolean; maxPixels: number | null },
): WireBlock {
  const inline = supportsImages ? imageBlockToInline(block, images) : undefined
  if (inline === undefined || !SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
    return { type: 'text', text: supportsImages ? unavailableImageText(block) : '[image omitted: selected model does not declare image input.]' }
  }
  const url = 'data:' + inline.mediaType + ';base64,' + inline.data
  if (visualBudget !== undefined) {
    if (!visualBudget.enabled) return { type: 'image_url', image_url: { url } }
    return {
      type: 'image_url',
      image_url: { url, detail: imageDetail },
      ...(visualBudget.maxPixels === null ? {} : { max_pixels: visualBudget.maxPixels }),
    }
  }
  return { type: 'image_url', image_url: { url, detail: imageDetail } }
}

function collectToolResultImages(
  content: unknown,
  images: ResolvedRequestImages,
  imageDetail: string,
  supportsImages: boolean,
  visualBudget?: { enabled: boolean; maxPixels: number | null },
): WireBlock[] {
  if (!Array.isArray(content)) return []
  const out: WireBlock[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') out.push(buildImageBlock(block, images, imageDetail, supportsImages, visualBudget))
    else if (block.type === 'tool-result') out.push(...collectToolResultImages(block.content, images, imageDetail, supportsImages, visualBudget))
  }
  return out
}

function mapUserBlocks(
  message: Message,
  images: ResolvedRequestImages,
  imageDetail: string,
  supportsImages: boolean,
  supportsVideo: boolean,
  visualBudget?: { enabled: boolean; maxPixels: number | null },
): WireBlock[] {
  const out: WireBlock[] = []
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') out.push({ type: 'text', text: stripNul(block.text) })
    else if (block.type === 'image') out.push(buildImageBlock(block, images, imageDetail, supportsImages, visualBudget))
    else if (supportsVideo && (String(block.type) === 'video_url' || block.type === 'video')) {
      const url = asString(block.url) ?? (isRecord(block.video_url) ? asString(block.video_url.url) : undefined)
      if (url !== undefined) out.push({ type: 'video_url', video_url: { url } })
    } else if (block.type === 'tool-result') out.push({ type: 'text', text: textOf(block.content) })
  }
  return out
}

function mapTools(options: GenerateOptions, includeToolChoice: boolean): Record<string, unknown> {
  if (options.tools === undefined || options.tools.length === 0) return {}
  return {
    tools: options.tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: stripMetaSchema(tool.parameters) },
    })),
    ...(includeToolChoice ? { tool_choice: 'auto', parallel_tool_calls: true } : {}),
  }
}

function mapAssistantCalls(message: Message): { text: string; calls: WireMessage[] } {
  const text: string[] = []
  const calls: WireMessage[] = []
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') text.push(stripNul(block.text))
    else if (block.type === 'tool-call' && typeof block.name === 'string') {
      calls.push({
        id: typeof block.id === 'string' ? block.id : 'call_' + calls.length,
        type: 'function',
        function: { name: block.name, arguments: toolArgsText(block.arguments) },
      })
    }
  }
  return { text: text.join(''), calls }
}

interface OpenText { index: number; type: 'text' | 'reasoning'; text: string }
interface PendingTool { blockIndex: number; id: string; name: string; arguments: string; started: boolean }

interface BaseStreamState {
  blocks: OutboundContentBlock[]
  current: OpenText | null
  toolCalls: Map<number, PendingTool>
  hasToolCall: boolean
  finishReason: string | null
  done: boolean
  finished: boolean
  sawUsage: boolean
}

function closeCurrent(state: BaseStreamState): StreamChunk[] {
  const current = state.current
  if (current === null) return []
  const block = { type: current.type, text: current.text } as OutboundContentBlock
  state.blocks[current.index] = block
  state.current = null
  return [{ type: 'block-end', index: current.index, block }]
}

function closeTools(state: BaseStreamState): StreamChunk[] {
  if (state.toolCalls.size === 0) return []
  const out: StreamChunk[] = []
  for (const [wireIndex, call] of [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    const block = { type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: call.arguments === '' ? '{}' : call.arguments } as OutboundContentBlock
    state.blocks[call.blockIndex] = block
    out.push({ type: 'block-end', index: call.blockIndex, block })
    state.toolCalls.delete(wireIndex)
  }
  return out
}

function openText(state: BaseStreamState, type: 'text' | 'reasoning'): { out: StreamChunk[]; block: OpenText } {
  const out = closeCurrent(state)
  const block: OpenText = { index: state.blocks.length, type, text: '' }
  state.current = block
  state.blocks.push({ type, text: '' } as OutboundContentBlock)
  out.push({ type: 'block-start', index: block.index, blockType: type })
  return { out, block }
}

function appendText(state: BaseStreamState, type: 'text' | 'reasoning', text: string): StreamChunk[] {
  const out = closeTools(state)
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

function applyTool(state: BaseStreamState, entry: Record<string, unknown>): StreamChunk[] {
  const wireIndex = typeof entry.index === 'number' ? entry.index : 0
  const fn = isRecord(entry.function) ? entry.function : {}
  const out = closeCurrent(state)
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

function finishReasonOf(state: BaseStreamState): FinishReason {
  if (state.finishReason === 'length' || state.finishReason === 'max_tokens') return { kind: 'max-tokens' }
  if (state.hasToolCall || state.finishReason === 'tool_calls' || state.finishReason === 'function_call') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

export function classifyOpenAiChatFailure(
  providerName: string,
  status: number,
  detail: string,
  authFailOn403: boolean,
): LlmError {
  const parsed = safeJsonParse(detail)
  const record = isRecord(parsed) ? parsed : undefined
  const error = isRecord(record?.error) ? record.error : record
  const rawMessage = detail.slice(0, 600)
  const message = asString(error?.message) ?? (authFailOn403 ? (rawMessage || 'HTTP ' + status) : rawMessage)
  const code = status === 401 || (authFailOn403 && status === 403) ? 'INVALID_CREDENTIAL'
    : status === 429 ? 'RATE_LIMIT'
    : status >= 500 ? 'SERVER'
    : (error !== undefined && isContextOverflow(error)) || OVERFLOW_FALLBACK_RE.test(message) ? CONTEXT_OVERFLOW_CODE
    : 'PROVIDER_ERROR'
  return new LlmError(providerName + ': ' + message, code)
}

function readSseData(line: string, finished: boolean): string | null {
  if (finished) return null
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  return trimmed.slice(5).trim()
}

// ---------------------------------------------------------------------------
// Standard single-key Chat Completions mapper (Ark, Qianfan, TokenHub, LongCat, ATP)
// ---------------------------------------------------------------------------

export interface StandardModelEntry {
  readonly supportsImages: boolean
  readonly reasoningEfforts: readonly string[]
  readonly automaticRouting?: boolean
  readonly supportsTools?: boolean
}

export interface StandardChatSettings {
  readonly imageDetail: string
  readonly defaultReasoningEffort: string | null
}

export interface StandardParsedUsage {
  promptTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  reasoningTokens: number
}

export interface StandardParsedUsageWithWrite extends StandardParsedUsage {
  cacheWriteTokens: number
}

export interface StandardStreamState<TUsage extends StandardParsedUsage = StandardParsedUsage> extends BaseStreamState {
  sessionId?: string
  model: string
  usage: TUsage
}

export interface StandardChatMapperConfig<TUsage extends StandardParsedUsage> {
  readonly providerId: string
  readonly providerName: string
  readonly maxImageBytes?: number
  readonly parseUsage: (raw: unknown) => TUsage | undefined
  readonly emptyUsage: () => TUsage
  readonly cacheWriteOf: (usage: TUsage) => number
  readonly thinkingField: (requested: string | null, entry: StandardModelEntry) => { sent: boolean; fields: Record<string, unknown> }
  readonly includeToolChoice?: (entry: StandardModelEntry) => boolean
}

export function parseStandardUsage(raw: unknown): StandardParsedUsage | undefined {
  if (!isRecord(raw)) return undefined
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const promptTokens = nonNegativeNumber(raw.prompt_tokens)
  const cacheReadTokens = nonNegativeNumber(details.cached_tokens)
  const completion = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : {}
  return {
    promptTokens,
    inputTokens: Math.max(0, promptTokens - cacheReadTokens),
    outputTokens: nonNegativeNumber(raw.completion_tokens),
    cacheReadTokens,
    reasoningTokens: nonNegativeNumber(completion.reasoning_tokens, nonNegativeNumber(raw.reasoning_tokens)),
  }
}

export function parseStandardUsageWithWrite(raw: unknown, allowCreationAlias: boolean): StandardParsedUsageWithWrite | undefined {
  const base = parseStandardUsage(raw)
  if (base === undefined) return undefined
  const details = isRecord((raw as Record<string, unknown>).prompt_tokens_details)
    ? (raw as Record<string, unknown>).prompt_tokens_details as Record<string, unknown>
    : {}
  const fallback = allowCreationAlias ? nonNegativeNumber(details.cache_creation_input_tokens) : 0
  return { ...base, cacheWriteTokens: nonNegativeNumber(details.cache_write_tokens, fallback) }
}

export function binaryThinkingField(
  requested: string | null,
  entry: StandardModelEntry,
  mode: 'object' | 'enable_thinking' = 'object',
): { sent: boolean; fields: Record<string, unknown> } {
  const effort = requested !== null && (requested === 'none' || requested === 'high') ? requested : null
  const sent = effort !== null && entry.reasoningEfforts.length > 0
  if (!sent) return { sent: false, fields: {} }
  return {
    sent: true,
    fields: mode === 'enable_thinking'
      ? { enable_thinking: effort !== 'none' }
      : { thinking: { type: effort === 'none' ? 'disabled' : 'enabled' } },
  }
}

export function createStandardChatMapper<TUsage extends StandardParsedUsage>(config: StandardChatMapperConfig<TUsage>) {
  const maxImageBytes = config.maxImageBytes ?? DEFAULT_MAX_REQUEST_IMAGE_BYTES
  const includeToolChoice = config.includeToolChoice ?? ((entry: StandardModelEntry) => !entry.automaticRouting)

  function replayPlainReasoning(message: Message, model: string): string | null {
    const state = isRecord(message.source?.replayState) ? message.source.replayState : undefined
    const response = isRecord(state?.response) ? state.response : undefined
    if (response?.provider !== config.providerId || response.model !== model) return null
    const parts: string[] = []
    for (const block of message.content) {
      if (isRecord(block) && block.type === 'reasoning' && typeof block.text === 'string' && block.text !== '') {
        parts.push(block.text)
      }
    }
    return parts.length === 0 ? null : parts.join('')
  }

  function buildRequest(
    options: GenerateOptions,
    entry: StandardModelEntry,
    images: ResolvedRequestImages,
    settings: StandardChatSettings,
    extra: { cacheParams?: Record<string, unknown>; transformMessages?: (messages: WireMessage[]) => number } = {},
  ): { body: Record<string, unknown>; thinkingSent: boolean; cacheMarkers: number } {
    const messages: WireMessage[] = []
    const system = leadingSystemText(options)
    if (system !== '') messages.push({ role: 'system', content: system })
    const conversation = collectConversation(options)
    for (let i = 0; i < conversation.length; i += 1) {
      const message = conversation[i]!
      if (isToolResult(message)) {
        const imageParts: WireBlock[] = []
        while (i < conversation.length && isToolResult(conversation[i]!)) {
          const current = conversation[i]!
          const first = current.content[0]
          const callId = isRecord(first) && typeof first.toolCallId === 'string' ? first.toolCallId : ''
          messages.push({ role: 'tool', tool_call_id: callId, content: textOf(current.content) })
          imageParts.push(...collectToolResultImages(current.content, images, settings.imageDetail, entry.supportsImages))
          i += 1
        }
        i -= 1
        if (imageParts.length > 0) messages.push({ role: 'user', content: imageParts })
        continue
      }
      if (message.role === 'assistant') {
        const { text, calls } = mapAssistantCalls(message)
        const reasoning = replayPlainReasoning(message, options.model)
        if (text !== '' || calls.length > 0 || reasoning !== null) {
          messages.push({
            role: 'assistant',
            content: text,
            ...(calls.length > 0 ? { tool_calls: calls } : {}),
            ...(reasoning === null ? {} : { reasoning_content: reasoning }),
          })
        }
        continue
      }
      const content = mapUserBlocks(message, images, settings.imageDetail, entry.supportsImages, false)
      if (content.length > 0) messages.push({ role: 'user', content })
    }
    const cacheMarkers = extra.transformMessages ? extra.transformMessages(messages) : 0
    const requested = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
      ? options.reasoningEffort.trim()
      : settings.defaultReasoningEffort
    const thinking = config.thinkingField(requested, entry)
    const body: Record<string, unknown> = {
      model: options.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
      ...mapTools(options, includeToolChoice(entry)),
      ...thinking.fields,
      ...extra.cacheParams,
    }
    return { body, thinkingSent: thinking.sent, cacheMarkers }
  }

  function createStreamState(input: { sessionId?: string; model: string }): StandardStreamState<TUsage> {
    return {
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      model: input.model,
      blocks: [],
      current: null,
      toolCalls: new Map(),
      hasToolCall: false,
      finishReason: null,
      done: false,
      finished: false,
      sawUsage: false,
      usage: config.emptyUsage(),
    }
  }

  function feedChunk(state: StandardStreamState<TUsage>, payload: unknown): StreamChunk[] {
    if (state.finished || !isRecord(payload)) return []
    if (isRecord(payload.error)) {
      const message = asString(payload.error.message) ?? 'unknown upstream error'
      throw new LlmError(config.providerName + ' stream error: ' + message, isContextOverflow(payload.error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR')
    }
    const usage = config.parseUsage(payload.usage)
    if (usage !== undefined) { state.sawUsage = true; state.usage = usage }
    const choices = Array.isArray(payload.choices) ? payload.choices : []
    const choice = isRecord(choices[0]) ? choices[0] : undefined
    const delta = isRecord(choice?.delta) ? choice.delta : undefined
    const out: StreamChunk[] = []
    if (delta !== undefined) {
      const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning)
      if (reasoning !== undefined && reasoning !== '') out.push(...appendText(state, 'reasoning', stripNul(reasoning)))
      const content = asString(delta.content)
      if (content !== undefined && content !== '') out.push(...appendText(state, 'text', stripNul(content)))
      const tools = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
      for (const entry of tools) if (isRecord(entry)) out.push(...applyTool(state, entry))
    }
    const finish = asString(choice?.finish_reason)
    if (finish !== undefined && finish !== '' && finish !== 'null') {
      state.finishReason = finish
      out.push(...closeCurrent(state), ...closeTools(state))
    }
    return out
  }

  function streamTokenUsage(state: StandardStreamState<TUsage>): TokenUsage {
    const usage = state.usage
    return {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(usage.cacheReadTokens > 0 ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.reasoningTokens > 0 ? { reasoningTokens: usage.reasoningTokens } : {}),
    }
  }

  function closeStream(state: StandardStreamState<TUsage>): StreamChunk[] {
    if (state.finished) return []
    state.finished = true
    const out = [...closeCurrent(state), ...closeTools(state)]
    if (state.sawUsage) out.push({ type: 'usage', usage: streamTokenUsage(state) })
    const replay = state.blocks.some(block => block.type === 'reasoning')
      ? {
        response: { provider: config.providerId, model: state.model, form: 'full' },
        blocks: state.blocks.map(block => block.type === 'reasoning' ? {} : null),
      }
      : undefined
    out.push({ type: 'finish', reason: finishReasonOf(state), ...(replay === undefined ? {} : { replayState: replay }) })
    return out
  }

  function processStreamLine(line: string, state: StandardStreamState<TUsage>): StreamChunk[] {
    const data = readSseData(line, state.finished)
    if (data === null || data === '') return []
    if (data === '[DONE]') { state.done = true; return closeStream(state) }
    return feedChunk(state, safeJsonParse(data))
  }

  function assertStreamComplete(state: StandardStreamState<TUsage>): void {
    if (!state.done && state.finishReason === null) {
      throw new LlmError(config.providerName + ' stream ended before its terminal event', 'TRANSPORT')
    }
  }

  function readCacheUsage(state: StandardStreamState<TUsage>): BasicCacheUsage | undefined {
    if (!state.sawUsage) return undefined
    return {
      inputTokens: state.usage.inputTokens,
      outputTokens: state.usage.outputTokens,
      cacheReadTokens: state.usage.cacheReadTokens,
      cacheWriteTokens: config.cacheWriteOf(state.usage),
      reasoningTokens: state.usage.reasoningTokens,
    }
  }

  return {
    maxImageBytes,
    offloadOldestImages: (options: GenerateOptions, images: ResolvedRequestImages = NO_RESOLVED_IMAGES): GenerateOptions =>
      offloadOldestRequestImages(options, maxImageBytes, images),
    buildRequest,
    parseUsage: config.parseUsage,
    createStreamState,
    feedChunk,
    streamTokenUsage,
    closeStream,
    processStreamLine,
    assertStreamComplete,
    readCacheUsage,
    classifyFailure: (status: number, detail: string): LlmError =>
      classifyOpenAiChatFailure(config.providerName, status, detail, true),
  }
}

// ---------------------------------------------------------------------------
// Extended Chat Completions mapper (encrypted_content replay + 5m/1h cache + max_pixels)
// Shared by Qianwen Token Plan and Xiaomi MiMo.
// ---------------------------------------------------------------------------

export interface ExtendedModelEntry {
  readonly supportsImages: boolean
  readonly supportsVideo: boolean
  readonly supportsVisualBudget: boolean
  readonly supportsCoTSummary: boolean
  readonly supportsExplicitCache: boolean
  readonly automaticRouting?: boolean
  readonly reasoningEfforts: readonly string[]
}

export interface ExtendedChatSettings {
  readonly imageDetail: string
  readonly maxPixels: number | null
  readonly defaultReasoningEffort: string | null
  readonly thinkingSummary: boolean
  readonly cacheEnabled: boolean
  readonly cacheTtl: string
}

export interface ExtendedRequestBuild {
  body: Record<string, unknown>
  cacheBreakpoints: number
  summaryMode: boolean
  encryptedReplays: number
  missingEncryptedContent: number
}

export interface ExtendedParsedUsage {
  promptTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  reasoningTokens: number
}

export interface ExtendedStreamState extends BaseStreamState {
  sessionId?: string
  model: string
  summaryMode: boolean
  encryptedByBlock: Map<number, string>
  usage: ExtendedParsedUsage
  encryptedReplays: number
  missingEncryptedContent: number
}

function markBreakpoint(message: WireMessage, position?: number): boolean {
  const content = message.content
  if (!Array.isArray(content)) return false
  const indices = position === undefined
    ? Array.from({ length: content.length }, (_, i) => content.length - 1 - i)
    : [position]
  for (const index of indices) {
    const block = content[index]
    if (!isRecord(block) || (block.type !== 'text' && block.type !== 'image_url' && block.type !== 'video_url')) continue
    if (block.prompt_cache_breakpoint !== undefined) return false
    block.prompt_cache_breakpoint = { mode: 'explicit' }
    return true
  }
  return false
}

function planBreakpoints(messages: WireMessage[], enabled: boolean): number {
  if (!enabled || messages.length === 0) return 0
  let marked = 0
  const system = messages.find(message => message.role === 'system')
  if (system !== undefined && markBreakpoint(system)) marked += 1
  const candidates: Array<{ message: WireMessage; position: number }> = []
  let count = 0
  for (const message of messages) {
    const blocks = Array.isArray(message.content)
      ? message.content.length
      : typeof message.content === 'string' && message.content !== '' ? 1 : 0
    for (let i = 0; i < blocks; i += 1) {
      count += 1
      if (count % 20 === 0 && message !== system && (message.role === 'user' || message.role === 'assistant')) {
        candidates.push({ message, position: i })
      }
    }
  }
  for (const candidate of candidates.slice(-Math.max(0, 3 - marked))) {
    const message = candidate.message
    if (!Array.isArray(message.content) && typeof message.content === 'string') {
      message.content = [{ type: 'text', text: message.content }]
    }
    if (markBreakpoint(message, candidate.position)) marked += 1
  }
  return marked
}

const emptyExtendedUsage = (): ExtendedParsedUsage => ({
  promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
  cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0,
})

export function parseExtendedUsage(raw: unknown): ExtendedParsedUsage | undefined {
  if (!isRecord(raw)) return undefined
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const creation = isRecord(details.cache_creation) ? details.cache_creation : {}
  const promptTokens = nonNegativeNumber(raw.prompt_tokens)
  const cacheReadTokens = nonNegativeNumber(details.cached_tokens)
  const cacheWriteTokens = nonNegativeNumber(details.cache_write_tokens, nonNegativeNumber(details.cache_creation_input_tokens))
  return {
    promptTokens,
    inputTokens: Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens),
    outputTokens: nonNegativeNumber(raw.completion_tokens),
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite5mTokens: nonNegativeNumber(creation.ephemeral_5m_input_tokens),
    cacheWrite1hTokens: nonNegativeNumber(creation.ephemeral_1h_input_tokens),
    reasoningTokens: nonNegativeNumber(isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details.reasoning_tokens : raw.reasoning_tokens),
  }
}

export function createExtendedChatMapper<TSettings extends ExtendedChatSettings>(config: {
  readonly providerId: string
  readonly providerName: string
  readonly defaultMaxPixels: number
  readonly maxImageBytes?: number
  readonly defaultSettings: () => TSettings
  readonly resolveModel: (model: string) => ExtendedModelEntry
}) {
  const maxImageBytes = config.maxImageBytes ?? DEFAULT_MAX_REQUEST_IMAGE_BYTES

  function replayEncryptedReasoning(message: Message, model: string): { fields: Record<string, unknown>; encryptedReplays: number; missingEncryptedContent: number } {
    const out = { fields: {} as Record<string, unknown>, encryptedReplays: 0, missingEncryptedContent: 0 }
    const state = isRecord(message.source?.replayState) ? message.source.replayState : undefined
    const response = isRecord(state?.response) ? state.response : undefined
    if (response?.provider !== config.providerId || response.model !== model || !Array.isArray(state?.blocks)) return out
    const replayBlocks: unknown[] = state.blocks
    const form = response.form
    const full: string[] = []
    const encrypted: string[] = []
    message.content.forEach((block, index) => {
      if (!isRecord(block) || block.type !== 'reasoning') return
      const entry = isRecord(replayBlocks[index]) ? replayBlocks[index] : undefined
      const ciphertext = asString(entry?.encrypted)
      if (ciphertext !== undefined && ciphertext !== '') encrypted.push(ciphertext)
      else if (form === 'full' && typeof block.text === 'string') full.push(block.text)
      else if (form === 'summarized') out.missingEncryptedContent += 1
    })
    // Never concatenate multiple opaque ciphertexts in a single Chat Completions message.
    if (encrypted.length === 1) {
      out.fields.encrypted_content = encrypted[0]
      out.encryptedReplays = 1
    } else if (encrypted.length > 1) {
      out.missingEncryptedContent += encrypted.length
    }
    if (form === 'full' && full.length > 0) out.fields.reasoning_content = full.join('')
    return out
  }

  function buildChatRequest(
    options: GenerateOptions,
    images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
    settings: TSettings = config.defaultSettings(),
  ): ExtendedRequestBuild {
    const entry = config.resolveModel(options.model)
    const visualBudget = {
      enabled: entry.supportsVisualBudget,
      maxPixels: settings.maxPixels ?? (settings.imageDetail === 'high' ? null : config.defaultMaxPixels),
    }
    const messages: WireMessage[] = []
    const system = leadingSystemText(options)
    if (system !== '') messages.push({ role: 'system', content: [{ type: 'text', text: system }] })
    const conversation = collectConversation(options)
    let encryptedReplays = 0
    let missingEncryptedContent = 0
    for (let i = 0; i < conversation.length; i += 1) {
      const message = conversation[i]!
      if (isToolResult(message)) {
        const imageParts: WireBlock[] = []
        while (i < conversation.length && isToolResult(conversation[i]!)) {
          const current = conversation[i]!
          const first = current.content[0]
          const callId = isRecord(first) && typeof first.toolCallId === 'string' ? first.toolCallId : ''
          messages.push({ role: 'tool', tool_call_id: callId, content: textOf(current.content) })
          imageParts.push(...collectToolResultImages(current.content, images, settings.imageDetail, entry.supportsImages, visualBudget))
          i += 1
        }
        i -= 1
        if (imageParts.length > 0) messages.push({ role: 'user', content: imageParts })
        continue
      }
      if (message.role === 'assistant') {
        const { text, calls } = mapAssistantCalls(message)
        const replay = replayEncryptedReasoning(message, options.model)
        encryptedReplays += replay.encryptedReplays
        missingEncryptedContent += replay.missingEncryptedContent
        if (text !== '' || calls.length > 0 || Object.keys(replay.fields).length > 0) {
          messages.push({ role: 'assistant', content: text, ...(calls.length > 0 ? { tool_calls: calls } : {}), ...replay.fields })
        }
        continue
      }
      const content = mapUserBlocks(message, images, settings.imageDetail, entry.supportsImages, entry.supportsVideo, visualBudget)
      if (content.length > 0) messages.push({ role: 'user', content })
    }
    const requested = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
      ? options.reasoningEffort.trim()
      : settings.defaultReasoningEffort
    const effort = requested !== null && entry.reasoningEfforts.includes(requested) ? requested : undefined
    const thinkingEnabled = effort !== 'none'
    const summaryMode = settings.thinkingSummary && entry.supportsCoTSummary && thinkingEnabled
    const cacheEnabled = settings.cacheEnabled && entry.supportsExplicitCache
    const manualBreakpoints = planBreakpoints(messages, cacheEnabled)
    const body: Record<string, unknown> = {
      model: options.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(options.maxTokens === undefined ? {} : { max_completion_tokens: options.maxTokens }),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
      ...mapTools(options, !entry.automaticRouting),
      ...(effort === undefined ? {} : { reasoning_effort: effort }),
      ...(thinkingEnabled && entry.supportsCoTSummary ? { enable_thinking: true, preserve_thinking: true } : {}),
      ...(summaryMode ? { thinking_display: 'summarized' } : {}),
      ...(cacheEnabled ? { prompt_cache_options: { mode: 'implicit', ttl: settings.cacheTtl } } : {}),
    }
    return { body, cacheBreakpoints: manualBreakpoints + (cacheEnabled ? 1 : 0), summaryMode, encryptedReplays, missingEncryptedContent }
  }

  function createStreamState(input: { sessionId?: string; model: string; summaryMode?: boolean; encryptedReplays?: number; missingEncryptedContent?: number }): ExtendedStreamState {
    return {
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      model: input.model,
      summaryMode: input.summaryMode === true,
      blocks: [],
      current: null,
      toolCalls: new Map(),
      encryptedByBlock: new Map(),
      hasToolCall: false,
      finishReason: null,
      done: false,
      finished: false,
      sawUsage: false,
      usage: emptyExtendedUsage(),
      encryptedReplays: input.encryptedReplays ?? 0,
      missingEncryptedContent: input.missingEncryptedContent ?? 0,
    }
  }

  function feedChunk(state: ExtendedStreamState, payload: unknown): StreamChunk[] {
    if (state.finished || !isRecord(payload)) return []
    if (isRecord(payload.error)) {
      const message = asString(payload.error.message) ?? 'unknown upstream error'
      throw new LlmError(config.providerName + ' stream error: ' + message, isContextOverflow(payload.error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR')
    }
    const usage = parseExtendedUsage(payload.usage)
    if (usage !== undefined) { state.sawUsage = true; state.usage = usage }
    const choices = Array.isArray(payload.choices) ? payload.choices : []
    const choice = isRecord(choices[0]) ? choices[0] : undefined
    const delta = isRecord(choice?.delta) ? choice.delta : undefined
    const out: StreamChunk[] = []
    if (delta !== undefined) {
      const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning)
      if (reasoning !== undefined && reasoning !== '') out.push(...appendText(state, 'reasoning', stripNul(reasoning)))
      const encrypted = asString(delta.encrypted_content)
      if (encrypted !== undefined && encrypted !== '') {
        if (state.current?.type === 'reasoning') {
          state.encryptedByBlock.set(state.current.index, encrypted)
        } else {
          const opened = openText(state, 'reasoning')
          out.push(...opened.out)
          state.encryptedByBlock.set(opened.block.index, encrypted)
        }
      }
      const content = asString(delta.content)
      if (content !== undefined && content !== '') out.push(...appendText(state, 'text', stripNul(content)))
      const tools = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
      for (const entry of tools) if (isRecord(entry)) out.push(...applyTool(state, entry))
    }
    const finish = asString(choice?.finish_reason)
    if (finish !== undefined && finish !== '' && finish !== 'null') {
      state.finishReason = finish
      out.push(...closeCurrent(state), ...closeTools(state))
    }
    return out
  }

  function streamTokenUsage(state: ExtendedStreamState): TokenUsage {
    const usage = state.usage
    return {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(usage.cacheReadTokens > 0 ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheWriteTokens > 0 ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
      ...(usage.reasoningTokens > 0 ? { reasoningTokens: usage.reasoningTokens } : {}),
    }
  }

  function closeStream(state: ExtendedStreamState): StreamChunk[] {
    if (state.finished) return []
    state.finished = true
    const out = [...closeCurrent(state), ...closeTools(state)]
    if (state.sawUsage) out.push({ type: 'usage', usage: streamTokenUsage(state) })
    const replay = state.blocks.some(block => block.type === 'reasoning')
      ? {
        response: { provider: config.providerId, model: state.model, form: state.summaryMode ? 'summarized' : 'full' },
        blocks: state.blocks.map((block, index) => {
          if (block.type !== 'reasoning') return null
          const encrypted = state.encryptedByBlock.get(index)
          if (state.summaryMode && encrypted === undefined) state.missingEncryptedContent += 1
          return { ...(encrypted === undefined ? {} : { encrypted }) }
        }),
      }
      : undefined
    out.push({ type: 'finish', reason: finishReasonOf(state), ...(replay === undefined ? {} : { replayState: replay }) })
    return out
  }

  function processStreamLine(line: string, state: ExtendedStreamState): StreamChunk[] {
    const data = readSseData(line, state.finished)
    if (data === null || data === '') return []
    if (data === '[DONE]') { state.done = true; return closeStream(state) }
    return feedChunk(state, safeJsonParse(data))
  }

  return {
    maxImageBytes,
    offloadOldestImages: (options: GenerateOptions, images: ResolvedRequestImages = NO_RESOLVED_IMAGES): GenerateOptions =>
      offloadOldestRequestImages(options, maxImageBytes, images),
    buildChatRequest,
    parseUsage: parseExtendedUsage,
    createStreamState,
    feedChunk,
    streamTokenUsage,
    closeStream,
    processStreamLine,
    assertStreamComplete(state: ExtendedStreamState): void {
      if (!state.done && state.finishReason === null) {
        throw new LlmError(config.providerName + ' stream ended before its terminal event', 'TRANSPORT')
      }
    },
    readCacheUsage(state: ExtendedStreamState): ExtendedCacheUsage | undefined {
      return state.sawUsage
        ? { ...state.usage, encryptedReplays: state.encryptedReplays, missingEncryptedContent: state.missingEncryptedContent }
        : undefined
    },
    classifyFailure: (status: number, detail: string): LlmError =>
      classifyOpenAiChatFailure(config.providerName, status, detail, false),
  }
}
