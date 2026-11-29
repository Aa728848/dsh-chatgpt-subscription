/**
 * The Anthropic Messages shape Zen serves for its Claude models. The stream state machine is
 * the one RelayOne and OpenCode Go already share, so thinking blocks, tool_use deltas and
 * cache accounting behave the same on all three lines instead of drifting apart.
 */
import type { GenerateOptions, Message, StreamChunk } from '../../common/llm-compat.ts'
import { formatMidConversationSystemReminder } from '../../common/llm-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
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
  relayOneSafeJson,
  relayOneSystemText,
  relayOneTextOf,
  relayOneToolResult,
} from '../relayone/mapper-shared.ts'
import type { OpenCodeZenModelEntry } from './model-catalog.ts'
import type { OpenCodeZenSettings } from './token-store.ts'
import {
  isRecord,
  openCodeZenFinishMetadata,
  openCodeZenImageParts,
  openCodeZenProtocolError,
  openCodeZenReplayBlocks,
  type OpenCodeZenLineDriver,
} from './mapper-shared.ts'

function pushMessage(messages: Record<string, unknown>[], role: 'user' | 'assistant', content: Record<string, unknown>[]): void {
  if (content.length === 0) return
  const previous = messages[messages.length - 1]
  if (previous?.role === role && Array.isArray(previous.content)) { previous.content = [...previous.content, ...content]; return }
  messages.push({ role, content })
}

function assistantContent(message: Message): Record<string, unknown>[] {
  const replay = openCodeZenReplayBlocks(message)
  if (replay !== null) return replay.filter((block): block is Record<string, unknown> => block !== null)
  const content: Record<string, unknown>[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text !== '') content.push({ type: 'text', text: block.text })
    if (block.type === 'tool-call') {
      const args = relayOneSafeJson(relayOneArgsText(block.arguments))
      content.push({ type: 'tool_use', id: String(block.id), name: block.name, input: isRecord(args) ? args : {} })
    }
  }
  return content
}

export function buildOpenCodeZenMessagesRequest(options: GenerateOptions, images: ResolvedRequestImages, entry: OpenCodeZenModelEntry, settings: OpenCodeZenSettings): Record<string, unknown> {
  const messages: Record<string, unknown>[] = []
  const knownCalls = new Set<string>()
  for (let index = relayOneLeadingInstructionEndIndex(options.messages); index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (message.role === 'system' || message.role === 'developer') {
      const text = relayOneInstructionText(message)
      if (text !== '') pushMessage(messages, 'user', [{ type: 'text', text: formatMidConversationSystemReminder(text) }])
      continue
    }
    if (message.role === 'assistant') {
      const content = assistantContent(message)
      for (const block of content) if (block.type === 'tool_use' && typeof block.id === 'string') knownCalls.add(block.id)
      pushMessage(messages, 'assistant', content)
      continue
    }
    const result = relayOneToolResult(message)
    const content: Record<string, unknown>[] = []
    if (result !== undefined) {
      const callId = String(result.toolCallId)
      const output = relayOneTextOf(result.content)
      if (knownCalls.has(callId)) content.push({ type: 'tool_result', tool_use_id: callId, content: output, ...(result.isError === true ? { is_error: true } : {}) })
      else content.push({ type: 'text', text: 'Tool result for unavailable call ' + callId + ':\n' + output })
    } else {
      const text = relayOneTextOf(message.content.filter(block => block.type === 'text' || block.type === 'reasoning'))
      if (text !== '') content.push({ type: 'text', text })
    }
    for (const image of openCodeZenImageParts(message.content, images, entry.supportsImages)) {
      if ('unavailable' in image) content.push({ type: 'text', text: image.unavailable })
      else content.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })
    }
    pushMessage(messages, 'user', content)
  }
  const tools = entry.supportsTools
    ? (options.tools ?? []).map(tool => ({ name: tool.name, description: tool.description, input_schema: stripMetaSchema(tool.parameters) }))
    : []
  const adaptive = relayOneClaudeAdaptiveThinking(entry.id)
  const effort = relayOneEffort(options, settings.defaultReasoningEffort, adaptive?.efforts ?? entry.reasoningEfforts)
  const enabled = effort !== 'none' && (effort !== undefined || adaptive?.enabledByDefault === true)
  const budgets: Record<string, number> = { minimal: 2048, low: 4096, medium: 8192, high: 16_384, xhigh: 24_576, max: 32_768 }
  const budget = adaptive === undefined && enabled && effort !== undefined ? budgets[effort] ?? 8192 : 0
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

export function createOpenCodeZenMessagesDriver(): OpenCodeZenLineDriver {
  const state = createRelayOneAnthropicStreamState()
  const map = (chunks: StreamChunk[]) => openCodeZenFinishMetadata(chunks, 'messages')
  return {
    finished: () => state.finished,
    process: line => {
      try {
        const trimmed = line.trim()
        if (state.finished || trimmed === '' || trimmed.startsWith(':') || trimmed.startsWith('event:')) return []
        if (!trimmed.startsWith('data:')) return []
        const data = trimmed.slice(5).trim()
        if (data === '' || data === '[DONE]') return []
        return map(feedRelayOneAnthropicPayload(state, JSON.parse(data) as unknown))
      } catch (error) { throw openCodeZenProtocolError(error) }
    },
    assertComplete: () => { try { assertRelayOneAnthropicStreamComplete(state) } catch (error) { throw openCodeZenProtocolError(error) } },
    close: () => map(closeRelayOneAnthropicStream(state)),
  }
}