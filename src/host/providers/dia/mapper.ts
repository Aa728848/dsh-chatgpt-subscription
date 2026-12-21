/** Pure DSH -> Dia Anthropic payload mapping. Device signatures and I/O stay in the adapter. */
import { asString, isRecord } from '../../common/json-utils.ts'
import type { ContentBlock, GenerateOptions, Message } from '../../common/llm-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  NO_RESOLVED_IMAGES,
  imageBlockToInline,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import {
  bridgeSection,
  buildPayload,
  filterTools,
  repairToolPairs,
  systemWithBridge,
} from './vendor/client.mjs'
import { resolveDiaModel } from './model-catalog.ts'

type Block = Record<string, unknown>

function textOf(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}
function toolResultText(content: readonly ContentBlock[]): string {
  return textOf(content) || '(tool returned no text)'
}
function imagePart(block: Record<string, unknown>, images: ResolvedRequestImages): Block {
  const inline = imageBlockToInline(block, images)
  if (inline === undefined) return { type: 'text', text: unavailableImageText(block) }
  return { type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } }
}
function argumentsValue(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw) as unknown; return isRecord(parsed) ? parsed : {} } catch { return {} }
  }
  return isRecord(raw) ? raw : {}
}
function contentBlocks(blocks: readonly ContentBlock[], role: 'user' | 'assistant', images: ResolvedRequestImages): Block[] {
  const out: Block[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text !== '') out.push({ type: 'text', text: block.text })
    } else if (block.type === 'image' && role === 'user') {
      out.push(imagePart(block as unknown as Record<string, unknown>, images))
    } else if (block.type === 'tool-result' && role === 'user') {
      out.push({ type: 'tool_result', tool_use_id: String(block.toolCallId), content: toolResultText(block.content), ...(block.isError === true ? { is_error: true } : {}) })
    } else if (block.type === 'tool-call' && role === 'assistant') {
      out.push({ type: 'tool_use', id: String(block.id), name: String(block.name), input: argumentsValue(block.arguments) })
    }
  }
  return out
}

export interface DiaIncomingRequest {
  incoming: Record<string, unknown>
  bridged: boolean
  model: string
}

/** Convert DSH history/tools to the Anthropic-shaped object that buildPayload() wraps. */
export function buildDiaIncoming(options: GenerateOptions, images: ResolvedRequestImages = NO_RESOLVED_IMAGES): DiaIncomingRequest {
  const modelEntry = resolveDiaModel(options.model)
  if (modelEntry === undefined) throw new Error('Unknown Dia model: ' + options.model)
  const systemParts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') systemParts.push(options.system.trim())
  const rawMessages: Array<{ role: 'user' | 'assistant'; content: Block[] }> = []
  for (const message of options.messages as readonly Message[]) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(message.content)
      if (text.trim() !== '') systemParts.push(text.trim())
      for (const block of message.content) {
        const b = block as unknown as Record<string, unknown>
        if ((block.type === 'tool-addition' || block.type === 'tool-removal') && typeof b.toolName === 'string') {
          systemParts.push((block.type === 'tool-addition' ? '[Tool available: ' : '[Tool unavailable: ') + b.toolName + ']')
        }
      }
      continue
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = contentBlocks(message.content, role, images)
    if (content.length === 0) continue
    const previous = rawMessages[rawMessages.length - 1]
    if (previous !== undefined && previous.role === role) previous.content.push(...content)
    else rawMessages.push({ role, content })
  }
  if (rawMessages.length === 0) throw new Error('Dia request has no user messages.')
  if (rawMessages[rawMessages.length - 1]?.role === 'assistant') rawMessages.push({ role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] })

  const allTools: Array<Record<string, unknown>> = (options.tools ?? []).map(tool => ({
    name: tool.name,
    description: tool.description ?? '',
    input_schema: stripMetaSchema(tool.parameters),
    ...(tool.deferLoading === true ? { defer_loading: true } : {}),
  }))
  const filtered = filterTools(allTools, { enabled: true })
  const kept = Array.isArray(filtered.kept) ? filtered.kept : []
  const removed = Array.isArray(filtered.removed) ? filtered.removed : []
  const bridged = removed.length > 0
  let system: unknown = systemParts.join('\n\n')
  if (bridged) system = systemWithBridge(system, bridgeSection(removed))
  const repaired = repairToolPairs(rawMessages) as Array<{ role: 'user' | 'assistant'; content: Block[] }>
  const incoming: Record<string, unknown> = {
    model: options.model,
    max_tokens: Math.min(modelEntry.output, typeof options.maxTokens === 'number' && options.maxTokens > 0 ? Math.floor(options.maxTokens) : modelEntry.output),
    messages: repaired,
    ...(system !== '' ? { system } : {}),
    ...(kept.length > 0 ? { tools: kept } : {}),
    ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
    ...(Array.isArray(options.stop) && options.stop.length > 0 ? { stop_sequences: options.stop } : {}),
    stream: true,
  }
  return { incoming, bridged, model: options.model }
}

export interface DiaWireIds { telemetryId: string; sessionId: string; accountUuid: string }
/** Apply Dia metadata and protocol revision without mutating the incoming Anthropic body. */
export function buildDiaWireBody(incoming: Record<string, unknown>, model: string, ids: DiaWireIds): Record<string, unknown> {
  return buildPayload(incoming, { model, deviceId: ids.telemetryId, sessionId: ids.sessionId, accountUuid: ids.accountUuid })
}
export function sseRaw(event: string, json: string): string { return 'event: ' + event + '\ndata: ' + json + '\n\n' }
