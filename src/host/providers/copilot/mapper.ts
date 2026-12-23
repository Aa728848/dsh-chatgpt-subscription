import type { StreamChunk, TokenUsage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { LlmError, formatToolUpdateNotice, type ContentBlock } from '../../common/llm-compat.ts'
import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'
import { appendImageRejectionGuidance } from '../../common/image-input-guidance.ts'
import {
  NO_RESOLVED_IMAGES,
  collectRequestImageBlocks,
  imageBlockToInline,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import type { CopilotReasoningEffort } from '../../../shared/copilot-contracts.ts'
import { PROVIDER_NAME, type CopilotQuotaSnapshotWire } from './types.ts'
import { t } from '../../common/i18n/index.ts'

/** The wire shapes this line speaks, declared here rather than borrowed. The mapper is the only place
 * that knows OpenAI's chat-completions JSON, and it is unit-tested against these DTOs — so the adapter
 * above it cannot quietly change the payload without the mapper's tests noticing. */
export type CopilotContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } }

export interface CopilotToolCall {
  id: string
  name: string
  arguments: string
}

export interface CopilotChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | CopilotContentPart[]
  toolCalls?: CopilotToolCall[]
  toolCallId?: string
  name?: string
}

export interface CopilotToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface CopilotRequestInput {
  model: string
  messages: readonly CopilotChatMessage[]
  tools?: readonly CopilotToolSpec[]
  /** What the resolved model says it accepts; an absent/empty list sends no effort. */
  supportedEfforts?: readonly CopilotReasoningEffort[]
  reasoningEffort?: CopilotReasoningEffort | null
  maxOutputTokens?: number
  temperature?: number
  stop?: readonly string[]
  stream?: boolean
}

export interface CopilotBuiltRequest {
  body: Record<string, unknown>
  /** True when a reasoning effort was actually sent, which the diagnostics log reports. */
  sentReasoningEffort: CopilotReasoningEffort | null
}

function wireMessage(message: CopilotChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: message.role, content: message.content }
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    out.tool_calls = message.toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }))
  }
  if (message.toolCallId !== undefined) out.tool_call_id = message.toolCallId
  if (message.name !== undefined) out.name = message.name
  return out
}

/** An empty assistant message is refused by the endpoint; a tool call row has no text. */
function isSendable(message: CopilotChatMessage): boolean {
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) return true
  if (typeof message.content === 'string') return message.content.trim() !== ''
  return message.content.length > 0
}

/** Build the chat-completions body.
 * `reasoning_effort` is sent only when the model declares support; others answer 400.
 * `max_tokens` is sent only when the caller states one; several models reject a cap.
 * Tools travel as `function` entries with `tool_choice: 'auto'`; no parallel flag is invented.
 */
export function buildCopilotChatRequest(input: CopilotRequestInput): CopilotBuiltRequest {
  const messages = input.messages.filter(isSendable).map(wireMessage)
  if (messages.length === 0) throw new LlmError(t('copilot.nothingToSend', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
  const body: Record<string, unknown> = {
    model: input.model,
    messages,
    stream: input.stream !== false,
  }
  const effort = input.reasoningEffort ?? null
  const supported = input.supportedEfforts ?? []
  const sent = effort !== null && supported.includes(effort) ? effort : null
  if (sent !== null) body.reasoning_effort = sent
  if (input.tools !== undefined && input.tools.length > 0) {
    body.tools = input.tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
    body.tool_choice = 'auto'
  }
  if (input.maxOutputTokens !== undefined && input.maxOutputTokens > 0) body.max_tokens = input.maxOutputTokens
  if (input.temperature !== undefined && Number.isFinite(input.temperature)) body.temperature = input.temperature
  if (input.stop !== undefined && input.stop.length > 0) body.stop = [...input.stop]
  return { body, sentReasoningEffort: sent }
}

/** Per-stream parse state: block indexes, accumulated text and the exact usage. */
export interface CopilotStreamState {
  nextIndex: number
  textIndex: number | null
  reasoningIndex: number | null
  toolIndexes: Map<number, { index: number; id: string; name: string }>
  finished: boolean
  usage: TokenUsage | null
  finishReason: string | null
  sawToolCall: boolean
}

/** The chunk vocabulary brands tool-call ids; the wire does not. */
function brandedToolCallId(value: string): ToolCallId {
  return value as unknown as ToolCallId
}

function projectImagePart(block: Record<string, unknown>, images: ResolvedRequestImages): CopilotContentPart | undefined {
  const inline = imageBlockToInline(block, images)
  if (inline !== undefined) {
    return { type: 'image_url', image_url: { url: `data:${inline.mediaType};base64,${inline.data}` } }
  }
  const rawUrl = typeof block.url === 'string' ? block.url
    : typeof block.dataUrl === 'string' ? block.dataUrl : ''
  if (rawUrl !== '') return { type: 'image_url', image_url: { url: rawUrl } }
  if (block.attachment !== undefined || block.source !== undefined) {
    return { type: 'text', text: unavailableImageText(block) }
  }
  return undefined
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(item => {
    if (typeof item !== 'object' || item === null) return ''
    const record = item as Record<string, unknown>
    if (typeof record.text === 'string') return record.text
    if (record.type === 'tool-result') return toolResultText(record.content)
    return ''
  }).filter(Boolean).join('\n')
}

/** Project the harness message list onto wire DTOs, resolving attachments and lifting tool-result pixels. */
export function projectDshMessages(
  messages: readonly unknown[],
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
): CopilotChatMessage[] {
  const out: CopilotChatMessage[] = []
  const pendingToolImages: CopilotContentPart[] = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    out.push({ role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, ...pendingToolImages.splice(0)] })
  }
  for (const raw of messages) {
    if (typeof raw !== 'object' || raw === null) continue
    const record = raw as Record<string, unknown>
    const roleRaw = typeof record.role === 'string' ? record.role : ''
    const role = roleRaw === 'developer' ? 'system' : roleRaw
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') continue
    const content = record.content
    const carriesToolResult = Array.isArray(content) && content.some(part =>
      typeof part === 'object' && part !== null && (part as Record<string, unknown>).type === 'tool-result')
    if (!carriesToolResult) flushToolImages()
    const toolNotice = Array.isArray(content)
      ? formatToolUpdateNotice(content as readonly ContentBlock[])
      : ''
    let projected: CopilotChatMessage['content'] = ''
    const blockToolCalls: CopilotToolCall[] = []
    let handledToolResults = false
    if (typeof content === 'string') {
      projected = [toolNotice, content].filter(Boolean).join('\n')
    } else if (Array.isArray(content)) {
      const parts: CopilotContentPart[] = []
      if (toolNotice !== '') parts.push({ type: 'text', text: toolNotice })
      const toolResults: Array<{ toolCallId: string; text: string; images: CopilotContentPart[] }> = []
      for (const part of content) {
        if (typeof part === 'string') { parts.push({ type: 'text', text: part }); continue }
        if (typeof part !== 'object' || part === null) continue
        const partRecord = part as Record<string, unknown>
        const text = typeof partRecord.text === 'string' ? partRecord.text : ''
        const type = typeof partRecord.type === 'string' ? partRecord.type : ''
        if (type === 'text' && text !== '') parts.push({ type: 'text', text })
        if (type === 'tool-call') {
          const id = typeof partRecord.id === 'string' ? partRecord.id : ''
          const name = typeof partRecord.name === 'string' ? partRecord.name : ''
          if (id !== '' && name !== '') {
            const args = typeof partRecord.arguments === 'string' ? partRecord.arguments : JSON.stringify(partRecord.arguments ?? {})
            blockToolCalls.push({ id, name, arguments: args })
          }
          continue
        }
        if (type === 'tool-result') {
          const callId = typeof partRecord.toolCallId === 'string' ? partRecord.toolCallId : ''
          const nestedImages: CopilotContentPart[] = []
          for (const block of collectRequestImageBlocks(partRecord.content)) {
            const projected = projectImagePart(block, images)
            if (projected !== undefined) nestedImages.push(projected)
          }
          if (callId !== '') toolResults.push({ toolCallId: callId, text: toolResultText(partRecord.content) || text, images: nestedImages })
          continue
        }
        if (type === 'image' || type === 'image_url') {
          const projected = projectImagePart(partRecord, images)
          if (projected !== undefined) parts.push(projected)
        }
      }
      if (toolResults.length > 0 && parts.length === 0) {
        handledToolResults = true
        for (const result of toolResults) {
          out.push({ role: 'tool', toolCallId: result.toolCallId, content: result.text || '(empty tool result)' })
          pendingToolImages.push(...result.images)
        }
      }
      projected = parts
    }
    if (handledToolResults) continue
    const explicitToolCalls = Array.isArray(record.toolCalls)
      ? record.toolCalls.flatMap((call): CopilotToolCall[] => {
        if (typeof call !== 'object' || call === null) return []
        const callRecord = call as Record<string, unknown>
        const id = typeof callRecord.id === 'string' ? callRecord.id : ''
        const name = typeof callRecord.name === 'string' ? callRecord.name : ''
        if (id === '' || name === '') return []
        const args = typeof callRecord.arguments === 'string' ? callRecord.arguments : JSON.stringify(callRecord.arguments ?? {})
        return [{ id, name, arguments: args }]
      })
      : []
    const toolCalls = explicitToolCalls.length > 0 ? explicitToolCalls : blockToolCalls
    out.push({
      role,
      content: projected,
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
      ...(typeof record.toolCallId === 'string' ? { toolCallId: record.toolCallId } : {}),
    })
  }
  flushToolImages()
  return out
}

export function createCopilotStreamState(): CopilotStreamState {
  return { nextIndex: 0, textIndex: null, reasoningIndex: null, toolIndexes: new Map(), finished: false, usage: null, finishReason: null, sawToolCall: false }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Read OpenAI's `usage` block. Counts are DISJOINT in this repo: `prompt_tokens` includes the cached
 * share, so the cached part is subtracted out of `inputTokens` and reported separately. Reporting a
 * folded total would double-count every cached token in the meter. */
export function copilotUsage(usage: unknown): TokenUsage | null {
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return null
  const record = usage as Record<string, unknown>
  const prompt = numberOrNull(record.prompt_tokens)
  const completion = numberOrNull(record.completion_tokens)
  if (prompt === null && completion === null) return null
  const details = typeof record.prompt_tokens_details === 'object' && record.prompt_tokens_details !== null
    ? record.prompt_tokens_details as Record<string, unknown>
    : {}
  const cached = numberOrNull(details.cached_tokens)
  const completionDetails = typeof record.completion_tokens_details === 'object' && record.completion_tokens_details !== null
    ? record.completion_tokens_details as Record<string, unknown>
    : {}
  const reasoning = numberOrNull(completionDetails.reasoning_tokens)
  const total = numberOrNull(record.total_tokens)
  const usageOut: TokenUsage = {
    inputTokens: Math.max(0, (prompt ?? 0) - (cached ?? 0)),
    outputTokens: completion ?? 0,
  }
  if (total !== null) usageOut.totalTokens = total
  if (cached !== null) usageOut.cacheReadTokens = cached
  if (reasoning !== null) usageOut.reasoningTokens = reasoning
  return usageOut
}

function finishChunk(state: CopilotStreamState): StreamChunk {
  const reason = state.sawToolCall || state.finishReason === 'tool_calls'
    ? { kind: 'tool-calls' as const }
    : state.finishReason === 'length'
      ? { kind: 'max-tokens' as const }
      : { kind: 'stop' as const }
  return { type: 'finish', reason }
}

/** Parse one SSE line into zero or more chunks. Only `data:` payloads matter; comments, blank lines,
 * `event:` names and the `[DONE]` sentinel carry no content. An unparsable payload is skipped rather
 * than thrown: a keep-alive that looks like JSON must not kill a live stream. */
export function processCopilotStreamLine(line: string, state: CopilotStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith(':')) return []
  if (!trimmed.startsWith('data:')) return []
  const payload = trimmed.slice(5).trim()
  if (payload === '' ) return []
  if (payload === '[DONE]') {
    if (state.finished) return []
    state.finished = true
    return [finishChunk(state)]
  }
  let parsed: unknown
  try { parsed = JSON.parse(payload) } catch { return [] }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
  const record = parsed as Record<string, unknown>
  const chunks: StreamChunk[] = []
  const usage = copilotUsage(record.usage)
  if (usage !== null) {
    state.usage = usage
    chunks.push({ type: 'usage', usage })
  }
  const choices = Array.isArray(record.choices) ? record.choices : []
  for (const choice of choices) {
    if (typeof choice !== 'object' || choice === null) continue
    const choiceRecord = choice as Record<string, unknown>
    const delta = typeof choiceRecord.delta === 'object' && choiceRecord.delta !== null
      ? choiceRecord.delta as Record<string, unknown>
      : {}
    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : ''
    if (reasoning !== '') {
      if (state.reasoningIndex === null) {
        state.reasoningIndex = state.nextIndex++
        chunks.push({ type: 'block-start', index: state.reasoningIndex, blockType: 'reasoning' })
      }
      chunks.push({ type: 'reasoning-delta', index: state.reasoningIndex, text: reasoning })
    }
    const text = typeof delta.content === 'string' ? delta.content : ''
    if (text !== '') {
      if (state.textIndex === null) {
        state.textIndex = state.nextIndex++
        chunks.push({ type: 'block-start', index: state.textIndex, blockType: 'text' })
      }
      chunks.push({ type: 'text-delta', index: state.textIndex, text })
    }
    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const call of toolCalls) {
      if (typeof call !== 'object' || call === null) continue
      const callRecord = call as Record<string, unknown>
      const upstreamIndex = typeof callRecord.index === 'number' ? callRecord.index : 0
      const fn = typeof callRecord.function === 'object' && callRecord.function !== null
        ? callRecord.function as Record<string, unknown>
        : {}
      const known = state.toolIndexes.get(upstreamIndex)
      const id = typeof callRecord.id === 'string' && callRecord.id !== '' ? callRecord.id : known?.id ?? 'call_' + upstreamIndex
      const name = typeof fn.name === 'string' ? fn.name : known?.name ?? ''
      let entry = known
      if (entry === undefined) {
        entry = { index: state.nextIndex++, id, name }
        state.toolIndexes.set(upstreamIndex, entry)
        state.sawToolCall = true
        chunks.push({ type: 'block-start', index: entry.index, blockType: 'tool-call' })
      } else if (name !== '' && entry.name === '') {
        entry.name = name
      }
      const argumentsDelta = typeof fn.arguments === 'string' ? fn.arguments : ''
      chunks.push({ type: 'tool-call-delta', index: entry.index, id: brandedToolCallId(entry.id), ...(name === '' ? {} : { name }), argumentsDelta })
    }
    const finish = typeof choiceRecord.finish_reason === 'string' ? choiceRecord.finish_reason : null
    if (finish !== null && finish !== '') {
      state.finishReason = finish
      if (finish === 'tool_calls') state.sawToolCall = true
      if (!state.finished) {
        state.finished = true
        chunks.push(finishChunk(state))
      }
    }
  }
  return chunks
}

/** The stream ended without a finish: a truncated answer, not a complete one. */
export function assertCopilotStreamComplete(state: CopilotStreamState): void {
  if (!state.finished) {
    throw new LlmError(PROVIDER_NAME + ' ended the stream without finishing the answer.', 'PROVIDER_ERROR')
  }
}

/** Classify a non-2xx answer. 401/403 means the credential itself is the problem (expired or
 * plan-less), 429 is rate limiting the pool should cool down for, and everything else is the
 * provider's own 5xx/4xx. */
export function classifyCopilotFailure(status: number, body: string): LlmError {
  const detail = body.trim() === '' ? 'HTTP ' + status : 'HTTP ' + status + ': ' + body.trim().slice(0, 300)
  if (isHttpContextOverflow(status, body)) return new LlmError(PROVIDER_NAME + ' context limit exceeded (' + detail + ').', CONTEXT_OVERFLOW_CODE)
  if (status === 401 || status === 403) return new LlmError(PROVIDER_NAME + ' rejected the credential (' + detail + ').', 'AUTH')
  if (status === 429) return new LlmError(PROVIDER_NAME + ' is rate limiting this account (' + detail + ').', 'RATE_LIMIT')
  if (status === 400) return new LlmError(appendImageRejectionGuidance(PROVIDER_NAME + ' rejected the request (' + detail + ').', status, body), 'PROVIDER_ERROR')
  return new LlmError(PROVIDER_NAME + ' failed: ' + detail, 'SERVER')
}

export type { CopilotQuotaSnapshotWire }
