import { isRecord } from '../../common/json-utils.ts'
import { reasoningSeedReplayText } from '../../common/reasoning-seed-replay.ts'
import type { GenerateOptions, Message, OutboundContentBlock, StreamChunk, TokenUsage } from '../../common/llm-compat.ts'
import { LlmError, extractSystemText, formatMidConversationSystemReminder, formatToolUpdateNotice } from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  attachmentLabel,
  collectRequestImageBlocks,
  imageBlockToInline,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { sub2ApiEffectiveReasoningEffort, type Sub2ApiModelEntry } from './model-catalog.ts'
import type { Sub2ApiSettings } from './token-store.ts'
import { PERSISTENT_REASONING_EFFORT } from '../../../shared/persistent-mode.ts'

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}
function argsText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return '{}'
  try { return JSON.stringify(value) } catch { return '{}' }
}
function textOf(content: unknown): string {
  if (typeof content === 'string') return content.replace(/\0/g, '')
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (!isRecord(block)) return ''
    if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') return block.text.replace(/\0/g, '')
    if (block.type === 'tool-result') return textOf(block.content)
    if (block.type === 'image') return '[image: ' + (attachmentLabel(block) ?? 'attached image') + ']'
    return ''
  }).filter(Boolean).join('\n')
}
function instructionText(message: Message): string {
  const toolNotice = formatToolUpdateNotice(message.content)
  const filtered = message.content.filter(block => block.type !== 'tool-addition' && block.type !== 'tool-removal')
  const extracted = message.role === 'system'
    ? extractSystemText(filtered, value => value.replace(/\0/g, ''))
    : ''
  const text = extracted !== '' ? extracted : textOf(filtered).trim()
  return [toolNotice, text].filter(Boolean).join('\n\n')
}
function leadingInstructionEnd(messages: readonly Message[]): number {
  let end = 0
  while (end < messages.length && (messages[end]?.role === 'system' || messages[end]?.role === 'developer')) end += 1
  return end
}
function systemText(options: GenerateOptions): string {
  const parts = [typeof options.system === 'string' ? options.system.trim() : '']
  const end = leadingInstructionEnd(options.messages)
  for (let index = 0; index < end; index += 1) {
    const text = instructionText(options.messages[index]!)
    if (text !== '') parts.push(text)
  }
  return parts.filter(Boolean).join('\n\n')
}
function imageParts(content: readonly Message['content'][number][], images: ResolvedRequestImages, accepted: boolean): Array<{ mediaType: string; data: string } | { unavailable: string }> {
  const result: Array<{ mediaType: string; data: string } | { unavailable: string }> = []
  for (const block of collectRequestImageBlocks(content)) {
    if (!accepted) {
      result.push({ unavailable: '[image omitted: this Sub2API model does not declare image input]' })
      continue
    }
    const inline = imageBlockToInline(block, images)
    result.push(inline ?? { unavailable: unavailableImageText(block) })
  }
  return result
}
function contentValue(message: Message, images: ResolvedRequestImages, accepted: boolean): string | Record<string, unknown>[] {
  const text = message.content.filter(block => block.type === 'text' || (block.type === 'reasoning' && message.role !== 'assistant'))
    .map(block => block.type === 'text' || block.type === 'reasoning' ? block.text : '').join('')
  const parts: Record<string, unknown>[] = []
  if (text !== '') parts.push({ type: 'text', text })
  for (const image of imageParts(message.content, images, accepted)) {
    if ('unavailable' in image) parts.push({ type: 'text', text: image.unavailable })
    else parts.push({ type: 'image_url', image_url: { url: 'data:' + image.mediaType + ';base64,' + image.data } })
  }
  return parts.length === 0 ? '' : parts
}
function usesCompletionTokens(id: string): boolean {
  const normalized = id.toLowerCase()
  const model = normalized.slice(normalized.lastIndexOf('/') + 1)
  return /^(gpt-|o[134](?:-|$)|codex)/.test(model)
}

/** Build one OpenAI Chat Completions request for the Sub2API gateway. */
export function buildSub2ApiChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: Sub2ApiModelEntry,
  settings: Sub2ApiSettings,
): Record<string, unknown> {
  const messages: Record<string, unknown>[] = []
  const system = systemText(options)
  if (system !== '') messages.push({ role: 'system', content: system })
  const end = leadingInstructionEnd(options.messages)
  const knownCalls = new Set<string>()
  // Chat tool messages are text-only: lift pixels after the contiguous tool outputs.
  const pendingToolImages: Record<string, unknown>[] = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    messages.push({ role: 'user', content: pendingToolImages.splice(0) })
  }
  for (let index = end; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    const toolResult = message.content.find((block): block is typeof block & { type: 'tool-result' } => block.type === 'tool-result')
    if (toolResult === undefined) flushToolImages()
    if (message.role === 'system' || message.role === 'developer') {
      const text = instructionText(message)
      if (text !== '') messages.push({ role: 'user', content: formatMidConversationSystemReminder(text) })
      continue
    }
    if (toolResult !== undefined) {
      const callId = String(toolResult.toolCallId)
      const output = textOf(toolResult.content)
      if (knownCalls.has(callId)) messages.push({ role: 'tool', tool_call_id: callId, content: output })
      else messages.push({ role: 'user', content: 'Tool result for unavailable call ' + callId + ':\n' + output })
      for (const image of imageParts(toolResult.content, images, true)) {
        if ('unavailable' in image) pendingToolImages.push({ type: 'text', text: image.unavailable })
        else pendingToolImages.push({ type: 'image_url', image_url: { url: 'data:' + image.mediaType + ';base64,' + image.data } })
      }
      continue
    }
    if (message.role === 'assistant') {
      const toolCalls = message.content.flatMap(block => {
        if (block.type !== 'tool-call') return []
        const id = String(block.id)
        knownCalls.add(id)
        return [{ id, type: 'function', function: { name: block.name, arguments: argsText(block.arguments) } }]
      })
      const content = contentValue(message, images, false)
      const seedReasoning = reasoningSeedReplayText(message)
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content,
        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
      }
      // Sub2API's Chat gateway forwards DeepSeek-style historical reasoning as reasoning_content.
      // Only the marked seed is replayed here; other historical reasoning stays on its original line.
      if (seedReasoning !== null) entry.reasoning_content = seedReasoning
      if (content !== '' || toolCalls.length > 0 || seedReasoning !== null) messages.push(entry)
      continue
    }
    messages.push({ role: 'user', content: contentValue(message, images, true) })
  }
  flushToolImages()
  const tools = (options.tools ?? []).map(tool => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: stripMetaSchema(tool.parameters) },
  }))
  const requestedEffort = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
    ? options.reasoningEffort.trim() : sub2ApiEffectiveReasoningEffort(entry, settings)
  const explicitEffort = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
  const effort = requestedEffort === PERSISTENT_REASONING_EFFORT ? undefined
    : requestedEffort !== null && requestedEffort !== undefined
      && (explicitEffort || entry.reasoningEfforts.includes(requestedEffort))
      ? requestedEffort : undefined
  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(options.maxTokens === undefined ? {} : usesCompletionTokens(entry.id)
      ? { max_completion_tokens: options.maxTokens } : { max_tokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(tools.length > 0 ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {}),
    ...(effort === undefined || effort === 'none' ? {} : { reasoning_effort: effort }),
  }
}

interface OpenText { index: number; kind: 'text' | 'reasoning'; text: string }
interface PendingTool { index: number; id: string; name: string; arguments: string; started: boolean }
export interface Sub2ApiChatStreamState {
  blocks: OutboundContentBlock[]
  open: OpenText | null
  tools: Map<string, PendingTool>
  finishReason: string | null
  sawDone: boolean
  sawUsage: boolean
  usage: TokenUsage | null
  finished: boolean
}
export function createSub2ApiChatStreamState(): Sub2ApiChatStreamState {
  return { blocks: [], open: null, tools: new Map(), finishReason: null, sawDone: false, sawUsage: false, usage: null, finished: false }
}
function closeText(state: Sub2ApiChatStreamState): StreamChunk[] {
  const open = state.open
  if (open === null) return []
  state.open = null
  const block = open.kind === 'text' ? { type: 'text' as const, text: open.text } : { type: 'reasoning' as const, text: open.text }
  state.blocks[open.index] = block
  return [{ type: 'block-end', index: open.index, block }]
}
function openText(state: Sub2ApiChatStreamState, kind: 'text' | 'reasoning'): StreamChunk[] {
  if (state.open?.kind === kind) return []
  const out = closeText(state)
  const index = state.blocks.length
  state.blocks.push({ type: kind, text: '' } as OutboundContentBlock)
  state.open = { index, kind, text: '' }
  out.push({ type: 'block-start', index, blockType: kind })
  return out
}
function appendText(state: Sub2ApiChatStreamState, kind: 'text' | 'reasoning', delta: string): StreamChunk[] {
  if (delta === '') return []
  const out = openText(state, kind)
  const open = state.open!
  open.text += delta
  out.push({ type: kind === 'text' ? 'text-delta' : 'reasoning-delta', index: open.index, text: delta } as StreamChunk)
  return out
}
function parseUsage(raw: unknown): TokenUsage | null {
  if (!isRecord(raw)) return null
  const prompt = numberOf(raw.prompt_tokens) ?? 0
  const output = numberOf(raw.completion_tokens) ?? 0
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const cached = numberOf(details.cached_tokens)
  const written = numberOf(details.cache_write_tokens) ?? numberOf(details.cache_creation_input_tokens)
  const reasoning = numberOf(isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details.reasoning_tokens : undefined)
  return {
    inputTokens: Math.max(0, prompt - (cached ?? 0) - (written ?? 0)),
    outputTokens: output,
    ...(cached === undefined ? {} : { cacheReadTokens: cached }),
    ...(written === undefined ? {} : { cacheWriteTokens: written }),
    ...(reasoning === undefined ? {} : { reasoningTokens: Math.min(reasoning, output) }),
  }
}
function toolKey(raw: Record<string, unknown>, position: number): string {
  const index = numberOf(raw.index)
  return index !== undefined ? 'index:' + index : 'id:' + (stringOf(raw.id) ?? String(position))
}
export function feedSub2ApiChatPayload(state: Sub2ApiChatStreamState, payload: unknown): StreamChunk[] {
  if (state.finished || !isRecord(payload)) return []
  if (isRecord(payload.error)) throw new LlmError(stringOf(payload.error.message) ?? 'Sub2API returned an in-band error.', 'PROVIDER_ERROR')
  const usage = parseUsage(payload.usage)
  if (usage !== null) { state.sawUsage = true; state.usage = usage }
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const choice = choices.length > 0 && isRecord(choices[0]) ? choices[0] : null
  if (choice === null) return []
  const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : {}
  const out: StreamChunk[] = []
  const content = stringOf(delta.content)
  if (content !== undefined) out.push(...appendText(state, 'text', content))
  const reasoning = stringOf(delta.reasoning_content) ?? stringOf(delta.reasoning)
  if (reasoning !== undefined) out.push(...appendText(state, 'reasoning', reasoning))
  if (Array.isArray(delta.tool_calls)) {
    out.push(...closeText(state))
    delta.tool_calls.forEach((raw, position) => {
      if (!isRecord(raw)) return
      const key = toolKey(raw, position)
      let tool = state.tools.get(key)
      const fn = isRecord(raw.function) ? raw.function : {}
      if (tool === undefined) {
        tool = { index: state.blocks.length, id: stringOf(raw.id) ?? 'call_' + key, name: stringOf(fn.name) ?? '', arguments: '', started: false }
        state.tools.set(key, tool)
        state.blocks.push({ type: 'tool-call', id: toToolCallId(tool.id), name: tool.name, arguments: '' })
      }
      const nextId = stringOf(raw.id)
      if (nextId !== undefined && nextId !== '') tool.id = nextId
      const nextName = stringOf(fn.name)
      if (nextName !== undefined && nextName !== '') tool.name = nextName
      const args = stringOf(fn.arguments) ?? ''
      if (!tool.started) {
        tool.started = true
        out.push({ type: 'block-start', index: tool.index, blockType: 'tool-call' })
      }
      tool.arguments += args
      out.push({ type: 'tool-call-delta', index: tool.index, id: toToolCallId(tool.id), ...(tool.name === '' ? {} : { name: tool.name }), argumentsDelta: args })
    })
  }
  const finish = stringOf(choice.finish_reason)
  if (finish !== undefined && finish !== '') state.finishReason = finish
  return out
}
function validArguments(value: string): boolean {
  try { return isRecord(JSON.parse(value === '' ? '{}' : value) as unknown) } catch { return false }
}
export function closeSub2ApiChatStream(state: Sub2ApiChatStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = closeText(state)
  let validTools = 0
  for (const tool of state.tools.values()) {
    if (!tool.started) continue
    if (!validArguments(tool.arguments) || tool.name === '') {
      throw new LlmError('Sub2API returned invalid JSON arguments for tool ' + (tool.name || '(unnamed)') + '.', 'INVALID_TOOL_ARGUMENTS')
    }
    validTools += 1
    out.push({ type: 'block-end', index: tool.index, block: { type: 'tool-call', id: toToolCallId(tool.id), name: tool.name, arguments: tool.arguments || '{}' } })
  }
  if (state.sawUsage && state.usage !== null) out.push({ type: 'usage', usage: state.usage })
  const reason = state.finishReason === 'length' ? { kind: 'max-tokens' as const }
    : state.finishReason === 'content_filter' ? { kind: 'error' as const, failure: { message: 'Sub2API content filter stopped the response.', code: 'CONTENT_FILTER' } }
      : validTools > 0 || state.finishReason === 'tool_calls' ? { kind: 'tool-calls' as const } : { kind: 'stop' as const }
  out.push({ type: 'finish', reason, replayState: { response: { provider: 'sub2api', protocol: 'openai-chat' } } })
  return out
}
export function processSub2ApiStreamLine(line: string, state: Sub2ApiChatStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || trimmed === '' || trimmed.startsWith(':') || trimmed.startsWith('event:')) return []
  if (!trimmed.startsWith('data:')) return []
  const data = trimmed.slice(5).trim()
  if (data === '') return []
  if (data === '[DONE]') { state.sawDone = true; return closeSub2ApiChatStream(state) }
  let parsed: unknown
  try { parsed = JSON.parse(data) as unknown } catch { throw new LlmError('Sub2API returned malformed streaming JSON.', 'PROTOCOL_ERROR') }
  if (!isRecord(parsed)) throw new LlmError('Sub2API returned a non-object streaming event.', 'PROTOCOL_ERROR')
  return feedSub2ApiChatPayload(state, parsed)
}
export function assertSub2ApiStreamComplete(state: Sub2ApiChatStreamState): void {
  if (!state.sawDone && state.finishReason === null) throw new LlmError('Sub2API chat stream ended before its terminal event.', 'PROTOCOL_ERROR')
}
