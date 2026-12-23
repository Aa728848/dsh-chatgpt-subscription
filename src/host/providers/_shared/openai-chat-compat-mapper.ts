/**
 * Shared OpenAI Chat Completions serialization and SSE stream state machine
 * for `glm-coding-plan` (OpenAI wire), `step-code`, `codearts`, and `grok`.
 */
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import { appendImageRejectionGuidance } from '../../common/image-input-guidance.ts'
import {
  asString,
  isRecord,
  safeJsonParse,
  stripNul,
  toolArgsText,
} from '../../common/json-utils.ts'
import {
  LlmError,
  extractSystemText,
  leadingSystemEndIndex,
  midConversationUpdateToUserMessage,
  type FinishReason,
  type GenerateOptions,
  type Message,
  type OutboundContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import {
  SUPPORTED_IMAGE_MEDIA_TYPES,
  attachmentLabel,
  imageBlockToInline,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'

export type OpenAiCompatBlock = Record<string, unknown>
export type OpenAiCompatMessage = Record<string, unknown>

export const DEFAULT_UNSUPPORTED_IMAGE_TEXT = '[image omitted: selected model does not declare image input.]'

const OVERFLOW_FALLBACK_RE = /context.*(length|overflow)|maximum context/i

export interface OpenTextBlock {
  index: number
  type: 'text' | 'reasoning'
  text: string
}

export interface PendingToolCall {
  blockIndex: number
  id: string
  name: string
  arguments: string
  started: boolean
}

export interface OpenAiCompatStreamStateBase {
  blocks: OutboundContentBlock[]
  current: OpenTextBlock | null
  toolCalls: Map<number, PendingToolCall>
  hasContent?: boolean
  hasToolCall: boolean
  finishReason: string | null
  done: boolean
  finished: boolean
  sawUsage: boolean
}

export interface BuildOpenAiCompatMessagesOptions {
  /** Legacy advisory flag: images are always projected so an outdated capability table cannot drop them. */
  supportsImages: boolean
  /** Include leading `developer` messages in the folded system message instead of only `system`. */
  includeLeadingDeveloper?: boolean
  /** Optional `detail` field attached to inline `image_url` parts. */
  imageDetail?: string
  /** Placeholder text when an image attachment cannot be read; upstream support is judged by upstream, not locally. */
  imageFallbackText?: (block: Record<string, unknown>, supportsImages: boolean) => string
  /**
   * How images nested inside `role: 'tool'` messages are lifted into a following user message:
   * - `'when-supported'` / `'always-inline'`: emit inline images (default; the advisory flag is ignored)
   * - `'none'`: omit nested tool-result image lifting
   */
  toolResultImages?: 'when-supported' | 'always-inline' | 'none'
  /** Keep empty text blocks in user arrays instead of dropping them. */
  keepEmptyUserText?: boolean
  /** Inline `tool-result` blocks appearing inside non-tool user messages as text parts. */
  includeInlineToolResults?: boolean
  /** Always send `role: 'user'` content as a part array instead of collapsing text-only turns to a string. */
  alwaysArrayUserContent?: boolean
  /** Treat empty `tool-call.id` strings as missing and synthesize a fallback id. */
  fallbackEmptyToolCallId?: boolean
  /** Use a single conversation-wide counter for synthesized tool-call ids instead of per-message indexing. */
  globalToolCallCounter?: boolean
  /** Optional assistant reasoning replay text; return `null` to omit the reasoning field. */
  replayReasoning?: (message: Message) => string | null
  /** Wire property name used for replayed assistant reasoning (defaults to `'reasoning_content'`). */
  reasoningField?: string
  /** Custom mapper for mid-conversation `system`/`developer` messages (defaults to `midConversationUpdateToUserMessage`). */
  mapMidConversation?: (message: Message, sanitize: (text: string) => string) => Message | undefined
  /** Optional sanitizer applied to both `assistant.tool_calls[].id` and `tool.tool_call_id`. */
  formatToolCallId?: (id: string) => string
  /** Substitute content string when an assistant message has empty text but carries tool calls or reasoning (defaults to `''`). */
  assistantEmptyContent?: string
}

export interface FeedOpenAiCompatChunkOptions<TState extends OpenAiCompatStreamStateBase> {
  onUsage: (rawUsage: unknown, state: TState) => void
  /** Optional observer invoked for each non-empty `choices[0].delta` (e.g. dialect tracking). */
  onDelta?: (delta: Record<string, unknown>, state: TState) => void
  /** Split a new tool-call block when a different non-empty id arrives on an already-bound wire index. */
  splitToolCallOnDifferentId?: boolean
  /** Defer `block-start` and buffer arguments until `function.name` arrives; drop unnamed calls on close. */
  deferToolStartUntilNamed?: boolean
  /** Close any open text/reasoning block before every tool delta instead of only when opening a new tool call. */
  closeCurrentOnEveryToolDelta?: boolean
  /** Emit `tool-call-delta` even when arguments delta is empty and no block transition occurred. */
  emitEmptyToolDelta?: boolean
  /** Ignore literal `'null'` in `finish_reason` (sent by some OpenAI-compatible gateways). */
  ignoreLiteralNullFinish?: boolean
}

export interface CloseOpenAiCompatStreamOptions<TState extends OpenAiCompatStreamStateBase> {
  tokenUsage: (state: TState) => TokenUsage
  includeFunctionCall?: boolean
  /** Drop pending tool calls whose `block-start` was never emitted or whose name stayed empty. */
  skipUnstartedToolCalls?: boolean
  replayState?: (state: TState) => { response: unknown; blocks: unknown[] } | undefined
}

export interface ClassifyJsonOpenAiFailureOptions {
  /** Map HTTP 402 to `QUOTA_EXCEEDED` before falling through to `PROVIDER_ERROR`. */
  map402ToQuotaExceeded?: boolean
  /** Fall back to `HTTP <status>` when `detail` is an empty string rather than keeping `''`. */
  fallbackOnEmptyDetail?: boolean
}

/** Extract plain text (plus `[image: ...]` placeholders) recursively from string or block arrays. */
export function extractCompatContentText(content: unknown): string {
  if (typeof content === 'string') return stripNul(content)
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') out += stripNul(block.text)
    else if (block.type === 'tool-result') out += extractCompatContentText(block.content)
    else if (block.type === 'image') out += `[image: ${attachmentLabel(block) ?? 'attached image'}]`
  }
  return out
}

function defaultImageFallback(block: Record<string, unknown>, _supportsImages: boolean): string {
  return unavailableImageText(block)
}

function leadingEndOf(messages: readonly Message[], includeDeveloper: boolean): number {
  if (!includeDeveloper) return leadingSystemEndIndex(messages)
  let end = 0
  while (end < messages.length && (messages[end]?.role === 'system' || messages[end]?.role === 'developer')) {
    end += 1
  }
  return end
}

function buildImagePart(
  block: Record<string, unknown>,
  images: ResolvedRequestImages,
  supportsImages: boolean,
  imageDetail: string | undefined,
  fallbackText: (block: Record<string, unknown>, supportsImages: boolean) => string,
): { part: OpenAiCompatBlock; inline: boolean } {
  const inline = imageBlockToInline(block, images)
  if (inline !== undefined && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
    const url = `data:${inline.mediaType};base64,${inline.data}`
    return {
      inline: true,
      part: { type: 'image_url', image_url: imageDetail === undefined ? { url } : { url, detail: imageDetail } },
    }
  }
  return { inline: false, part: { type: 'text', text: fallbackText(block, true) } }
}

function collectToolResultImages(
  blocks: unknown,
  images: ResolvedRequestImages,
  supportsImages: boolean,
  imageDetail: string | undefined,
  fallbackText: (block: Record<string, unknown>, supportsImages: boolean) => string,
): OpenAiCompatBlock[] {
  if (!Array.isArray(blocks)) return []
  const out: OpenAiCompatBlock[] = []
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'image') {
      out.push(buildImagePart(block, images, supportsImages, imageDetail, fallbackText).part)
    } else if (block.type === 'tool-result') {
      out.push(...collectToolResultImages(block.content, images, supportsImages, imageDetail, fallbackText))
    }
  }
  return out
}

function buildUserContent(
  message: Message,
  images: ResolvedRequestImages,
  config: BuildOpenAiCompatMessagesOptions,
  fallbackText: (block: Record<string, unknown>, supportsImages: boolean) => string,
): string | OpenAiCompatBlock[] {
  if (!Array.isArray(message.content)) return config.alwaysArrayUserContent ? [] : ''
  const parts: OpenAiCompatBlock[] = []
  let hasImage = false
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = stripNul(block.text)
      if (config.keepEmptyUserText || text !== '') parts.push({ type: 'text', text })
    } else if (block.type === 'image') {
      const built = buildImagePart(block, images, config.supportsImages, config.imageDetail, fallbackText)
      if (built.inline) hasImage = true
      parts.push(built.part)
    } else if (config.includeInlineToolResults && block.type === 'tool-result') {
      parts.push({ type: 'text', text: extractCompatContentText(block.content) })
    }
  }
  if (config.alwaysArrayUserContent || hasImage) return parts
  return parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('')
}

/**
 * Serialize harness messages into OpenAI Chat Completions wire messages.
 * Folds only leading system (and optionally developer) turns to keep the prompt-cache
 * prefix intact, converts mid-conversation updates into in-place user reminders, and
 * keeps contiguous tool-result runs together before appending lifted image turns.
 */
export function buildOpenAiCompatMessages(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  config: BuildOpenAiCompatMessagesOptions,
): OpenAiCompatMessage[] {
  const includeDeveloper = config.includeLeadingDeveloper === true
  const fallbackText = config.imageFallbackText ?? defaultImageFallback
  const toolImageMode = config.toolResultImages ?? 'when-supported'
  const mapMid = config.mapMidConversation ?? midConversationUpdateToUserMessage
  const formatCallId = config.formatToolCallId
  const reasoningField = config.reasoningField ?? 'reasoning_content'
  const emptyAssistantContent = config.assistantEmptyContent ?? ''
  const leadingEnd = leadingEndOf(options.messages, includeDeveloper)

  const systemParts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') systemParts.push(options.system)
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = extractSystemText(options.messages[index]!.content, stripNul)
    if (text !== '') systemParts.push(text)
  }

  const messages: OpenAiCompatMessage[] = []
  if (systemParts.length > 0) messages.push({ role: 'system', content: systemParts.join('\n\n') })

  const conversation: Message[] = []
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (message.role !== 'system' && message.role !== 'developer') {
      conversation.push(message)
      continue
    }
    const reminder = mapMid(message, stripNul)
    if (reminder !== undefined) conversation.push(reminder)
  }

  let globalCallIndex = 0
  const isToolResult = (message: Message): boolean => message.source?.kind === 'tool'

  for (let index = 0; index < conversation.length; index += 1) {
    const message = conversation[index]!
    if (isToolResult(message)) {
      const imageBlocks: OpenAiCompatBlock[] = []
      while (index < conversation.length && isToolResult(conversation[index]!)) {
        const current = conversation[index]!
        const first = current.content[0]
        const rawCallId = isRecord(first) && typeof first.toolCallId === 'string' ? first.toolCallId : ''
        const callId = formatCallId ? formatCallId(rawCallId) : rawCallId
        messages.push({ role: 'tool', tool_call_id: callId, content: extractCompatContentText(current.content) })
        if (toolImageMode !== 'none') {
          imageBlocks.push(...collectToolResultImages(current.content, images, true, config.imageDetail, fallbackText))
        }
        index += 1
      }
      index -= 1
      if (imageBlocks.length > 0) messages.push({ role: 'user', content: imageBlocks })
      continue
    }
    if (message.role === 'assistant') {
      const textParts: string[] = []
      const toolCalls: OpenAiCompatMessage[] = []
      for (const block of message.content) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(stripNul(block.text))
        } else if (block.type === 'tool-call' && typeof block.name === 'string') {
          const hasId = typeof block.id === 'string' && (!config.fallbackEmptyToolCallId || block.id !== '')
          const rawId = hasId
            ? block.id as string
            : `call_${config.globalToolCallCounter ? globalCallIndex++ : toolCalls.length}`
          toolCalls.push({
            id: formatCallId ? formatCallId(rawId) : rawId,
            type: 'function',
            function: { name: block.name, arguments: toolArgsText(block.arguments) },
          })
        }
      }
      const rawContent = textParts.join('')
      const reasoning = config.replayReasoning ? config.replayReasoning(message) : null
      if (rawContent !== '' || toolCalls.length > 0 || reasoning !== null) {
        messages.push({
          role: 'assistant',
          content: rawContent !== '' ? rawContent : emptyAssistantContent,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(reasoning === null ? {} : { [reasoningField]: reasoning }),
        })
      }
      continue
    }
    const content = buildUserContent(message, images, config, fallbackText)
    if (Array.isArray(content) ? content.length > 0 : content !== '') {
      messages.push({ role: 'user', content })
    }
  }
  return messages
}

/** Map DSH tool declarations to OpenAI function declarations without `deferLoading`. */
export function mapOpenAiCompatTools(
  tools: NonNullable<GenerateOptions['tools']>,
  normalizeSchema: (schema: unknown) => Record<string, unknown>,
): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: normalizeSchema(tool.parameters) },
  }))
}

/** Create the shared mutable fields for an OpenAI-compatible SSE stream state. */
export function createOpenAiCompatStreamBase(): Omit<OpenAiCompatStreamStateBase, 'hasContent'> {
  return {
    blocks: [],
    current: null,
    toolCalls: new Map(),
    hasToolCall: false,
    finishReason: null,
    done: false,
    finished: false,
    sawUsage: false,
  }
}

export function closeCurrentBlock(state: OpenAiCompatStreamStateBase): StreamChunk[] {
  const current = state.current
  if (current === null) return []
  const block = { type: current.type, text: current.text } as OutboundContentBlock
  state.blocks[current.index] = block
  state.current = null
  return [{ type: 'block-end', index: current.index, block }]
}

export function closePendingToolCalls(state: OpenAiCompatStreamStateBase, skipUnstarted = false): StreamChunk[] {
  const out: StreamChunk[] = []
  for (const [wireIndex, call] of [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    if (skipUnstarted && (!call.started || call.name === '')) {
      state.toolCalls.delete(wireIndex)
      continue
    }
    const block = {
      type: 'tool-call',
      id: toToolCallId(call.id),
      name: call.name,
      arguments: call.arguments === '' ? '{}' : call.arguments,
    } as OutboundContentBlock
    state.blocks[call.blockIndex] = block
    out.push({ type: 'block-end', index: call.blockIndex, block })
    state.toolCalls.delete(wireIndex)
  }
  return out
}

/** Append a text or reasoning delta, switching blocks when the kind changes. */
export function appendCompatTextDelta(
  state: OpenAiCompatStreamStateBase,
  type: 'text' | 'reasoning',
  text: string,
  skipUnstartedToolCalls = false,
): StreamChunk[] {
  const out = [...closePendingToolCalls(state, skipUnstartedToolCalls)]
  let block = state.current
  if (block === null || block.type !== type) {
    out.push(...closeCurrentBlock(state))
    block = { index: state.blocks.length, type, text: '' }
    state.current = block
    state.blocks.push({ type, text: '' } as OutboundContentBlock)
    out.push({ type: 'block-start', index: block.index, blockType: type })
  }
  block.text += text
  if (state.hasContent !== undefined) state.hasContent = true
  out.push(
    type === 'reasoning'
      ? { type: 'reasoning-delta', index: block.index, text }
      : { type: 'text-delta', index: block.index, text },
  )
  return out
}

function applyCompatToolDelta<TState extends OpenAiCompatStreamStateBase>(
  state: TState,
  entry: Record<string, unknown>,
  options: FeedOpenAiCompatChunkOptions<TState>,
): StreamChunk[] {
  const wireIndex = typeof entry.index === 'number' ? entry.index : 0
  const fn = isRecord(entry.function) ? entry.function : {}
  const out: StreamChunk[] = options.closeCurrentOnEveryToolDelta ? [...closeCurrentBlock(state)] : []
  const deferUntilNamed = options.deferToolStartUntilNamed === true

  let call = state.toolCalls.get(wireIndex)
  const incomingId = asString(entry.id)
  // Gateways that omit `index` or reuse `0` for parallel calls send a new id;
  // finalize the superseded call so argument fragments never merge into `{...}{...}`.
  if (
    options.splitToolCallOnDifferentId &&
    call !== undefined &&
    incomingId !== undefined &&
    call.id !== `call_${wireIndex}` &&
    incomingId !== call.id
  ) {
    if (!deferUntilNamed || (call.started && call.name !== '')) {
      const closedBlock = {
        type: 'tool-call',
        id: toToolCallId(call.id),
        name: call.name,
        arguments: call.arguments === '' ? '{}' : call.arguments,
      } as OutboundContentBlock
      state.blocks[call.blockIndex] = closedBlock
      out.push({ type: 'block-end', index: call.blockIndex, block: closedBlock })
    }
    state.toolCalls.delete(wireIndex)
    call = undefined
  }

  if (call === undefined) {
    if (!options.closeCurrentOnEveryToolDelta) out.push(...closeCurrentBlock(state))
    call = {
      blockIndex: state.blocks.length,
      id: incomingId ?? `call_${wireIndex}`,
      name: asString(fn.name) ?? '',
      arguments: '',
      started: false,
    }
    state.blocks.push({ type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: '' } as OutboundContentBlock)
    state.toolCalls.set(wireIndex, call)
  } else {
    if (call.id === `call_${wireIndex}` && incomingId !== undefined) call.id = incomingId
    const name = asString(fn.name)
    if (name !== undefined && name !== '') call.name = name
  }

  const argsDelta = asString(fn.arguments) ?? ''
  if (argsDelta !== '') call.arguments += argsDelta

  if (!call.started) {
    if (deferUntilNamed) {
      if (call.name === '') return out
      call.started = true
      state.hasToolCall = true
      if (state.hasContent !== undefined) state.hasContent = true
      state.blocks[call.blockIndex] = {
        type: 'tool-call',
        id: toToolCallId(call.id),
        name: call.name,
        arguments: call.arguments === '' ? '{}' : call.arguments,
      } as OutboundContentBlock
      out.push({ type: 'block-start', index: call.blockIndex, blockType: 'tool-call' })
      out.push({
        type: 'tool-call-delta',
        index: call.blockIndex,
        id: toToolCallId(call.id),
        name: call.name,
        argumentsDelta: call.arguments,
      })
      return out
    }
    call.started = true
    state.hasToolCall = true
    if (state.hasContent !== undefined) state.hasContent = true
    out.push({ type: 'block-start', index: call.blockIndex, blockType: 'tool-call' })
  }
  if (options.emitEmptyToolDelta || argsDelta !== '' || out.length > 0) {
    out.push({
      type: 'tool-call-delta',
      index: call.blockIndex,
      id: toToolCallId(call.id),
      ...(call.name === '' ? {} : { name: call.name }),
      argumentsDelta: argsDelta,
    })
  }
  return out
}

/**
 * Consume one decoded OpenAI Chat Completions chunk after provider error checks.
 * Books `usage` before processing deltas so a terminal frame carrying both `usage`
 * and `finish_reason` never drops token accounting.
 */
export function feedOpenAiCompatChunk<TState extends OpenAiCompatStreamStateBase>(
  state: TState,
  chunk: Record<string, unknown>,
  options: FeedOpenAiCompatChunkOptions<TState>,
): StreamChunk[] {
  options.onUsage(chunk.usage, state)
  const choices = Array.isArray(chunk.choices) ? chunk.choices : []
  const choice = isRecord(choices[0]) ? choices[0] : undefined
  const delta = choice !== undefined && isRecord(choice.delta) ? choice.delta : undefined
  const skipUnstarted = options.deferToolStartUntilNamed === true
  const out: StreamChunk[] = []

  if (delta !== undefined) {
    options.onDelta?.(delta, state)
    const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning)
    if (reasoning !== undefined && reasoning !== '') {
      out.push(...appendCompatTextDelta(state, 'reasoning', stripNul(reasoning), skipUnstarted))
    }
    const content = asString(delta.content)
    if (content !== undefined && content !== '') {
      out.push(...appendCompatTextDelta(state, 'text', stripNul(content), skipUnstarted))
    }
    const toolDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const entry of toolDeltas) {
      if (isRecord(entry)) out.push(...applyCompatToolDelta(state, entry, options))
    }
  }

  const finish = choice === undefined ? undefined : asString(choice.finish_reason)
  if (finish !== undefined && finish !== '' && (!options.ignoreLiteralNullFinish || finish !== 'null')) {
    state.finishReason = finish
    // Emit block-ends here; usage and finish are emitted once inside closeStream so usage precedes finish.
    out.push(...closeCurrentBlock(state), ...closePendingToolCalls(state, skipUnstarted))
  }
  return out
}

/** Parse one SSE line, ignoring comments/heartbeats and closing idempotently on `[DONE]`. */
export function processOpenAiCompatSseLine<TState extends OpenAiCompatStreamStateBase>(
  line: string,
  state: TState,
  onClose: (state: TState) => StreamChunk[],
  onPayload: (state: TState, payload: unknown) => StreamChunk[],
): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || !trimmed.startsWith('data:')) return []
  const payload = trimmed.slice(5).trim()
  if (payload === '[DONE]') {
    state.done = true
    return onClose(state)
  }
  if (payload === '') return []
  return onPayload(state, safeJsonParse(payload))
}

/** Format disjoint token counters while omitting zero optional cache/reasoning keys. */
export function formatCompatTokenUsage(counts: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}): TokenUsage {
  return {
    inputTokens: counts.inputTokens,
    outputTokens: counts.outputTokens,
    ...(counts.cacheReadTokens !== undefined && counts.cacheReadTokens > 0 ? { cacheReadTokens: counts.cacheReadTokens } : {}),
    ...(counts.cacheWriteTokens !== undefined && counts.cacheWriteTokens > 0 ? { cacheWriteTokens: counts.cacheWriteTokens } : {}),
    ...(counts.reasoningTokens !== undefined && counts.reasoningTokens > 0 ? { reasoningTokens: counts.reasoningTokens } : {}),
  }
}

export function mapCompatFinishReason(state: OpenAiCompatStreamStateBase, includeFunctionCall = false): FinishReason {
  const reason = state.finishReason ?? ''
  if (reason === 'length' || reason === 'max_tokens') return { kind: 'max-tokens' }
  if (state.hasToolCall || reason === 'tool_calls' || (includeFunctionCall && reason === 'function_call')) {
    return { kind: 'tool-calls' }
  }
  return { kind: 'stop' }
}

/** Idempotently flush all open blocks, emit `usage` if seen, then emit `finish`. */
export function closeOpenAiCompatStream<TState extends OpenAiCompatStreamStateBase>(
  state: TState,
  options: CloseOpenAiCompatStreamOptions<TState>,
): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = [
    ...closeCurrentBlock(state),
    ...closePendingToolCalls(state, options.skipUnstartedToolCalls === true),
  ]
  if (state.sawUsage) out.push({ type: 'usage', usage: options.tokenUsage(state) })
  const replay = options.replayState?.(state)
  out.push({
    type: 'finish',
    reason: mapCompatFinishReason(state, options.includeFunctionCall === true),
    ...(replay === undefined ? {} : { replayState: replay }),
  })
  return out
}

/** Throw when a stream ended before receiving either `finish_reason` or `[DONE]`. */
export function assertOpenAiCompatStreamComplete(
  state: OpenAiCompatStreamStateBase,
  message: string,
  code: string,
): void {
  if (!state.done && state.finishReason === null) throw new LlmError(message, code)
}

/** Shared JSON error-envelope classifier for standard OpenAI-compatible subscription APIs. */
export function classifyJsonOpenAiFailure(
  providerName: string,
  status: number,
  detail: string,
  options: ClassifyJsonOpenAiFailureOptions = {},
): LlmError {
  const parsed = safeJsonParse(detail)
  const record = isRecord(parsed) ? parsed : undefined
  const error = isRecord(record?.error) ? record.error : record
  const clipped = detail.slice(0, 600)
  const fallback = options.fallbackOnEmptyDetail ? (clipped || `HTTP ${status}`) : (clipped ?? `HTTP ${status}`)
  const message = asString(error?.message) ?? fallback
  const code = status === 401 || status === 403 ? 'INVALID_CREDENTIAL'
    : options.map402ToQuotaExceeded && status === 402 ? 'QUOTA_EXCEEDED'
    : status === 429 ? 'RATE_LIMIT'
    : status >= 500 ? 'SERVER'
    : (error !== undefined && isContextOverflow(error)) || OVERFLOW_FALLBACK_RE.test(message) ? CONTEXT_OVERFLOW_CODE
    : 'PROVIDER_ERROR'
  return new LlmError(`${providerName}: ${appendImageRejectionGuidance(message, status, detail)}`, code)
}
