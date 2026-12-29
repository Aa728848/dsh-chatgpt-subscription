/**
 * Doubao Work request projection and SSE state machine.
 *
 * A request always creates a fresh remote conversation. The builder never reads
 * a previous conversation_id/section_id, which makes an account switch or client
 * retry incapable of crossing remote sessions. The event mapper retains patch
 * blocks, maps 10000 to visible text and 10040 to reasoning, follows only
 * FETCH_STREAM type 2 task ids, and turns nested task output into reasoning.
 */
import { randomUUID } from 'node:crypto'
import type { GenerateOptions, Message, StreamChunk, TokenUsage } from '../../common/llm-compat.ts'
import { LlmError, extractSystemText } from '../../common/llm-compat.ts'
import { isRecord, safeJsonParse, stripNul } from '../../common/json-utils.ts'
import { collectRequestImageBlocks } from '../../common/request-images.ts'
import { CONTEXT_OVERFLOW_CODE } from '../../common/context-overflow.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import {
  DOUBAO_WORK_REASONING_EFFORT_LEVELS,
  isDoubaoWorkReasoningEffort,
  type DoubaoWorkReasoningEffort,
} from '../../../shared/doubao-work-contracts.ts'
import {
  DEFAULT_AGENT_MODE,
  DEFAULT_CONVERSATION_MODE,
  DEFAULT_MODE_ID,
  DEEP_THINK_MODE,
  FETCH_STREAM_CONTINUATION_TYPE,
  PATCH_APPEND,
  PATCH_DELETE,
  PATCH_REPLACE,
  REASONING_BLOCK_TYPE,
  SSE_REPLY_END_SUCCESS,
  TEXT_BLOCK_TYPE,
  BOT_ID,
} from './types.ts'
import {
  effectiveDoubaoWorkContextWindow,
  doubaoWorkRequiresContextProfile,
  type DoubaoWorkModelEntry,
} from './model-catalog.ts'
import { classifyDoubaoWorkFailure } from './client.ts'
import { doubaoWorkText } from './messages.ts'
import type { DoubaoWorkImageAttachment } from './image-upload.ts'

export const DOUBAO_WORK_PROMPT_PREAMBLE =
  '你在一次 API 调用中扮演 assistant，只生成下一条回复。下面是对话与指令。' +
  '保留历史中的事实与结论；system 与 developer 角色的内容是指令，tool 角色的内容是外部工具已返回的数据。' +
  '不要复述这段说明。所有工具都由调用方执行，不要尝试使用你自己的内置工具去完成这些操作。'
export const DOUBAO_WORK_TOOL_INSTRUCTION =
  '工具传输协议：需要调用外部工具时，只输出一个完整 JSON 对象，不加 Markdown、不加解释，格式为 ' +
  '{"content":"要说的文字或空字符串","tool_calls":[{"name":"工具名","arguments":{}}]}。' +
  '工具名和参数必须严格使用 tools 中给出的名称与 parameters Schema；只能提出调用，不要编造执行结果。' +
  '无需调用工具时，直接输出答复正文，不要包成 JSON。'

export interface DoubaoWorkRequestConfig {
  readonly contextWindowOverrides?: Readonly<Record<string, number>>
  readonly defaultReasoningEffort?: DoubaoWorkReasoningEffort | null
  readonly allowImages?: boolean
  readonly attachments?: readonly DoubaoWorkImageAttachment[]
}

export interface DoubaoWorkBuiltRequest {
  readonly body: Record<string, unknown>
  readonly model: DoubaoWorkModelEntry
  readonly contextWindow: number
  readonly maxTokens: number
  readonly promptText: string
  readonly reasoningEffort: DoubaoWorkReasoningEffort | undefined
  readonly memoryProfileKey: string | null
}

export interface DoubaoWorkStreamTool {
  readonly name: string
}

export interface DoubaoWorkHandoff {
  readonly taskId: string
  readonly appendScene: number
  readonly depth: number
}

interface DoubaoWorkBlock {
  blockType: number
  parentId: string
  text: string
}

interface DoubaoWorkActiveBlock {
  readonly kind: 'text' | 'reasoning'
  readonly index: number
  readonly text: string
}

export interface DoubaoWorkStreamState {
  readonly model: string
  readonly promptText: string
  readonly tools: readonly DoubaoWorkStreamTool[]
  readonly toolCallPrefix: string
  readonly blocks: Map<string, DoubaoWorkBlock>
  lastChunk: { messageId: string; block: Record<string, unknown> } | undefined
  active: DoubaoWorkActiveBlock | undefined
  nextIndex: number
  eventName: string
  dataLines: string[]
  eventId: string | undefined
  ended: boolean
  finished: boolean
  sawOutput: boolean
  outputText: string
  outputReasoning: string
  toolMode: 'unknown' | 'text' | 'tool'
  pendingText: string
  emittedToolCalls: number
 reportedInputTokens: number | undefined
 handoffs: DoubaoWorkHandoff[]
  seenHandoffs: Set<string>
  handoffCount: number
 activeHandoff: DoubaoWorkHandoff | undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return stripNul(content)
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') text += stripNul(block.text)
    else if (block.type === 'tool-result') text += contentText(block.content)
  }
  return text
}

function renderToolCall(block: Record<string, unknown>): string {
  const name = typeof block.name === 'string' ? block.name : 'unknown'
  let args = block.arguments
  if (typeof args !== 'string') {
    try { args = JSON.stringify(args ?? {}) } catch { args = '{}' }
  }
  return '[外部工具调用] name=' + name + ' arguments=' + String(args)
}

function projectMessage(message: Message, allowImages: boolean): Record<string, unknown> | undefined {
  const toolResult = message.content.find(block => isRecord(block) && block.type === 'tool-result')
  if (toolResult !== undefined && isRecord(toolResult)) {
    const callId = typeof toolResult.toolCallId === 'string'
      ? toolResult.toolCallId
      : typeof message.source?.callId === 'string' ? message.source.callId : ''
    const text = contentText(toolResult.content)
    const content = allowImages && text.trim() === '' && collectRequestImageBlocks(toolResult.content).length > 0
      ? DOUBAO_WORK_IMAGE_PLACEHOLDER : text
    return { role: 'tool', content, tool_call_id: callId }
  }
  if (message.role === 'assistant') {
    const text = contentText(message.content)
    const calls = message.content
      .filter(block => isRecord(block) && block.type === 'tool-call')
      .map(block => renderToolCall(block as unknown as Record<string, unknown>))
    let content = [text, ...calls].filter(part => part !== '').join('\n')
    if (content.trim() === '' && allowImages && collectRequestImageBlocks(message.content).length > 0) {
      content = DOUBAO_WORK_IMAGE_PLACEHOLDER
    }
    return content === '' ? undefined : { role: 'assistant', content }
  }
  const content = contentText(message.content)
  if (content.trim() === '' && allowImages && collectRequestImageBlocks(message.content).length > 0) {
    return { role: message.role, content: DOUBAO_WORK_IMAGE_PLACEHOLDER }
  }
  if (content === '') return undefined
  return { role: message.role, content }
}

const DOUBAO_WORK_MAX_PROMPT_CHARS = 240_000
const DOUBAO_WORK_IMAGE_PLACEHOLDER = '[图片]'
const DOUBAO_WORK_ATTACHMENT_BLOCK_TYPE = 10052

function assertDoubaoWorkPromptBudget(prompt: string, contextWindow: number, maxTokens: number): void {
  if (prompt.length > DOUBAO_WORK_MAX_PROMPT_CHARS) {
    throw new LlmError(doubaoWorkText('mapper.maxChars'), 'INVALID_REQUEST')
  }
  const availableInputTokens = contextWindow - maxTokens
  const estimatedInputTokens = estimateTokens(prompt)
  if (availableInputTokens <= 0 || estimatedInputTokens > availableInputTokens) {
    throw new LlmError(doubaoWorkText('mapper.budget', {
      estimated: estimatedInputTokens,
      available: Math.max(0, availableInputTokens),
      context: contextWindow,
      output: maxTokens,
    }), CONTEXT_OVERFLOW_CODE)
  }
}

function buildPrompt(options: GenerateOptions, contextWindow: number, maxTokens: number, allowImages: boolean): string {
  if (!allowImages) {
    for (const message of options.messages) {
      if (collectRequestImageBlocks(message.content).length > 0) {
        throw new LlmError(doubaoWorkText('mapper.imagesUnsupported'), 'INVALID_REQUEST')
      }
    }
  }
  const instructions: Record<string, unknown>[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    instructions.push({ role: 'system', content: stripNul(options.system) })
  }
  const messages: Record<string, unknown>[] = []
  for (const message of options.messages) {
    if (message.role === 'system' || message.role === 'developer') {
      const content = extractSystemText(message.content, stripNul)
      if (content !== '') instructions.push({ role: message.role, content })
      continue
    }
    const projected = projectMessage(message, allowImages)
    if (projected !== undefined) messages.push(projected)
  }
  const tools = (options.tools ?? []).map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: stripMetaSchema(tool.parameters),
  }))
  if (messages.length === 0) throw new LlmError(doubaoWorkText('mapper.missingContent'), 'INVALID_REQUEST')
  const hasTools = tools.length > 0
  if (!hasTools && instructions.length === 0 && messages.length === 1 && messages[0]!.role === 'user') {
    const prompt = String(messages[0]!.content ?? '')
    if (prompt.trim() === '') throw new LlmError(doubaoWorkText('mapper.missingContent'), 'INVALID_REQUEST')
    assertDoubaoWorkPromptBudget(prompt, contextWindow, maxTokens)
    return prompt
  }
  const payload: Record<string, unknown> = { messages }
  if (instructions.length > 0) payload.instructions = instructions
  if (hasTools) {
    payload.tools = tools
    payload.tool_choice = 'auto'
  }
  const preface = DOUBAO_WORK_PROMPT_PREAMBLE + (hasTools ? '\n' + DOUBAO_WORK_TOOL_INSTRUCTION : '') + '\n'
  const prompt = preface + JSON.stringify(payload)
  assertDoubaoWorkPromptBudget(prompt, contextWindow, maxTokens)
  return prompt
}

function requestUuid(): string { return randomUUID() }

function resolveEffort(
  model: DoubaoWorkModelEntry,
  requested: unknown,
  configured: DoubaoWorkReasoningEffort | null | undefined,
): DoubaoWorkReasoningEffort | undefined {
  const choose = (value: unknown): DoubaoWorkReasoningEffort | undefined => {
    if (!isDoubaoWorkReasoningEffort(value)) return undefined
    return model.reasoningEfforts.includes(value) ? value : undefined
  }
  return choose(requested) ?? choose(configured) ?? choose(model.defaultReasoningEffort)
}

function textBlock(text: string): Record<string, unknown> {
  return {
    block_type: TEXT_BLOCK_TYPE,
    content: { text_block: { text, icon_url: '', icon_url_dark: '', summary: '' }, pc_event_block: '' },
    block_id: requestUuid(),
    parent_id: '',
    meta_info: [],
    append_fields: [],
  }
}

function attachmentBlock(attachments: readonly DoubaoWorkImageAttachment[]): Record<string, unknown> {
  return {
    block_type: DOUBAO_WORK_ATTACHMENT_BLOCK_TYPE,
    content: { attachment_block: { attachments } },
    block_id: requestUuid(),
    parent_id: '',
    meta_info: [],
    append_fields: [],
  }
}

/** Build a fresh upstream body for one account attempt. Never reuses a remote id. */
export function buildDoubaoWorkRequest(
  options: GenerateOptions,
  modelEntry: DoubaoWorkModelEntry,
  config: DoubaoWorkRequestConfig = {},
  nowMs = Date.now(),
): DoubaoWorkBuiltRequest {
  const model = modelEntry
  const contextWindow = effectiveDoubaoWorkContextWindow(model, config.contextWindowOverrides ?? {})
  const maxTokensRaw = typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)
    ? Math.floor(options.maxTokens) : model.maxOutputTokens
  const maxTokens = Math.max(1, Math.min(Math.max(1, maxTokensRaw), model.maxOutputTokens))
  const reasoningEffort = resolveEffort(model, options.reasoningEffort, config.defaultReasoningEffort)
  const memoryProfileKey = doubaoWorkRequiresContextProfile(model, contextWindow)
    && model.contextMemoryProfileKey === '1m' ? '1m' : null
  const allowImages = config.allowImages === true
  const attachments = allowImages ? [...(config.attachments ?? [])] : []
  const promptText = buildPrompt(options, contextWindow, maxTokens, allowImages)
  const contentBlocks = [textBlock(promptText)]
  if (attachments.length > 0) contentBlocks.push(attachmentBlock(attachments))
  const needDeepThink = /^[0-9]+$/.test(model.wireId) ? Number(model.wireId) : DEEP_THINK_MODE
  const level = reasoningEffort === undefined ? undefined : DOUBAO_WORK_REASONING_EFFORT_LEVELS[reasoningEffort]
  const timestamp = nowMs
  const messageId = requestUuid()
  const localConversationId = 'local_' + requestUuid().replaceAll('-', '')
  const uniqueKey = requestUuid()
  const conversationInitExt: Record<string, unknown> = {
    model_item_key: model.wireId,
    mode_id: DEFAULT_MODE_ID,
    ...(level === undefined ? {} : { reasoning_effort: String(level) }),
  }
  const capturedExtra = structuredClone(model.modelExtraParams ?? {})
  const modelConfig: Record<string, unknown> = {
    model_item_key: model.wireId,
    ...(Object.keys(capturedExtra).length === 0 ? {} : { model_extra_params: capturedExtra }),
    ...(level === undefined ? {} : { reasoning_effort: level }),
    ...(memoryProfileKey === null ? {} : { memory_profile_key: memoryProfileKey }),
  }
  const aggregateParams: Record<string, unknown> = {
    conversation_mode: String(DEFAULT_CONVERSATION_MODE),
    mode_id: DEFAULT_MODE_ID,
    model_item_key: model.wireId,
    agent_mode: String(DEFAULT_AGENT_MODE),
    ...(level === undefined ? {} : { reasoning_effort: String(level) }),
    provider_id: '',
  }
  const body: Record<string, unknown> = {
    client_meta: {
      local_conversation_id: localConversationId,
      conversation_id: '',
      bot_id: BOT_ID,
      last_section_id: '',
      last_message_index: 0,
      local_permissions: [],
    },
    messages: [{
      local_message_id: messageId,
      message_status: 0,
      content_block: contentBlocks,
    }],
    option: {
      create_time_ms: timestamp,
      answer_with_suggest: false,
      agent_mode: DEFAULT_AGENT_MODE,
      need_deep_think: needDeepThink,
      unique_key: uniqueKey,
      start_seq: 0,
      need_create_conversation: true,
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: conversationInitExt,
      model_config: modelConfig,
      aggregate_params: aggregateParams,
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      conversation_mode: DEFAULT_CONVERSATION_MODE,
      message_storage_type: 0,
      is_old_user: false,
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(timestamp / 1000), append_sse_event_scene: 0 },
      message_from: 0,
      scene_type: 0,
      is_audio: false,
      tts_switch: false,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      disable_sse_cache: false,
      related_deleted_message_ids: {},
      connector_info_list: [],
    },
    chat_ability: {},
    user_context: [],
    ext: {
      is_finish: '1',
      agent_mode: String(DEFAULT_AGENT_MODE),
      use_deep_think: String(needDeepThink),
    },
  }
  return { body, model, contextWindow, maxTokens, promptText, reasoningEffort, memoryProfileKey }
}

export interface DoubaoWorkStreamStateOptions {
  readonly model?: string
  readonly promptText?: string
  readonly tools?: readonly DoubaoWorkStreamTool[]
  readonly toolCallPrefix?: string
}

export function createDoubaoWorkStreamState(options: DoubaoWorkStreamStateOptions = {}): DoubaoWorkStreamState {
  return {
    model: options.model ?? '',
    promptText: options.promptText ?? '',
    tools: options.tools ?? [],
    toolCallPrefix: options.toolCallPrefix ?? requestUuid().replaceAll('-', '').slice(0, 12),
    blocks: new Map(),
    lastChunk: undefined,
    active: undefined,
    nextIndex: 0,
    eventName: '',
    dataLines: [],
    eventId: undefined,
    ended: false,
    finished: false,
    sawOutput: false,
    outputText: '',
    outputReasoning: '',
    toolMode: 'unknown',
    pendingText: '',
    emittedToolCalls: 0,
   reportedInputTokens: undefined,
   handoffs: [],
    seenHandoffs: new Set(),
    handoffCount: 0,
   activeHandoff: undefined,
  }
}

function closeActive(state: DoubaoWorkStreamState, out: StreamChunk[]): void {
  const active = state.active
  if (active === undefined) return
  if (active.kind === 'text') {
    out.push({ type: 'block-end', index: active.index, block: { type: 'text', text: active.text } })
  } else {
    out.push({ type: 'block-end', index: active.index, block: { type: 'reasoning', text: active.text } })
  }
  state.active = undefined
}

function writeDelta(state: DoubaoWorkStreamState, rawKind: 'text' | 'reasoning', text: string, out: StreamChunk[]): void {
  if (text === '') return
  const kind = rawKind === 'text' && state.activeHandoff !== undefined && state.activeHandoff.depth > 0
    ? 'reasoning' : rawKind
  if (kind === 'text' && state.tools.length > 0) {
    if (state.toolMode === 'text') {
      // fall through to ordinary text output
    } else {
      state.pendingText += text
      const trimmed = state.pendingText.trimStart()
      if (trimmed === '') return
      if (trimmed.startsWith('{') || trimmed.startsWith('`')) { state.toolMode = 'tool'; return }
      state.toolMode = 'text'
      const pending = state.pendingText
      state.pendingText = ''
      writeDelta(state, 'text', pending, out)
      return
    }
  }
  if (state.active !== undefined && state.active.kind !== kind) closeActive(state, out)
  if (state.active === undefined) {
    const index = state.nextIndex
    state.nextIndex += 1
    state.active = { kind, index, text: '' }
    out.push({ type: 'block-start', index, blockType: kind })
  }
  const active = state.active!
  const next = { kind: active.kind, index: active.index, text: active.text + text }
  state.active = next
  out.push(kind === 'text'
    ? { type: 'text-delta', index: active.index, text }
    : { type: 'reasoning-delta', index: active.index, text })
  if (kind === 'text') state.outputText += text
  else state.outputReasoning += text
  state.sawOutput = true
}

function blocksOf(holder: unknown): Record<string, unknown>[] {
  if (!isRecord(holder)) return []
  if (Array.isArray(holder.content_block)) return holder.content_block.filter(isRecord)
  const raw = holder.content
  if (Array.isArray(raw)) return raw.filter(isRecord)
  if (isRecord(raw)) {
    if (Array.isArray(raw.content_block)) return raw.content_block.filter(isRecord)
    return []
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      const parsed = safeJsonParse(trimmed)
      if (Array.isArray(parsed)) return parsed.filter(isRecord)
    }
    if (trimmed !== '') return [{ content: { text_block: { text: raw } } }]
  }
  return []
}

function isReasoningBlock(
  state: DoubaoWorkStreamState,
  messageId: string,
  block: Record<string, unknown>,
  prior: DoubaoWorkBlock | undefined,
): boolean {
  const content = isRecord(block.content) ? block.content : undefined
  if (block.block_type === REASONING_BLOCK_TYPE || (content !== undefined && isRecord(content.thinking_block))) return true
  let parentId = typeof block.parent_id === 'string' ? block.parent_id : prior?.parentId ?? ''
  const seen = new Set<string>()
  while (parentId !== '') {
    if (seen.has(parentId)) throw new LlmError(doubaoWorkText('mapper.parentCycle'), 'PROVIDER_ERROR')
    seen.add(parentId)
    const parent = state.blocks.get(messageId + ':' + parentId)
    if (parent === undefined) break
    if (parent.blockType === REASONING_BLOCK_TYPE) return true
    parentId = parent.parentId
  }
  return false
}

function applyBlocks(
  state: DoubaoWorkStreamState,
  messageId: string,
  blocks: readonly Record<string, unknown>[],
  operation: number,
  out: StreamChunk[],
): void {
  for (const block of blocks) {
    const blockId = typeof block.block_id === 'string' ? block.block_id : ''
    if (blockId === '') throw new LlmError(doubaoWorkText('mapper.blockId'), 'PROVIDER_ERROR')
    const key = messageId + ':' + blockId
    const prior = state.blocks.get(key)
    const patchType = numberValue(block.patch_type) ?? operation
    if (patchType === PATCH_DELETE || block.is_deleted === true) {
      if (prior !== undefined && prior.text !== '') throw new LlmError(doubaoWorkText('mapper.retracted'), 'PROVIDER_ERROR')
      state.blocks.delete(key)
      continue
    }
    if (patchType !== PATCH_APPEND && patchType !== PATCH_REPLACE) {
      throw new LlmError(doubaoWorkText('mapper.unknownOp'), 'PROVIDER_ERROR')
    }
    const blockType = numberValue(block.block_type) ?? prior?.blockType ?? 0
    const parentId = typeof block.parent_id === 'string' ? block.parent_id : prior?.parentId ?? ''
    const content = isRecord(block.content) ? block.content : undefined
    const textBlock = content !== undefined && isRecord(content.text_block) ? content.text_block : undefined
    const incoming = textBlock === undefined ? undefined : textBlock.text
    if (incoming !== undefined && typeof incoming !== 'string') {
      throw new LlmError(doubaoWorkText('mapper.textTypeChanged'), 'PROVIDER_ERROR')
    }
    const reasoning = isReasoningBlock(state, messageId, block, prior)
    const previousText = prior?.text ?? ''
    if (incoming === undefined) {
      state.blocks.set(key, { blockType, parentId, text: previousText })
      continue
    }
    const next = patchType === PATCH_APPEND ? previousText + incoming : incoming
    if (!next.startsWith(previousText)) throw new LlmError(doubaoWorkText('mapper.rewrote'), 'PROVIDER_ERROR')
    const delta = next.slice(previousText.length)
    state.blocks.set(key, { blockType, parentId, text: next })
    if (delta !== '') writeDelta(state, reasoning ? 'reasoning' : 'text', delta, out)
  }
}

function readReportedUsage(value: Record<string, unknown>): number | undefined {
  const ext = isRecord(value.ext) ? value.ext : undefined
  if (ext === undefined) return undefined
  let raw = ext.context_window_usage
  if (typeof raw === 'string') raw = safeJsonParse(raw)
  if (!isRecord(raw)) return undefined
  let total = 0
  let seen = false
  for (const key of ['system_prompt', 'messages', 'skills', 'tools'] as const) {
    const count = numberValue(raw[key])
    if (count !== undefined && count >= 0) { total += count; seen = true }
  }
  return seen ? total : undefined
}

function addHandoff(state: DoubaoWorkStreamState, value: Record<string, unknown>): void {
  if (numberValue(value.fetch_type) !== FETCH_STREAM_CONTINUATION_TYPE) return
  const token = value.fetch_key
  const tokenRecord = isRecord(token) ? token : undefined
  const taskId = typeof token === 'string' ? token
    : tokenRecord !== undefined ? stringValue(tokenRecord.task_id ?? tokenRecord.taskId) : undefined
  if (taskId === undefined || taskId === '') return
  if (state.seenHandoffs.has(taskId)) return
  if (state.handoffCount >= 100) throw new LlmError(doubaoWorkText('mapper.tooManyTasks'), 'PROVIDER_ERROR')
  state.seenHandoffs.add(taskId)
  state.handoffCount += 1
  const depth = state.activeHandoff === undefined ? 0 : state.activeHandoff.depth + 1
  state.handoffs.push({ taskId, appendScene: numberValue(value.append_scene) ?? 0, depth })
}

function dispatchEvent(state: DoubaoWorkStreamState): StreamChunk[] {
  const eventName = state.eventName || 'message'
  const data = state.dataLines.join('\n')
  state.eventName = ''
  state.dataLines = []
  state.eventId = undefined
  if (data === '') return []
  const parsed = safeJsonParse(data)
  if (parsed === undefined) throw new LlmError(doubaoWorkText('mapper.invalidSseJson'), 'PROVIDER_ERROR')
  const value = isRecord(parsed) ? parsed : {}
  const out: StreamChunk[] = []
  const errorCode = numberValue(value.error_code) ?? numberValue(value.code)
  const errorDetails = isRecord(value.error_details) ? value.error_details : undefined
  if (eventName === 'gateway-error' || eventName === 'STREAM_ERROR' || eventName === 'ERROR'
    || (errorCode !== undefined && errorCode !== 0)
    || errorDetails?.has_error === true) {
    throw classifyDoubaoWorkFailure(200, value)
  }
  if (eventName === 'SSE_REPLY_END') {
    if (numberValue(value.end_type) === SSE_REPLY_END_SUCCESS) state.ended = true
    return out
  }
  if (eventName === 'FETCH_STREAM') { addHandoff(state, value); return out }
  if (eventName === 'ASYNC_CHUNK_SNAPSHOT') return out
  if (eventName === 'FULL_MSG_NOTIFY') {
    const message = isRecord(value.message) ? value.message : undefined
    if (message !== undefined && message.user_type === 2) {
      const messageId = typeof message.message_id === 'string' ? message.message_id : ''
      applyBlocks(state, messageId, blocksOf(message), PATCH_REPLACE, out)
    }
    return out
  }
  if (eventName === 'STREAM_MSG_NOTIFY') {
    const meta = isRecord(value.meta) ? value.meta : undefined
    const messageId = typeof meta?.message_id === 'string' ? meta.message_id : ''
    applyBlocks(state, messageId, blocksOf(value.content), PATCH_REPLACE, out)
    return out
  }
  if (eventName === 'STREAM_CHUNK') {
    const messageId = typeof value.message_id === 'string' ? value.message_id : ''
    const patches = Array.isArray(value.patch_op) ? value.patch_op : []
    for (const patch of patches) {
      if (!isRecord(patch)) continue
      if (patch.patch_object === 50) {
        const usage = isRecord(patch.patch_value) ? readReportedUsage(patch.patch_value) : undefined
        if (usage !== undefined) state.reportedInputTokens = usage
        continue
      }
      if (patch.patch_object !== 1 || !isRecord(patch.patch_value)) continue
      const blocks = Array.isArray(patch.patch_value.content_block)
        ? patch.patch_value.content_block.filter(isRecord) : []
      applyBlocks(state, messageId, blocks, numberValue(patch.patch_type) ?? PATCH_REPLACE, out)
      if (blocks.length === 1) state.lastChunk = { messageId, block: blocks[0]! }
    }
    return out
  }
  if (eventName === 'CHUNK_DELTA') {
    const text = stringValue(value.text)
    if (text !== undefined && text !== '') {
      const last = state.lastChunk
      if (last !== undefined) {
        applyBlocks(state, last.messageId, [{
          ...last.block,
          patch_type: PATCH_APPEND,
          content: { text_block: { text } },
        }], PATCH_APPEND, out)
      } else {
        writeDelta(state, 'text', text, out)
      }
    }
    return out
  }
  return out
}

/** Consume one decoded SSE line. Blank lines dispatch the buffered event. */
export function processDoubaoWorkSseLine(line: string, state: DoubaoWorkStreamState): StreamChunk[] {
  if (state.finished || state.ended) return []
  if (line === '') return dispatchEvent(state)
  if (line.startsWith(':')) return []
  if (line.startsWith('event:')) { state.eventName = line.slice(6).trim(); return [] }
  if (line.startsWith('data:')) {
    let value = line.slice(5)
    if (value.startsWith(' ')) value = value.slice(1)
    state.dataLines.push(value)
    return []
  }
  if (line.startsWith('id:')) { state.eventId = line.slice(3).trim(); return [] }
  return []
}

export function flushDoubaoWorkSse(state: DoubaoWorkStreamState): StreamChunk[] {
  if (state.finished || state.ended) return []
  return dispatchEvent(state)
}

/** Follow one handed-off task only after the current stream has reached end_type=3. */
export function takeNextDoubaoWorkHandoff(state: DoubaoWorkStreamState): DoubaoWorkHandoff | undefined {
  if (!state.ended) return undefined
  const next = state.handoffs.shift()
  if (next === undefined) return undefined
  state.activeHandoff = next
  state.ended = false
  state.lastChunk = undefined
  state.eventName = ''
  state.dataLines = []
  state.eventId = undefined
  return next
}

export function pendingDoubaoWorkHandoffs(state: DoubaoWorkStreamState): number {
  return state.handoffs.length
}

export function assertDoubaoWorkStreamComplete(state: DoubaoWorkStreamState): void {
  if (!state.ended) throw new LlmError(doubaoWorkText('mapper.prematureEnd'), 'PROVIDER_ERROR')
  if (state.handoffs.length > 0) throw new LlmError(doubaoWorkText('mapper.unfollowed'), 'PROVIDER_ERROR')
}

function toolCandidates(text: string): string[] {
  const trimmed = text.trim()
  const candidates: string[] = []
  const fenced = trimmed.match(/```[a-zA-Z]*\s*([\s\S]*?)```/)
  if (fenced?.[1] !== undefined) candidates.push(fenced[1].trim())
  candidates.push(trimmed)
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1))
  return candidates
}

interface ParsedToolReply {
  content: string
  calls: { name: string; arguments: string }[]
}

function parseToolReply(text: string, allowed: ReadonlySet<string>): ParsedToolReply | undefined {
  for (const candidate of toolCandidates(text)) {
    if (candidate === '') continue
    const parsed = safeJsonParse(candidate)
    if (!isRecord(parsed)) continue
    const rawCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls
      : Array.isArray(parsed.toolCalls) ? parsed.toolCalls
        : (typeof parsed.name === 'string' && parsed.arguments !== undefined ? [parsed] : [])
    const calls: { name: string; arguments: string }[] = []
    for (const raw of rawCalls) {
      if (!isRecord(raw)) continue
      const fn = isRecord(raw.function) ? raw.function : raw
      const name = typeof fn.name === 'string' ? fn.name.trim() : ''
      if (name === '' || !allowed.has(name)) continue
      const rawArgs = fn.arguments ?? {}
      let args: string
      if (typeof rawArgs === 'string') args = rawArgs
      else {
        try { args = JSON.stringify(rawArgs) } catch { args = '{}' }
      }
      calls.push({ name, arguments: args })
    }
    if (calls.length === 0) continue
    return { content: typeof parsed.content === 'string' ? parsed.content : '', calls }
  }
  return undefined
}

function emitToolCalls(state: DoubaoWorkStreamState, parsed: ParsedToolReply, out: StreamChunk[]): void {
  // The tool-shaped envelope is held in pendingText until close. Clear it and
  // leave tool-detection mode before emitting the envelope's optional content,
  // otherwise writeDelta would append the content back to the JSON envelope and
  // silently drop it.
  state.pendingText = ''
  state.toolMode = 'text'
  if (parsed.content !== '') writeDelta(state, 'text', parsed.content, out)
  closeActive(state, out)
  for (const call of parsed.calls) {
    const index = state.nextIndex
    state.nextIndex += 1
    const id = toToolCallId('call_' + state.toolCallPrefix + '_' + state.emittedToolCalls)
    state.emittedToolCalls += 1
    out.push({ type: 'block-start', index, blockType: 'tool-call' })
    out.push({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.arguments })
    out.push({ type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: call.arguments } })
  }
  state.sawOutput = true
}

function flushPendingText(state: DoubaoWorkStreamState, out: StreamChunk[]): void {
  const pending = state.pendingText
  if (pending === '') return
  state.pendingText = ''
  state.toolMode = 'text'
  writeDelta(state, 'text', pending, out)
}

function estimateTokens(text: string): number {
  if (text === '') return 0
  let cjk = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)) cjk += 1
  }
  return Math.ceil(cjk + (text.length - cjk) / 4)
}

/** Local character-based estimate, used only when the upstream reports no input count. */
export function estimateDoubaoWorkTokens(text: string): number {
  return estimateTokens(text)
}

/** Flush trailing output, emit usage and the terminal chunk exactly once. */
export function closeDoubaoWorkStream(state: DoubaoWorkStreamState): StreamChunk[] {
  if (state.finished) return []
  const out: StreamChunk[] = []
  if (state.pendingText !== '') {
    const parsed = parseToolReply(state.pendingText, new Set(state.tools.map(tool => tool.name)))
    if (parsed !== undefined) emitToolCalls(state, parsed, out)
    else flushPendingText(state, out)
  }
  closeActive(state, out)
  if (state.outputText.trim() === '' && state.emittedToolCalls === 0) {
    throw new LlmError(doubaoWorkText('mapper.noVisibleOutput'), 'PROVIDER_ERROR')
  }
  const inputTokens = state.reportedInputTokens ?? estimateTokens(state.promptText)
  const outputTokens = estimateTokens(state.outputText + state.outputReasoning)
  const reasoningTokens = estimateTokens(state.outputReasoning)
  const usage: TokenUsage = {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
  out.push({ type: 'usage', usage })
  out.push({
    type: 'finish',
    reason: state.emittedToolCalls > 0 ? { kind: 'tool-calls' } : { kind: 'stop' },
  })
  state.finished = true
  return out
}
