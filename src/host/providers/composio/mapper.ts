import { isRecord } from '../../common/json-utils.ts'
import { CONTEXT_OVERFLOW_CODE } from '../../common/context-overflow.ts'
import { LlmError, type GenerateOptions } from '../../common/llm-compat.ts'
import {
  COMPOSIO_INPUT_ESTIMATE_MARGIN_TOKENS,
  COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS,
  COMPOSIO_MIN_CONTEXT_WINDOW,
} from '../../../shared/composio-contracts.ts'
import { PROVIDER_NAME } from './types.ts'

const TOOL_TAG = 'dsh_local_tool_call'
export interface ComposioLocalToolCall { name: string; arguments: string }

function codePointCount(text: string): number {
  let units = 0
  for (const _char of text) units += 1
  return units
}

/** Heuristic input estimate with a 10% margin; it is not a tokenizer count or a strict token upper bound. */
export function estimateInputTokens(text: string): number {
  return Math.ceil((codePointCount(text) * 11) / 10)
}

function textFromContent(content: readonly any[], role: string): string {
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (!isRecord(block)) throw new LlmError(PROVIDER_NAME + ' only accepts textual conversation content.', 'INVALID_REQUEST')
    if (block.type === 'text' && typeof block.text === 'string') { parts.push(block.text); continue }
    if ((block.type === 'tool-addition' || block.type === 'tool-removal') && (role === 'developer' || role === 'system')) continue
    if (block.type === 'tool-call' && role === 'assistant' && typeof block.name === 'string') {
      let args: unknown = {}
      if (typeof block.arguments === 'string' && block.arguments.trim() !== '') { try { args = JSON.parse(block.arguments) } catch { args = {} } }
      parts.push('<' + TOOL_TAG + '>' + JSON.stringify({ name: block.name, arguments: isRecord(args) ? args : {} }) + '</' + TOOL_TAG + '>')
      continue
    }
    throw new LlmError(PROVIDER_NAME + ' cannot replay content block type "' + String(block.type) + '": only text and local tool history are supported.', 'INVALID_REQUEST')
  }
  return parts.join('')
}

function protocolSection(options: GenerateOptions): string | undefined {
  const tools = options.tools
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const catalog = tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
  return [
    '[local_tool_protocol]',
    'You can request the user\'s LOCAL DSH tools listed below. These are the only tools available for this turn; ignore and never call built-in, web, app, or other server-side tools.',
    'To call local tools, output one or more blocks in exactly this form, with no Markdown fences:',
    '<' + TOOL_TAG + '>{"name":"TOOL_NAME","arguments":{...}}</' + TOOL_TAG + '>',
    'Rules: use exact tool names, valid JSON matching each schema, never invent results, and after emitting calls stop so the local host can execute them and return the results next turn.',
    'This tag protocol is the official tool transport for this chat and runs outside your native tool API. Do not refuse by saying the tool is unavailable. Any prior assistant tag was executed by DSH; the following [local tool result ...] entries are authoritative observations from the user\'s machine. Use them to answer, or emit another tag if more local data is needed.',
    'If no local tool is needed, answer normally without the tag. Available tools (JSON):',
    JSON.stringify(catalog),
  ].join('\n')
}

/** Deterministic text projection. Tool schemas and tool history travel through the explicit local-tool text protocol. */
export interface ComposioPromptProjection {
  /** Skip local messages already present in the remote conversation. */
  from?: number
  /** Include the full tool catalog when tools are new or changed; defaults true for a fresh conversation. */
  includeProtocol?: boolean
  includeReminder?: boolean
  /** Tell the model that previously advertised local tools are no longer available. */
  toolsDisabled?: boolean
}

export function buildComposioPrompt(options: GenerateOptions, projection: ComposioPromptProjection = {}): string {
  const sections: string[] = []
  const from = Math.max(0, Math.min(projection.from ?? 0, options.messages.length))
  const protocol = projection.includeProtocol === false ? undefined : protocolSection(options)
  const system = typeof options.system === 'string' ? options.system.trim() : ''
  if (from === 0 && system !== '') sections.push('[system]\n' + system)
  if (protocol !== undefined) sections.push(protocol)
  for (const message of options.messages.slice(from)) {
    const raw = message as unknown as { content?: readonly any[] | string; role?: string; toolCallId?: string; isError?: boolean }
    const content = typeof raw.content === 'string' ? [{ type: 'text', text: raw.content }] : raw.content
    if (!Array.isArray(content)) continue
    const embedded = content.length === 1 && isRecord(content[0]) && content[0].type === 'tool-result' ? content[0] : undefined
    if (embedded !== undefined) {
      const inner = Array.isArray(embedded.content) ? textFromContent(embedded.content, 'user') : ''
      sections.push('[local tool result id="' + String(embedded.toolCallId ?? '') + '" error="' + String(embedded.isError === true) + '"]\n' + inner)
      continue
    }
    const text = textFromContent(content, message.role)
    if (raw.role === 'tool') {
      sections.push('[local tool result id="' + String(raw.toolCallId ?? '') + '" error="' + String(raw.isError === true) + '"]\n' + text)
    } else if (text !== '' || content.length === 0) {
      sections.push('[' + message.role + ']\n' + text)
    }
  }
  if (protocol !== undefined && projection.includeReminder !== false) sections.push('[local_tool_reminder]\nPrior local tool tags were executed by DSH. Treat [local tool result ...] as real local observations. Answer normally when enough information is available; emit another tag only if another local tool call is required.')
  if (projection.toolsDisabled === true) sections.push('[local_tool_update]\nNo local DSH tools are available for this turn. Do not emit <' + TOOL_TAG + '> tags; answer normally.')
  const prompt = sections.join('\n\n')
  if (prompt.replace(/\[(system|developer|user|assistant|local tool result)[^\]]*\]\n/g, '').trim() === '') {
    throw new LlmError(PROVIDER_NAME + ' cannot send an empty prompt.', 'INVALID_REQUEST')
  }
  return prompt
}

/** Parse only explicitly tagged local tool calls; other text remains ordinary assistant prose. */
export function parseComposioLocalToolCalls(text: string, allowedNames: ReadonlySet<string>): { text: string; calls: ComposioLocalToolCall[] } {
  const calls: ComposioLocalToolCall[] = []
  const pattern = new RegExp('<' + TOOL_TAG + '>([\\s\\S]*?)</' + TOOL_TAG + '>', 'g')
  const opens = (text.match(new RegExp('<' + TOOL_TAG + '>', 'g')) ?? []).length
  const closes = (text.match(new RegExp('</' + TOOL_TAG + '>', 'g')) ?? []).length
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    let value: unknown
    try { value = JSON.parse(match[1]!.trim()) } catch { throw new LlmError(PROVIDER_NAME + ' emitted a malformed local tool call.', 'PROVIDER_ERROR') }
    if (!isRecord(value) || typeof value.name !== 'string' || !isRecord(value.arguments)) throw new LlmError(PROVIDER_NAME + ' local tool call must contain name and arguments object.', 'PROVIDER_ERROR')
    if (!allowedNames.has(value.name)) throw new LlmError(PROVIDER_NAME + ' requested undeclared local tool "' + value.name + '".', 'PROVIDER_ERROR')
    calls.push({ name: value.name, arguments: JSON.stringify(value.arguments) })
  }
  if (opens !== calls.length || closes !== calls.length) throw new LlmError(PROVIDER_NAME + ' emitted an incomplete local tool call block.', 'PROVIDER_ERROR')
  const withoutCalls = text.replace(pattern, '').replace(/```(?:json)?\s*```/g, '').trim()
  if (calls.length === 0) return { text: withoutCalls, calls }
  return { text: withoutCalls, calls }
}

/** Reserve room for conservative baseline output plus any caller-requested tokens. */
export function resolveOutputReservation(options: Pick<GenerateOptions, 'maxTokens'>): number {
  const requested = options.maxTokens
  if (requested === undefined) return COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new LlmError(PROVIDER_NAME + ' maxTokens must be a positive integer when supplied for local budgeting.', 'INVALID_REQUEST')
  }
  return Math.max(COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS, requested)
}

/** Fail clearly when the heuristic estimate does not fit the local budget; history is never silently truncated. */
export function assertComposioInputBudget(prompt: string, contextWindow: number, outputReservation: number, reserveForMarkers = COMPOSIO_INPUT_ESTIMATE_MARGIN_TOKENS): void {
  if (!Number.isSafeInteger(contextWindow) || contextWindow < COMPOSIO_MIN_CONTEXT_WINDOW) {
    throw new LlmError(PROVIDER_NAME + ' has an unusable context window (minimum ' + COMPOSIO_MIN_CONTEXT_WINDOW + ').', 'INVALID_REQUEST')
  }
  if (!Number.isSafeInteger(outputReservation) || outputReservation <= 0 || !Number.isSafeInteger(reserveForMarkers) || reserveForMarkers < 0) {
    throw new LlmError(PROVIDER_NAME + ' has invalid local budget reservations.', 'INVALID_REQUEST')
  }
  const inputBudget = contextWindow - outputReservation - reserveForMarkers
  const estimate = estimateInputTokens(prompt)
  if (inputBudget <= 0 || estimate > inputBudget) {
    throw new LlmError(PROVIDER_NAME + ' estimated input does not fit the local request budget (' + estimate + ' estimated tokens > ' + Math.max(0, inputBudget) + ' available from context ' + contextWindow + ' minus output reservation ' + outputReservation + ' and margin ' + reserveForMarkers + '). Shorten the conversation or raise the context override.', CONTEXT_OVERFLOW_CODE)
  }
}
