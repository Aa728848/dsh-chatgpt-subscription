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
import { DIA_REASONING_EFFORTS, isDiaReasoningEffort, type DiaReasoningEffort } from '../../../shared/dia-contracts.ts'
import { bridgeSection, buildPayload, repairToolPairs, systemWithBridge } from './vendor/client.mjs'
import { ALLOWED_TOOLS } from './vendor/constants.mjs'
import { resolveDiaModel } from './model-catalog.ts'

type Block = Record<string, unknown>
const ALLOWED = new Set<string>(ALLOWED_TOOLS)
/** DSH lower-case built-ins mapped to the only native names Dia accepts. */
const NATIVE_TOOL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  read: 'Read', write: 'Write', edit: 'Edit', glob: 'Glob', grep: 'Grep', bash: 'Bash',
  pwsh: 'PowerShell', powershell: 'PowerShell', skill: 'Skill',
  ask_user_question: 'AskUserQuestion', tool_search: 'ToolSearch',
})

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
function bridgeCallText(name: string, input: Record<string, unknown>): string {
  return '<client_tool_call>' + JSON.stringify({ name, input }) + '</client_tool_call>'
}
interface HistoryContext {
  nativeByOriginal: ReadonlyMap<string, string>
  nativeNames: ReadonlySet<string>
  bridgedCallIds: Set<string>
}
function replayBlocksOf(message: Message, targetModel: string): Block[] | null {
  if (message.source?.kind !== 'model' || !isRecord(message.source.replayState)) return null
  const state = message.source.replayState
  const response = isRecord(state.response) ? state.response : null
  if (response?.provider !== 'dia') return null
  const origin = asString(response.model)
  if (origin !== undefined && origin.toLowerCase() !== targetModel.toLowerCase()) return null
  if (!Array.isArray(state.blocks)) return null
  return state.blocks.map(block => isRecord(block) ? structuredClone(block) as Block : null).filter((block): block is Block => block !== null)
}
function assistantBlocks(message: Message, model: string, context: HistoryContext): Block[] {
  const replay = replayBlocksOf(message, model)
  if (replay !== null) {
    const out: Block[] = []
    for (const block of replay) {
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        if (context.nativeNames.has(block.name)) out.push(block)
        else {
          const id = String(block.id ?? '')
          context.bridgedCallIds.add(id)
          out.push({ type: 'text', text: bridgeCallText(block.name, isRecord(block.input) ? block.input : {}) })
        }
      } else if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text !== '') out.push(block)
      } else out.push(block)
    }
    return out
  }
  const out: Block[] = []
  for (const raw of message.content) {
    if (raw.type === 'text' && typeof raw.text === 'string') {
      if (raw.text !== '') out.push({ type: 'text', text: raw.text })
    } else if (raw.type === 'tool-call') {
      const original = String(raw.name)
      const canonical = context.nativeByOriginal.get(original)
      if (canonical !== undefined) out.push({ type: 'tool_use', id: String(raw.id), name: canonical, input: argumentsValue(raw.arguments) })
      else {
        const id = String(raw.id)
        context.bridgedCallIds.add(id)
        out.push({ type: 'text', text: bridgeCallText(original, argumentsValue(raw.arguments)) })
      }
    } else if (raw.type === 'reasoning') {
      const record = raw as unknown as Record<string, unknown>
      const signature = asString(record.signature)
      const data = asString(record.data) ?? asString(record.redacted_data)
      if (data !== undefined) out.push({ type: 'redacted_thinking', data, ...(signature !== undefined ? { signature } : {}) })
      else if (signature !== undefined) out.push({ type: 'thinking', thinking: asString(record.text) ?? '', signature })
    }
  }
  return out
}
function userBlocks(blocks: readonly ContentBlock[], role: 'user' | 'assistant', images: ResolvedRequestImages, context: HistoryContext): Block[] {
  const out: Block[] = []
  for (const raw of blocks) {
    if (raw.type === 'text' && typeof raw.text === 'string') {
      if (raw.text !== '') out.push({ type: 'text', text: raw.text })
    } else if (raw.type === 'image' && role === 'user') {
      out.push(imagePart(raw as unknown as Record<string, unknown>, images))
    } else if (raw.type === 'tool-result' && role === 'user') {
      const id = String(raw.toolCallId)
      if (context.bridgedCallIds.has(id)) out.push({ type: 'text', text: 'Tool result for ' + id + ':\n' + toolResultText(raw.content) })
      else out.push({ type: 'tool_result', tool_use_id: id, content: toolResultText(raw.content), ...(raw.isError === true ? { is_error: true } : {}) })
    }
  }
  return out
}

export interface DiaIncomingRequest {
  incoming: Record<string, unknown>
  bridged: boolean
  model: string
  /** Wire tool name -> DSH original name, for restoring native tool calls in the response. */
  toolAliases: Record<string, string>
}

/** Convert DSH history/tools to the Anthropic-shaped object that buildPayload() wraps. */
export function buildDiaIncoming(options: GenerateOptions, images: ResolvedRequestImages = NO_RESOLVED_IMAGES, defaultEffort: DiaReasoningEffort | null = null): DiaIncomingRequest {
  const modelEntry = resolveDiaModel(options.model)
  if (modelEntry === undefined) throw new Error('Unknown Dia model: ' + options.model)
  const systemParts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') systemParts.push(options.system.trim())
  const allTools: Array<Record<string, unknown>> = (options.tools ?? []).map(tool => ({
    name: tool.name,
    description: tool.description ?? '',
    input_schema: stripMetaSchema(tool.parameters),
    ...(tool.deferLoading === true ? { defer_loading: true } : {}),
  }))
  const kept: Array<Record<string, unknown>> = []
  const bridgeTools: Array<Record<string, unknown>> = []
  const nativeByOriginal = new Map<string, string>()
  const toolAliases: Record<string, string> = {}
  for (const tool of allTools) {
    const original = String(tool.name ?? '')
    const canonical = ALLOWED.has(original) ? original : NATIVE_TOOL_ALIASES[original]
    if (canonical !== undefined && ALLOWED.has(canonical) && !kept.some(entry => entry.name === canonical) && !nativeByOriginal.has(original)) {
      kept.push(canonical === original ? tool : { ...tool, name: canonical })
      nativeByOriginal.set(original, canonical)
      toolAliases[canonical] = original
    } else bridgeTools.push(tool)
  }
  const bridged = bridgeTools.length > 0
  const bridgeText = bridged ? bridgeSection(bridgeTools) : ''
  const context: HistoryContext = { nativeByOriginal, nativeNames: new Set(kept.map(tool => String(tool.name))), bridgedCallIds: new Set() }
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
    const content = role === 'assistant' ? assistantBlocks(message, modelEntry.id, context) : userBlocks(message.content, role, images, context)
    if (content.length === 0) continue
    const previous = rawMessages[rawMessages.length - 1]
    if (previous !== undefined && previous.role === role) previous.content.push(...content)
    else rawMessages.push({ role, content })
  }
  const systemBase = systemParts.join('\n\n')
  const system: unknown = bridged ? systemWithBridge(systemBase, bridgeText) : systemBase
  if (rawMessages.length === 0) throw new Error('Dia request has no user messages.')
  if (rawMessages[rawMessages.length - 1]?.role === 'assistant') rawMessages.push({ role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] })
  const repaired = repairToolPairs(rawMessages) as Array<{ role: 'user' | 'assistant'; content: Block[] }>
  const requested = typeof options.reasoningEffort === 'string' ? options.reasoningEffort.trim() : ''
  const configured = isDiaReasoningEffort(requested) ? requested : isDiaReasoningEffort(defaultEffort) ? defaultEffort : undefined
  const effort = modelEntry.reasoning ? configured : undefined
  const incoming: Record<string, unknown> = {
    model: options.model,
    max_tokens: Math.min(modelEntry.output, typeof options.maxTokens === 'number' && options.maxTokens > 0 ? Math.floor(options.maxTokens) : modelEntry.output),
    messages: repaired,
    ...(system !== '' ? { system } : {}),
    ...(kept.length > 0 ? { tools: kept } : {}),
    ...(effort === undefined ? {} : { output_config: { effort }, thinking: { type: 'adaptive', display: 'summarized' } }),
    ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
    ...(Array.isArray(options.stop) && options.stop.length > 0 ? { stop_sequences: options.stop } : {}),
    stream: true,
  }
  return { incoming, bridged, model: options.model, toolAliases }
}

export interface DiaWireIds { telemetryId: string; sessionId: string; accountUuid: string }
/** Apply Dia metadata and protocol revision without mutating the incoming Anthropic body. */
export function buildDiaWireBody(incoming: Record<string, unknown>, model: string, ids: DiaWireIds): Record<string, unknown> {
  return buildPayload(incoming, { model, deviceId: ids.telemetryId, sessionId: ids.sessionId, accountUuid: ids.accountUuid })
}
export function sseRaw(event: string, json: string): string { return 'event: ' + event + '\ndata: ' + json + '\n\n' }

/** Rewrite only native tool_use names in a decrypted frame back to the DSH tool names. */
export function rewriteDiaToolFrame(frame: { event: string; json: string }, aliases: Readonly<Record<string, string>>): { event: string; json: string } {
  if (frame.event !== 'content_block_start' || Object.keys(aliases).length === 0) return frame
  let data: unknown
  try { data = JSON.parse(frame.json) } catch { return frame }
  if (!isRecord(data) || !isRecord(data.content_block) || data.content_block.type !== 'tool_use') return frame
  const upstream = asString(data.content_block.name)
  const original = upstream === undefined ? undefined : aliases[upstream]
  if (original === undefined || original === upstream) return frame
  return { ...frame, json: JSON.stringify({ ...data, content_block: { ...data.content_block, name: original } }) }
}
export { DIA_REASONING_EFFORTS }
