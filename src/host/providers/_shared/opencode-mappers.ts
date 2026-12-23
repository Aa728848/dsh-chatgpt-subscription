/**
 * Shared Anthropic Messages & OpenAI Responses request builders and stream adapters
 * for OpenCode Go and OpenCode Zen.
 */
import type { GenerateOptions, Message, StreamChunk } from '../../common/llm-compat.ts'
import { formatMidConversationSystemReminder } from '../../common/llm-compat.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import { asString, isRecord } from '../../common/json-utils.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { gatewayReasoning } from './gateway-responses.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { cleanOrphanedToolCalls } from '../../common/orphan-tool-calls.ts'
import { parseResponsesStream } from '../codex-chatgpt/responses-client.ts'
import {
  assertRelayOneAnthropicStreamComplete,
  closeRelayOneAnthropicStream,
  createRelayOneAnthropicStreamState,
  feedRelayOneAnthropicPayload,
} from '../relayone/mapper-anthropic.ts'
import { relayOneClaudeAdaptiveThinking } from '../relayone/model-catalog.ts'
import {
  relayOneArgsText,
  relayOneEffort,
  relayOneInstructionText,
  relayOneLeadingInstructionEndIndex,
  relayOneReplayOutputItems,
  relayOneSafeJson,
  relayOneSystemText,
  relayOneTextOf,
  relayOneToolResult,
} from '../relayone/mapper-shared.ts'

export type OpenCodeImagePart =
  | { readonly unavailable: string }
  | { readonly mediaType: string; readonly data: string }

export interface OpenCodeModelEntryLike {
  readonly id: string
  readonly supportsImages: boolean
  readonly supportsTools: boolean
  readonly maxOutputTokens: number
  readonly reasoningEfforts: readonly string[]
}

const THINKING_BUDGETS: Readonly<Record<string, number>> = {
  minimal: 2048, low: 4096, medium: 8192, high: 16_384, xhigh: 24_576, max: 32_768,
}

function pushMessage(messages: Record<string, unknown>[], role: 'user' | 'assistant', content: Record<string, unknown>[]): void {
  if (content.length === 0) return
  const previous = messages[messages.length - 1]
  if (previous?.role === role && Array.isArray(previous.content)) {
    previous.content = [...previous.content, ...content]
    return
  }
  messages.push({ role, content })
}

function mergeOpenCodeMessages(
  entries: Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }>,
): Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }> {
  const merged: Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }> = []
  for (const entry of entries) {
    if (entry.content.length === 0) continue
    const last = merged[merged.length - 1]
    if (last?.role === entry.role) {
      last.content = [...last.content, ...entry.content]
      continue
    }
    merged.push({ role: entry.role, content: [...entry.content] })
  }
  return merged
}

export function buildSharedOpenCodeMessagesRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: OpenCodeModelEntryLike,
  defaultReasoningEffort: string | null,
  hooks: {
    replayBlocks: (message: Message) => (Record<string, unknown> | null)[] | null
    imageParts: (content: Message['content'], images: ResolvedRequestImages, accepted: boolean) => readonly OpenCodeImagePart[]
  },
): Record<string, unknown> {
  const rawMessages: Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }> = []
  const knownCalls = new Set<string>()
  for (let i = relayOneLeadingInstructionEndIndex(options.messages); i < options.messages.length; i += 1) {
    const message = options.messages[i]!
    if (message.role === 'system' || message.role === 'developer') {
      const text = relayOneInstructionText(message)
      if (text !== '') pushMessage(rawMessages, 'user', [{ type: 'text', text: formatMidConversationSystemReminder(text) }])
      continue
    }
    if (message.role === 'assistant') {
      const replay = hooks.replayBlocks(message)
      const content: Record<string, unknown>[] = replay !== null
        ? replay.filter((block): block is Record<string, unknown> => block !== null)
        : message.content.flatMap((block): Record<string, unknown>[] => {
          if (block.type === 'text' && block.text !== '') return [{ type: 'text', text: block.text }]
          if (block.type === 'tool-call') {
            const args = relayOneSafeJson(relayOneArgsText(block.arguments))
            return [{ type: 'tool_use', id: String(block.id), name: block.name, input: isRecord(args) ? args : {} }]
          }
          return []
        })
      for (const block of content) if (block.type === 'tool_use' && typeof block.id === 'string') knownCalls.add(block.id)
      pushMessage(rawMessages, 'assistant', content)
      continue
    }
    const result = relayOneToolResult(message)
    const content: Record<string, unknown>[] = []
    if (result !== undefined) {
      const callId = String(result.toolCallId)
      const output = relayOneTextOf(result.content)
      if (knownCalls.has(callId)) {
        content.push({ type: 'tool_result', tool_use_id: callId, content: output, ...(result.isError === true ? { is_error: true } : {}) })
      } else {
        content.push({ type: 'text', text: 'Tool result for unavailable call ' + callId + ':\n' + output })
      }
    } else {
      const text = relayOneTextOf(message.content.filter(block => block.type === 'text' || block.type === 'reasoning'))
      if (text !== '') content.push({ type: 'text', text })
    }
    for (const image of hooks.imageParts(message.content, images, true)) {
      if ('unavailable' in image) content.push({ type: 'text', text: image.unavailable })
      else content.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })
    }
    pushMessage(rawMessages, 'user', content)
  }
  const messages = cleanOrphanedToolCalls(rawMessages, mergeOpenCodeMessages)
  const tools = entry.supportsTools
    ? (options.tools ?? []).map(tool => ({ name: tool.name, description: tool.description, input_schema: stripMetaSchema(tool.parameters) }))
    : []
  const adaptive = relayOneClaudeAdaptiveThinking(entry.id)
  const effort = relayOneEffort(options, defaultReasoningEffort, adaptive?.efforts ?? entry.reasoningEfforts)
  const enabled = effort !== 'none' && (effort !== undefined || adaptive?.enabledByDefault === true)
  const budget = adaptive === undefined && enabled && effort !== undefined ? THINKING_BUDGETS[effort] ?? 8192 : 0
  const baseMax = options.maxTokens ?? Math.min(entry.maxOutputTokens, 16_384)
  const maxTokens = Math.max(1024, Math.min(entry.maxOutputTokens, budget > 0 ? Math.max(baseMax, budget + 4096) : baseMax))
  const thinking = adaptive !== undefined
    ? effort === 'none' ? { type: 'disabled' } : enabled ? { type: 'adaptive', display: 'summarized' } : undefined
    : budget > 0 && maxTokens > budget ? { type: 'enabled', budget_tokens: budget } : undefined
  const outputConfig = adaptive !== undefined && effort !== undefined && effort !== 'none' ? { effort } : undefined
  const allowTemperature = !enabled && (adaptive?.allowsTemperatureWhenOff ?? true)
  const system = relayOneSystemText(options)
  return {
    model: options.model, messages, stream: true, max_tokens: maxTokens,
    ...(system === '' ? {} : { system }),
    ...(tools.length > 0 ? { tools, tool_choice: { type: 'auto' } } : {}),
    ...(thinking === undefined ? {} : { thinking }),
    ...(outputConfig === undefined ? {} : { output_config: outputConfig }),
    ...(options.temperature === undefined || !allowTemperature ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop_sequences: options.stop } : {}),
  }
}

export function createSharedOpenCodeMessagesDriver(hooks: {
  mapChunks: (chunks: StreamChunk[]) => StreamChunk[]
  protocolError: (error: unknown) => unknown
  onEvent?: (event: unknown) => void
}) {
  const state = createRelayOneAnthropicStreamState()
  return {
    finished: () => state.finished,
    process: (line: string): StreamChunk[] => {
      try {
        const trimmed = line.trim()
        if (state.finished || trimmed === '' || trimmed.startsWith(':') || trimmed.startsWith('event:') || !trimmed.startsWith('data:')) return []
        const data = trimmed.slice(5).trim()
        if (data === '' || data === '[DONE]') return []
        const event = JSON.parse(data) as unknown
        hooks.onEvent?.(event)
        return hooks.mapChunks(feedRelayOneAnthropicPayload(state, event))
      } catch (error) { throw hooks.protocolError(error) }
    },
    assertComplete: (): void => {
      try { assertRelayOneAnthropicStreamComplete(state) } catch (error) { throw hooks.protocolError(error) }
    },
    close: (): StreamChunk[] => hooks.mapChunks(closeRelayOneAnthropicStream(state)),
  }
}

export function buildSharedOpenCodeResponsesRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: Pick<OpenCodeModelEntryLike, 'supportsImages' | 'supportsTools' | 'reasoningEfforts'>,
  defaultReasoningEffort: string | null,
  imageParts: (content: Message['content'], images: ResolvedRequestImages, accepted: boolean) => readonly OpenCodeImagePart[],
  replayProvider?: string,
  /** Reject output-item replay recorded under another protocol of the same provider. */
  replayProtocol?: string,
): Record<string, unknown> {
  const input: Record<string, unknown>[] = []
  const knownCalls = new Set<string>()
  // Responses function outputs hold text only; follow a contiguous tool-result run with one
  // user message carrying every tool-produced image, as the upstream protocol expects.
  const pendingToolImages: Record<string, unknown>[] = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    input.push({ role: 'user', content: pendingToolImages.splice(0) })
  }
  for (let i = relayOneLeadingInstructionEndIndex(options.messages); i < options.messages.length; i += 1) {
    const message = options.messages[i]!
    if (message.role === 'system' || message.role === 'developer') {
      flushToolImages()
      const text = relayOneInstructionText(message)
      if (text !== '') input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
      continue
    }
    const result = relayOneToolResult(message)
    if (result === undefined) flushToolImages()
    if (result !== undefined) {
      const callId = String(result.toolCallId)
      const output = relayOneTextOf(result.content)
      if (knownCalls.has(callId)) input.push({ type: 'function_call_output', call_id: callId, output })
      else input.push({ role: 'user', content: [{ type: 'input_text', text: 'Tool result for unavailable call ' + callId + ':\n' + output }] })
      for (const image of imageParts(result.content, images, true)) {
        if ('unavailable' in image) pendingToolImages.push({ type: 'input_text', text: image.unavailable })
        else pendingToolImages.push({ type: 'input_image', image_url: 'data:' + image.mediaType + ';base64,' + image.data })
      }
      continue
    }
    const recordedProtocol = message.source?.kind === 'model' && isRecord(message.source.replayState)
      && isRecord(message.source.replayState.response)
      ? asString(message.source.replayState.response.protocol)
      : undefined
    const replay = message.role === 'assistant'
      && (replayProtocol === undefined || recordedProtocol === undefined || recordedProtocol === replayProtocol)
      ? relayOneReplayOutputItems(message, {
        ...(replayProvider === undefined ? {} : { provider: replayProvider }),
        model: options.model,
      })
      : null
    const parts: Record<string, unknown>[] = []
    const textType = message.role === 'assistant' ? 'output_text' : 'input_text'
    const text = message.content
      .filter(block => block.type === 'text' || (block.type === 'reasoning' && message.role !== 'assistant'))
      .map(block => block.type === 'text' || block.type === 'reasoning' ? block.text : '')
      .join('')
    if (text !== '') parts.push({ type: textType, text })
    for (const image of imageParts(message.content, images, message.role !== 'assistant')) {
      if ('unavailable' in image) parts.push({ type: 'input_text', text: image.unavailable })
      else parts.push({ type: 'input_image', image_url: 'data:' + image.mediaType + ';base64,' + image.data })
    }
    if (replay !== null) {
      const hasReplayText = replay.some(item => item.type === 'message' && Array.isArray(item.content) && item.content.some(part => {
        if (!isRecord(part)) return false
        const t = part.type === 'output_text' ? asString(part.text) : part.type === 'refusal' ? asString(part.refusal) : undefined
        return t !== undefined && t.trim() !== ''
      }))
      if (!hasReplayText && parts.length > 0) {
        const firstCall = replay.findIndex(item => item.type === 'function_call')
        replay.splice(firstCall === -1 ? replay.length : firstCall, 0, { role: 'assistant', content: parts })
      }
      input.push(...replay)
      for (const item of replay) if (item.type === 'function_call' && typeof item.call_id === 'string') knownCalls.add(item.call_id)
    } else if (parts.length > 0) {
      input.push({ role: message.role, content: parts })
    }
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        const callId = String(block.id)
        if (knownCalls.has(callId)) continue
        knownCalls.add(callId)
        input.push({ type: 'function_call', call_id: callId, name: block.name, arguments: relayOneArgsText(block.arguments) })
      }
    }
  }
  flushToolImages()
  const tools = entry.supportsTools
    ? (options.tools ?? []).map(tool => ({ type: 'function', name: tool.name, description: tool.description, strict: false, parameters: stripMetaSchema(tool.parameters) }))
    : []
  const effort = relayOneEffort(options, defaultReasoningEffort, entry.reasoningEfforts)
  const system = relayOneSystemText(options)
  return {
    model: options.model, input, stream: true,
    ...(system === '' ? {} : { instructions: system }),
    ...(tools.length > 0 ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {}),
    ...(options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens }),
    ...gatewayReasoning(options, effort),
  }
}

export async function* streamSharedOpenCodeResponses<TMeta>(
  response: Response,
  signal: AbortSignal,
  hooks: {
    readMetadata: (rawUsage: unknown) => TMeta | null
    finishChunk: (chunk: StreamChunk, metadata: TMeta | null) => StreamChunk
    protocolError: (error: unknown) => unknown
    activity?: StreamActivity
    onMetadata?: (metadata: TMeta | null) => void
  },
): AsyncIterable<StreamChunk> {
  let metadata: TMeta | null = null
  const onUsage = (raw: unknown): void => {
    try { metadata = hooks.readMetadata(raw) } catch { /* optional billing metadata */ }
  }
  try {
    for await (const chunk of parseResponsesStream(response, signal, undefined, hooks.activity, undefined, { onUsage })) {
      if (chunk.type === 'finish') hooks.onMetadata?.(metadata)
      yield hooks.finishChunk(chunk, metadata)
    }
  } catch (error) {
    throw hooks.protocolError(error)
  } finally {
    await response.body?.cancel().catch(() => undefined)
  }
}
