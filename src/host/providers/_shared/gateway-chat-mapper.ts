/**
 * Shared OpenAI Chat Completions wire mapper and SSE stream translator for
 * gateway-routed providers (`cline-pass` and `opendesign`).
 */
import {
  EMPTY_RESPONSE_CODE,
  ToolCallId,
  type ContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import {
  LlmError,
  extractSystemText,
  type ContentBlock as CompatContentBlock,
  type GenerateOptions,
  type Message,
} from '../../common/llm-compat.ts'
import {
  imageBlockToInline,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import { isRecord } from '../../common/json-utils.ts'
import type { ReasoningKeyDialect } from '../../common/reasoning-dialect.ts'

/** Shared sentence carried by a normal stop that produced neither visible text nor a tool call. */
export const GATEWAY_NO_ANSWER_PHRASE = 'ended the turn without an answer or a tool call'

const TOOL_RESULT_IMAGE_TEXT = 'Attached image(s) from tool result:'
const LEGACY_TOO_MANY_TOKENS = /too many tokens/i

/** One OpenAI-compatible wire message. */
export interface GatewayWireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | Array<Record<string, unknown>>
  reasoning_content?: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

/** One streaming Chat Completions request body. */
export interface GatewayWireBody {
  model: string
  messages: GatewayWireMessage[]
  stream: true
  stream_options: { include_usage: true }
  tools?: Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }>
  temperature?: number
  max_tokens?: number
  /** Newer output-budget field for model families that reject `max_tokens`. */
  max_completion_tokens?: number
  stop?: readonly string[]
  reasoning_effort?: string
  /** Explicit thinking switch sent instead of `reasoning_effort` when disabling reasoning. */
  thinking?: { type: 'disabled' }
}

export interface SerializeGatewayMessagesOptions {
  reasoningField: string
  model?: string
  replayableReasoning: (
    message: Message,
    content: readonly CompatContentBlock[],
    model: string | undefined,
  ) => string
  formatInstruction: (message: Message, text: string) => string[]
  orphanToolResultMessage: (callId: string) => string
}

export interface BuildGatewayChatBodyOptions {
  serialize: (
    messages: readonly Message[],
    images: ResolvedRequestImages,
    model: string,
  ) => GatewayWireMessage[]
  usesCompletionTokens: (model: string) => boolean
  isThinkingDisabled: (model: string, reasoningEffort: string) => boolean
  mapToolParameters?: (parameters: Record<string, unknown>) => Record<string, unknown>
}

export interface TranslateGatewayStreamOptions {
  providerName: string
  dialect: ReasoningKeyDialect
  readErrorText: (error: unknown) => string
  classifyErrorCode: (message: string, status?: number) => string
  unwrapPayload?: (payload: unknown) => Record<string, unknown>
  noAnswerPhrase?: string
  stampReplay?: { providerId: string; model: string }
}

function flattenText(blocks: readonly CompatContentBlock[] | undefined): string {
  return (blocks ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('')
}

/** Concatenate all reasoning text blocks in order. */
export function flattenReasoningText(blocks: readonly CompatContentBlock[] | undefined): string {
  return (blocks ?? []).filter((block) => block.type === 'reasoning').map((block) => block.text).join('')
}

/** Extract non-empty trimmed tool names declared or revoked by an instruction message. */
export function toolChangeNames(
  blocks: readonly CompatContentBlock[] | undefined,
  type: 'tool-addition' | 'tool-removal',
): string[] {
  const names: string[] = []
  for (const block of blocks ?? []) {
    const record = block as unknown as Record<string, unknown>
    if (record.type !== type) continue
    const name = record.toolName
    if (typeof name !== 'string' || name.trim().length === 0) continue
    names.push(name.trim())
  }
  return names
}

/** Format tool names as a comma-separated double-quoted list. */
export function quotedToolList(names: readonly string[]): string {
  return names.map((name) => '"' + name + '"').join(', ')
}

/** Imperative removal notice used when `toolUpdate: 'in-history'` keeps revoked declarations in `tools`. */
export function formatToolRemovalNotice(names: readonly string[]): string {
  const list = quotedToolList(names)
  return names.length === 1
    ? '[' + list + ' is no longer available. Do not call it again: any call will fail.]'
    : '[' + list + ' are no longer available. Do not call them again: any call will fail.]'
}

/**
 * Add an object root on the wire copy when every `oneOf` branch is an object schema;
 * gateways that validate a top-level `type` reject bare unions otherwise.
 * Mixed-type unions and schemas with an explicit `type` are returned unchanged.
 */
export function normalizeObjectOneOfToolParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  if (parameters.type !== undefined || !Array.isArray(parameters.oneOf) || parameters.oneOf.length === 0) return parameters
  const objectBranchesOnly = parameters.oneOf.every((branch) => isRecord(branch) && branch.type === 'object')
  return objectBranchesOnly ? { ...parameters, type: 'object' } : parameters
}

/** One image content part, or a visible placeholder when it cannot be sent inline. */
function imagePart(block: unknown, images: ResolvedRequestImages): Record<string, unknown> {
  const record = isRecord(block) ? block : {}
  const inline = imageBlockToInline(record, images)
  if (inline === undefined) return { type: 'text', text: unavailableImageText(record) }
  return { type: 'image_url', image_url: { url: `data:${inline.mediaType};base64,${inline.data}` } }
}

function collectImageParts(
  blocks: unknown,
  images: ResolvedRequestImages,
  target: Array<Record<string, unknown>> = [],
): Array<Record<string, unknown>> {
  if (!Array.isArray(blocks)) return target
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'image') target.push(imagePart(block, images))
    else if (block.type === 'tool-result') collectImageParts(block.content, images, target)
  }
  return target
}

function serializeAssistant(
  message: Message,
  config: SerializeGatewayMessagesOptions,
): GatewayWireMessage {
  const content = message.content ?? []
  const text = flattenText(content)
  const reasoning = config.replayableReasoning(message, content, config.model)
  const toolCalls = content.filter((block) => block.type === 'tool-call').map((block) => ({
    id: block.id,
    type: 'function' as const,
    function: { name: block.name, arguments: block.arguments },
  }))
  return {
    role: 'assistant',
    content: text,
    ...(reasoning.length > 0 ? { [config.reasoningField]: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  }
}

/**
 * Convert harness messages to OpenAI-compatible wire messages.
 * Keeps parallel tool-result groups contiguous by deferring non-tool messages until all
 * pending calls answer, lifts tool-result images into a following user message, and
 * rejects orphan tool results locally before anything is sent.
 */
export function serializeGatewayMessages(
  messages: readonly Message[],
  images: ResolvedRequestImages,
  config: SerializeGatewayMessagesOptions,
): GatewayWireMessage[] {
  const wire: GatewayWireMessage[] = []
  let pendingToolImages: Array<Record<string, unknown>> = []
  let awaiting: string[] = []
  let deferred: GatewayWireMessage[] = []

  const flushDeferred = (): void => {
    if (deferred.length === 0) return
    for (const held of deferred) wire.push(held)
    deferred = []
  }

  const emit = (message: GatewayWireMessage): void => {
    if (awaiting.length > 0) deferred.push(message)
    else wire.push(message)
  }

  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    const message: GatewayWireMessage = {
      role: 'user',
      content: [{ type: 'text', text: TOOL_RESULT_IMAGE_TEXT }, ...pendingToolImages],
    }
    pendingToolImages = []
    emit(message)
  }

  const answer = (callId: string, content: readonly CompatContentBlock[] | undefined): void => {
    if (!awaiting.includes(callId)) {
      throw new LlmError(config.orphanToolResultMessage(callId), 'INVALID_REQUEST')
    }
    wire.push({ role: 'tool', tool_call_id: callId, content: flattenText(content) || '(no output)' })
    collectImageParts(content, images, pendingToolImages)
    awaiting = awaiting.filter((id) => id !== callId)
    if (awaiting.length === 0) flushDeferred()
  }

  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      flushToolImages()
      const text = message.role === 'system' ? extractSystemText(message.content) : flattenText(message.content)
      for (const content of config.formatInstruction(message, text)) {
        if (content.length > 0) emit({ role: 'system', content })
      }
      continue
    }
    if (message.role === 'assistant') {
      flushToolImages()
      flushDeferred()
      wire.push(serializeAssistant(message, config))
      awaiting = (message.content ?? []).filter((block) => block.type === 'tool-call').map((block) => block.id)
      continue
    }
    const toolResults = (message.content ?? []).filter((block) => block.type === 'tool-result')
    const parts: Array<Record<string, unknown>> = []
    for (const block of message.content ?? []) {
      if (block.type === 'text' && block.text.length > 0) parts.push({ type: 'text', text: block.text })
      else if (block.type === 'image') parts.push(imagePart(block, images))
    }
    const hasImage = parts.some((part) => part.type === 'image_url')
    const text = parts.filter((part) => part.type === 'text').map((part) => String(part.text)).join('')
    if (hasImage || text.length > 0) {
      flushToolImages()
      emit({ role: 'user', content: hasImage ? parts : text })
    }
    for (const result of toolResults) {
      answer(result.toolCallId, result.content)
    }
  }
  flushToolImages()
  flushDeferred()
  return wire
}

/** Build a streaming Chat Completions request body with provider-specific budget and thinking switches. */
export function buildGatewayChatBody(
  options: GenerateOptions,
  connection: { maxTokens: number },
  images: ResolvedRequestImages,
  config: BuildGatewayChatBodyOptions,
): GatewayWireBody {
  const messages: GatewayWireMessage[] = []
  if (options.system !== undefined && options.system !== '') {
    messages.push({ role: 'system', content: options.system })
  }
  messages.push(...config.serialize(options.messages, images, options.model))
  const mapParams = config.mapToolParameters
  const tools = (options.tools ?? []).map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: mapParams ? mapParams(tool.parameters) : tool.parameters,
    },
  }))
  const maxTokens = options.maxTokens ?? connection.maxTokens
  const reasoningEffort = options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort)
  const thinkingOff = reasoningEffort !== undefined && config.isThinkingDisabled(options.model, reasoningEffort)
  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(tools.length > 0 ? { tools } : {}),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(maxTokens === undefined || maxTokens <= 0
      ? {}
      : config.usesCompletionTokens(options.model)
        ? { max_completion_tokens: maxTokens }
        : { max_tokens: maxTokens }),
    ...(options.stop === undefined ? {} : { stop: options.stop }),
    ...(thinkingOff || reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
    ...(thinkingOff ? { thinking: { type: 'disabled' as const } } : {}),
  }
}

export function mapFinishReason(reason: string): StreamChunk & { type: 'finish' } {
  switch (reason) {
    case 'stop':
    case 'end_turn':
      return { type: 'finish', reason: { kind: 'stop' } }
    case 'tool_calls':
    case 'tool-calls':
      return { type: 'finish', reason: { kind: 'tool-calls' } }
    case 'length':
    case 'max_tokens':
      return { type: 'finish', reason: { kind: 'max-tokens' } }
    default:
      return { type: 'finish', reason: { kind: 'error', failure: { message: `model stopped: ${reason}`, code: String(reason).toUpperCase() } } }
  }
}

/**
 * Map OpenAI usage fields to disjoint harness counts. `prompt_tokens` includes cache hits per
 * OpenAI convention, so cached tokens are subtracted out of `inputTokens` and clamped at zero
 * in case an upstream reports `cached_tokens > prompt_tokens`.
 */
export function mapUsage(usage: Record<string, unknown> | null | undefined): TokenUsage {
  const promptDetails = isRecord(usage?.prompt_tokens_details) ? usage.prompt_tokens_details : undefined
  const completionDetails = isRecord(usage?.completion_tokens_details) ? usage.completion_tokens_details : undefined
  const rawCacheRead = Number(promptDetails?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0)
  const cacheRead = Number.isFinite(rawCacheRead) && rawCacheRead > 0 ? Math.trunc(rawCacheRead) : 0
  const reasoning = completionDetails?.reasoning_tokens
  const input = Number.isSafeInteger(usage?.prompt_tokens) && Number(usage?.prompt_tokens) > 0 ? Number(usage?.prompt_tokens) : 0
  const output = Number.isSafeInteger(usage?.completion_tokens) && Number(usage?.completion_tokens) > 0 ? Number(usage?.completion_tokens) : 0
  const combined = input + output
  const total = usage?.total_tokens
  const hasExactTotal = Number.isSafeInteger(total) ? Number(total) === combined : true
  return {
    inputTokens: Math.max(0, input - cacheRead),
    outputTokens: output,
    ...(hasExactTotal ? { totalTokens: combined } : {}),
    ...(cacheRead === 0 ? {} : { cacheReadTokens: cacheRead }),
    ...(typeof reasoning === 'number' && Number.isSafeInteger(reasoning) ? { reasoningTokens: reasoning } : {}),
  }
}

/**
 * Read one delta's reasoning text while updating the provider's dialect tracker.
 * Prefers flat string fields (`reasoning`, `reasoning_content`) and falls back to `reasoning_details`.
 */
export function readGatewayReasoning(
  delta: Record<string, unknown>,
  dialect: ReasoningKeyDialect,
): string | undefined {
  dialect.observe(delta)
  for (const field of ['reasoning', 'reasoning_content']) {
    const value = delta[field]
    if (typeof value === 'string' && value.length > 0) return value
  }
  const details = delta.reasoning_details
  if (Array.isArray(details)) {
    const text = details.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('')
    if (text.length > 0) return text
  }
  return undefined
}

/** Shared status/message classification evaluated after provider-specific QUOTA, entitlement, and AUTH checks. */
export function classifyCommonGatewayErrorCode(detail: string, status?: number): string {
  if (status === 429 || /429|rate limit|rate-?limited/i.test(detail)) return 'RATE_LIMIT'
  if (isContextOverflow(detail) || LEGACY_TOO_MANY_TOKENS.test(detail)) return CONTEXT_OVERFLOW_CODE
  if (status === 400) return 'INVALID_REQUEST'
  if (status !== undefined && status >= 500) return 'SERVER'
  if (status !== undefined && status >= 400) return `HTTP_${status}`
  return 'UPSTREAM'
}

/**
 * Parse an SSE body into decoded JSON frames, throwing `STREAM_CLOSED` if the body
 * ends before `[DONE]` so callers that interpret `finish_reason` can distinguish clean
 * early close from truncation.
 */
export async function* parseServerSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown | '[DONE]'> {
  const decoder = new TextDecoder()
  let buffer = ''
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line.length === 0 || line.startsWith(':')) continue
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') {
          yield '[DONE]'
          return
        }
        try {
          yield JSON.parse(payload)
        } catch { /* an unparseable frame carries nothing to deliver */ }
      }
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  const tail = buffer.trim()
  if (tail.startsWith('data:')) {
    const payload = tail.slice(5).trim()
    if (payload === '[DONE]') {
      yield '[DONE]'
      return
    }
    if (payload.length > 0) {
      try {
        yield JSON.parse(payload)
      } catch { /* an unparseable frame carries nothing to deliver */ }
    }
  }
  throw new LlmError('stream ended without [DONE]', 'STREAM_CLOSED')
}

/** One streamed identity field: a later empty or null value never clears it. */
function acceptIdentity(current: string | undefined, incoming: unknown): string | undefined {
  return typeof incoming === 'string' && incoming.length > 0 ? incoming : current
}

/** Structural check instead of `instanceof` so cross-bundle `LlmError` instances still match. */
function isMissingSentinel(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'STREAM_CLOSED'
}

async function* tolerateMissingSentinel(
  payloads: AsyncIterable<unknown | '[DONE]'>,
): AsyncGenerator<unknown | '[DONE]'> {
  try {
    for await (const payload of payloads) yield payload
  } catch (error) {
    if (!isMissingSentinel(error)) throw error
  }
}

function closeBlock(block: { kind: 'text' | 'reasoning' | 'tool-call'; text: string; callId?: string; name?: string }): ContentBlock {
  switch (block.kind) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'reasoning':
      return { type: 'reasoning', text: block.text }
    default:
      return { type: 'tool-call', id: ToolCallId(block.callId ?? ''), name: block.name ?? '', arguments: block.text }
  }
}

/**
 * Translate decoded SSE payloads into harness stream chunks.
 * Defers block ends, usage, and finish until `[DONE]` (or a clean EOF after `finish_reason`)
 * so no chunk ever follows `finish`. Empty or reasoning-only stops become error finishes.
 */
export async function* translateGatewayStream(
  payloads: AsyncIterable<unknown | '[DONE]'>,
  config: TranslateGatewayStreamOptions,
): AsyncGenerator<StreamChunk> {
  let nextIndex = 0
  type OpenText = { index: number; kind: 'text'; text: string }
  type OpenReasoning = { index: number; kind: 'reasoning'; text: string }
  type OpenTool = { index: number; kind: 'tool-call'; text: string; callId?: string; name?: string }
  type OpenBlock = OpenText | OpenReasoning | OpenTool
  let textBlock: OpenText | undefined
  let reasoningBlock: OpenReasoning | undefined
  const toolBlocks = new Map<number, OpenTool>()
  const order: OpenBlock[] = []
  let pendingFinish: (StreamChunk & { type: 'finish' }) | undefined
  let pendingUsage: TokenUsage | undefined
  const noAnswerPhrase = config.noAnswerPhrase ?? GATEWAY_NO_ANSWER_PHRASE

  const open = (kind: OpenBlock['kind']): OpenBlock => {
    const block: OpenBlock = kind === 'text'
      ? { index: nextIndex++, kind: 'text', text: '' }
      : kind === 'reasoning'
        ? { index: nextIndex++, kind: 'reasoning', text: '' }
        : { index: nextIndex++, kind: 'tool-call', text: '' }
    order.push(block)
    return block
  }

  const closing = (reason: StreamChunk & { type: 'finish' }): StreamChunk[] => {
    const chunks: StreamChunk[] = []
    for (const block of order) chunks.push({ type: 'block-end', index: block.index, block: closeBlock(block) })
    if (pendingUsage !== undefined) chunks.push({ type: 'usage', usage: pendingUsage })
    const hasVisibleAnswer = toolBlocks.size > 0 || (textBlock !== undefined && textBlock.text.trim() !== '')
    const replayState = config.stampReplay === undefined || reasoningBlock === undefined
      ? undefined
      : {
        response: { provider: config.stampReplay.providerId, model: config.stampReplay.model, form: 'plaintext' as const },
        blocks: order.map((block) => (block.kind === 'reasoning' ? {} : null)),
      }
    chunks.push({
      type: 'finish',
      reason: reason.reason.kind === 'stop' && order.length === 0
        ? { kind: 'error', failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE } }
        : reason.reason.kind === 'stop' && !hasVisibleAnswer
          ? { kind: 'error', failure: { message: config.providerName + ' ' + noAnswerPhrase + ' — the response stopped before it did anything', code: 'PROVIDER_ERROR' } }
          : reason.reason,
      ...(replayState === undefined ? {} : { replayState }),
    })
    return chunks
  }

  for await (const payload of tolerateMissingSentinel(payloads)) {
    if (payload === '[DONE]') {
      const reason = pendingFinish ?? { type: 'finish' as const, reason: { kind: 'stop' as const } }
      for (const chunk of closing(reason)) yield chunk
      return
    }
    const chunk = config.unwrapPayload ? config.unwrapPayload(payload) : (isRecord(payload) ? payload : {})
    // A 200 response carrying an error payload must fail the attempt so retry/failover runs.
    if (chunk.error !== undefined && chunk.choices === undefined) {
      const detail = config.readErrorText(chunk.error)
      throw new LlmError(detail, config.classifyErrorCode(detail))
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    for (const choice of choices) {
      if (!isRecord(choice)) continue
      const delta = isRecord(choice.delta) ? choice.delta : {}
      const reasoning = readGatewayReasoning(delta, config.dialect)
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        if (reasoningBlock === undefined) {
          reasoningBlock = open('reasoning') as OpenReasoning
          yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
        }
        reasoningBlock.text += reasoning
        yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning }
      }
      const content = delta.content
      if (typeof content === 'string' && content.length > 0) {
        if (textBlock === undefined) {
          textBlock = open('text') as OpenText
          yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
        }
        textBlock.text += content
        yield { type: 'text-delta', index: textBlock.index, text: content }
      }
      const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
      for (const call of toolCalls) {
        if (!isRecord(call)) continue
        const index = Number(call.index ?? 0)
        let block = toolBlocks.get(index)
        // Gateways that omit `index` or reuse `0` for parallel calls carry a new non-empty id;
        // split into a fresh block so arguments do not concatenate into invalid `{...}{...}`.
        if (
          block !== undefined &&
          typeof call.id === 'string' &&
          call.id.length > 0 &&
          block.callId !== undefined &&
          block.callId.length > 0 &&
          block.callId !== call.id
        ) {
          block = undefined
        }
        if (block === undefined) {
          block = open('tool-call') as OpenTool
          toolBlocks.set(index, block)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        }
        const fn = isRecord(call.function) ? call.function : {}
        block.callId = acceptIdentity(block.callId, call.id)
        if (block.name === undefined || block.name === '') block.name = acceptIdentity(block.name, fn.name)
        const fragment = typeof fn.arguments === 'string' ? fn.arguments : ''
        block.text += fragment
        yield {
          type: 'tool-call-delta',
          index: block.index,
          id: ToolCallId(block.callId ?? ''),
          ...(block.name === undefined ? {} : { name: block.name }),
          argumentsDelta: fragment,
        }
      }
      if (typeof choice.finish_reason === 'string') pendingFinish = mapFinishReason(choice.finish_reason)
    }
    if (isRecord(chunk.usage)) pendingUsage = mapUsage(chunk.usage)
  }

  if (pendingFinish !== undefined) {
    for (const chunk of closing(pendingFinish)) yield chunk
    return
  }
  throw new LlmError('stream ended without [DONE]', 'STREAM_CLOSED')
}
