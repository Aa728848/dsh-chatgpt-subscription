/**
 * Pure DSH -> Claude Messages request mapping. No credential or I/O; identical
 * inputs produce a byte-identical body. Constants and capabilities live in
 * ./types.ts and ./model-catalog.ts. See docs/claude-api-line-plan.md.
 */

import { asString, isRecord } from '../../common/json-utils.ts'
import {
  extractSystemText,
  leadingSystemEndIndex,
  midConversationSystemToUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type Message,
} from '../../common/llm-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  CLAUDE_CODE_BETA_EXTENDED_CACHE_TTL,
  buildClaudeCodeSystemBlocks,
  claudeCodeFirstPartyBetas,
  claudeCodeFirstUserText,
  mergeClaudeCodeBetas,
  type ClaudeCodeFirstPartyContext,
} from '../_claude-shared/claude-code-first-party.ts'
import { toClaudeToolUseId } from '../../common/brand-compat.ts'
import { cleanOrphanedToolCalls } from '../../common/orphan-tool-calls.ts'
import {
  imageBlockToInline,
  unavailableImageText,
  attachmentLabel,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import type { ClaudeApiModelEntry } from './model-catalog.ts'
import type { ClaudeApiSettings } from './token-store.ts'
import {
  CLAUDE_API_BETA_CLEAR_AT,
  CLAUDE_API_ENTRYPOINT,
  CLAUDE_API_BETA_COMPACT,
  CLAUDE_API_BETA_FAST_MODE,
  CLAUDE_API_BETA_INLINE_TOOLS,
  CLAUDE_API_BETA_THINKING_BINDING,
  CLAUDE_API_IDENTITY_TEXT,
  claudeApiMetadataUserId,
} from './types.ts'
import { extractCheckpointSummary, extractCheckpointSupplement } from './compaction.ts'
import { isTurnScopedReminderSource } from '../_claude-shared/turn-scoped-reminders.ts'

/** Everything one request build needs beyond the options and the resolved images. */
export interface ClaudeApiRequestContext {
  entry: ClaudeApiModelEntry
  settings: ClaudeApiSettings
  /** The ONE version this request reports: billing block and fingerprint share it (the UA is the adapter's job). */
  version: string
  deviceId: string
  sessionUuid: string
  firstParty: ClaudeCodeFirstPartyContext
  /** Synchronous lookup of stored server-compaction blocks, keyed by summary text. */
  compactionBlocks?: { lookup(summary: string): { content: string; signature: string; toolChanges?: unknown } | undefined }
}

type Block = Record<string, unknown>
interface WireEntry { role: 'user' | 'assistant' | 'system'; content: Block[]; clear_at?: string }

function safeJson(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}
/** Strip what the wire cannot carry: NUL and unpaired surrogates (same rule as claude/mapper.ts sanitizeText). */
function sanitizeText(text: string): string {
  return text.replace(/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
}
function argumentsText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return '{}'
  try { return JSON.stringify(value) } catch { return '{}' }
}

/** The role one message takes on the wire: developer and tool turns are user turns (claude/mapper.ts wireRoleOf). */
function wireRoleOf(message: Message): 'user' | 'assistant' | 'system' {
  if (message.role === 'system') return 'system'
  return message.role === 'assistant' ? 'assistant' : 'user'
}

function isSameClaudeApiModel(message: Message, response: Record<string, unknown> | undefined, targetModel?: string): boolean {
  if (targetModel === undefined || targetModel.trim() === '') return true
  const want = targetModel.trim().toLowerCase()
  const originModel = asString(response?.model) ?? asString((message.source as { model?: unknown } | undefined)?.model)
  return originModel === undefined || originModel.trim().toLowerCase() === want
}

/** The claude-api replay envelope of one assistant message, or null when it has none or comes from another line/model. */
function replayBlocksOf(message: Message, targetModel?: string): (Block | null)[] | null {
  if (message.source?.kind !== 'model' || !isRecord(message.source.replayState)) return null
  const sourceProvider = asString((message.source as { provider?: unknown }).provider)
  if (sourceProvider !== undefined && sourceProvider !== 'claude-api') return null
  const state = message.source.replayState
  const response = isRecord(state.response) ? state.response : undefined
  if (response?.provider !== 'claude-api') return null
  if (!isSameClaudeApiModel(message, response, targetModel)) return null
  const blocks = Array.isArray(state.blocks) ? state.blocks
    : response !== undefined && Array.isArray(response.blocks) ? response.blocks : null
  if (blocks === null) return null
  return blocks.map(block => isRecord(block) ? structuredClone(block) : null)
}

function canReplayFallbackClaudeApiSignature(message: Message, targetModel?: string): boolean {
  if (message.source === undefined) return true
  if (message.source.kind !== 'model') return false
  const sourceProvider = asString((message.source as { provider?: unknown }).provider)
  if (sourceProvider !== undefined && sourceProvider !== 'claude-api') return false
  const state = isRecord(message.source.replayState) ? message.source.replayState : undefined
  const response = state !== undefined && isRecord(state.response) ? state.response : undefined
  const replayProvider = asString(response?.provider)
  if (replayProvider !== undefined && replayProvider !== 'claude-api') return false
  return isSameClaudeApiModel(message, response, targetModel)
}

/** Whether an assistant turn ends in a server tool result (the alternative predecessor the vendor allows). */
function endsInServerToolResult(message: Message): boolean {
  if (message.role !== 'assistant') return false
  const replay = replayBlocksOf(message)
  if (replay === null) return false
  for (let index = replay.length - 1; index >= 0; index -= 1) {
    const block = replay[index]
    if (block === null) continue
    return typeof block.type === 'string' && block.type !== 'tool_result' && /_tool_result$/.test(block.type)
  }
  return false
}

/**
 * Content-bearing system messages may follow a user or a server-tool-result assistant
 * turn, and must be last or precede an assistant turn; never split tool_use/result.
 */
function legalSystemSlot(wire: readonly Message[], index: number): boolean {
  const previous = wire[index - 1]
  const next = wire[index + 1]
  const follows = previous !== undefined && (wireRoleOf(previous) === 'user' || endsInServerToolResult(previous))
  const precedes = next === undefined || wireRoleOf(next) === 'assistant'
  return follows && precedes
}

/**
 * System runs that keep their slot: first follows a user turn and last precedes an
 * assistant turn or ends the list. Other models fold all systems.
 */
function systemMessagesInPlace(messages: readonly Message[], entry: ClaudeApiModelEntry): ReadonlySet<number> {
  const inPlace = new Set<number>()
  if (!entry.midConversationSystem) return inPlace
  let index = 0
  while (index < messages.length) {
    if (messages[index]?.role !== 'system') { index += 1; continue }
    let end = index
    while (end + 1 < messages.length && messages[end + 1]?.role === 'system') end += 1
    const previous = messages[index - 1]
    const next = messages[end + 1]
    const follows = previous !== undefined && (wireRoleOf(previous) === 'user' || endsInServerToolResult(previous))
    const precedes = next === undefined || wireRoleOf(next) === 'assistant'
    if (follows && precedes) for (let cursor = index; cursor <= end; cursor += 1) inPlace.add(cursor)
    index = end + 1
  }
  return inPlace
}

/** User turns whose source kind is turn-scoped and whose slot is legal become clear_at system messages. */
function turnScopedIndices(wire: readonly Message[], entry: ClaudeApiModelEntry): ReadonlySet<number> {
  const result = new Set<number>()
  if (!entry.midConversationSystem) return result
  for (let index = 0; index < wire.length; index += 1) {
    const message = wire[index]
    if (message === undefined || message.role !== 'user') continue
    if (!isTurnScopedReminderSource(message.source)) continue
    if (!message.content.some(block => block.type === 'text' && typeof block.text === 'string' && block.text !== '')) continue
    // legalSystemSlot already excludes a directly following user turn (spec's extra clause).
    if (legalSystemSlot(wire, index)) result.add(index)
  }
  return result
}

function statesToolChange(message: Message): boolean {
  return message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal')
}

/** Whether the history states a tool change (developer messages are the DSH carrier). */
function hasToolChanges(options: GenerateOptions): boolean {
  return options.messages.some(message => message.role === 'developer' && statesToolChange(message))
}

/** The user-side fallback statement of a tool change at an illegal position (claude/mapper.ts wording). */
function toolChangeNote(message: Message): string {
  const added: string[] = []
  const removed: string[] = []
  for (const block of message.content) {
    if (block.type !== 'tool-addition' && block.type !== 'tool-removal') continue
    const name = typeof block.toolName === 'string' ? block.toolName.trim() : ''
    if (name === '') continue
    if (block.type === 'tool-addition') added.push(name)
    else removed.push(name)
  }
  const notes: string[] = []
  if (added.length > 0) notes.push('[The tool(s) ' + added.map(name => '"' + name + '"').join(', ') + ' are now available.]')
  if (removed.length > 0) {
    notes.push('[The tool(s) ' + removed.map(name => '"' + name + '"').join(', ') + ' are no longer available. Do not call them again: any call will fail.]')
  }
  return notes.join('\n')
}

/** Concatenated text of one message (text blocks and nested tool-result text). */
function textOf(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(sanitizeText(block.text))
    else if (block.type === 'tool-result') parts.push(textOf(block.content))
  }
  return parts.join('')
}

/**
 * First non-reminder text of the first user turn with text; tool results and leading
 * reminders are skipped, and reminder-only turns continue the scan.
 */
export function claudeApiFirstUserText(options: GenerateOptions): string {
  return claudeCodeFirstUserText(options.messages)
}

function imageBlockFor(block: Record<string, unknown>, images: ResolvedRequestImages, _entry: ClaudeApiModelEntry): Block {
  const inline = imageBlockToInline(block, images)
  if (inline === undefined) return { type: 'text', text: unavailableImageText(block) }
  return { type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } }
}

function toolResultText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(sanitizeText(block.text))
    else if (block.type === 'tool-result') parts.push(toolResultText(block.content))
    else if (block.type === 'image') {
      const label = attachmentLabel(block as unknown as Record<string, unknown>)
      parts.push(label ? '[image: ' + label + ']' : '[image]')
    }
  }
  return parts.join('')
}

/** Block-array form of a tool result, or undefined when it holds no image (text-only stays a plain string). */
function toolResultContent(blocks: readonly ContentBlock[], images: ResolvedRequestImages, entry: ClaudeApiModelEntry): Block[] | undefined {
  const out: Block[] = []
  let hasImage = false
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') out.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      hasImage = true
      out.push(imageBlockFor(block as unknown as Record<string, unknown>, images, entry))
      continue
    }
    if (block.type === 'tool-result') {
      const nested = toolResultContent(block.content, images, entry)
      if (nested !== undefined) { hasImage = true; out.push(...nested) }
    }
  }
  if (!hasImage) return undefined
  // An image-only result must still lead with non-empty text (upstream rejects text: '').
  if (out[0]?.type !== 'text') out.unshift({ type: 'text', text: '(see attached image)' })
  return out
}

function userContent(message: Message, images: ResolvedRequestImages, entry: ClaudeApiModelEntry): Block[] {
  const blocks: Block[] = []
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') blocks.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      blocks.push(imageBlockFor(block as unknown as Record<string, unknown>, images, entry))
      continue
    }
    if (block.type === 'tool-result') {
      const rich = toolResultContent(block.content, images, entry)
      blocks.push({
        type: 'tool_result',
        tool_use_id: toClaudeToolUseId(block.toolCallId),
        content: rich ?? toolResultText(block.content),
        ...(block.isError === true ? { is_error: true } : {}),
      })
    }
  }
  return blocks
}

/** One system-role turn: text, images, and tool_addition / tool_removal blocks (claude/mapper.ts shape). */
function systemContent(message: Message, images: ResolvedRequestImages, entry: ClaudeApiModelEntry): Block[] {
  const blocks: Block[] = []
  const pendingText: string[] = []
  const flushText = (): void => {
    if (pendingText.length === 0) return
    const joined = pendingText.length === 1
      ? pendingText[0]!
      : pendingText.map(part => part.trim()).filter(Boolean).join('\n\n')
    pendingText.length = 0
    if (joined !== '') blocks.push({ type: 'text', text: joined })
  }
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') pendingText.push(text)
      continue
    }
    flushText()
    if (block.type === 'image') {
      blocks.push(imageBlockFor(block as unknown as Record<string, unknown>, images, entry))
      continue
    }
    if (block.type === 'tool-addition' || block.type === 'tool-removal') {
      const name = typeof block.toolName === 'string' ? block.toolName.trim() : ''
      if (name === '') continue
      blocks.push({
        type: block.type === 'tool-addition' ? 'tool_addition' : 'tool_removal',
        tool: { type: 'tool_reference', name },
      })
    }
  }
  flushText()
  return blocks
}

/**
 * Assistant turn. Replay the wire envelope verbatim; without one, replay only signed
 * reasoning blocks, since unsigned thinking is a 400.
 */
function assistantContent(message: Message, targetModel?: string): Block[] {
  const replay = replayBlocksOf(message, targetModel)
  if (replay !== null) return replay.filter((block): block is Block => block !== null)
  const allowSignedFallback = canReplayFallbackClaudeApiSignature(message, targetModel)
  const blocks: Block[] = []
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') blocks.push({ type: 'text', text })
      continue
    }
    if (block.type === 'tool-call') {
      const parsed = safeJson(argumentsText(block.arguments))
      blocks.push({ type: 'tool_use', id: toClaudeToolUseId(block.id), name: block.name, input: isRecord(parsed) ? parsed : {} })
      continue
    }
    if (block.type === 'reasoning' && allowSignedFallback) {
      const record = block as unknown as Record<string, unknown>
      const signature = asString(record.signature)
      const data = asString(record.data) ?? asString(record.redacted_data)
      if (data !== undefined) {
        blocks.push({ type: 'redacted_thinking', data, ...(signature !== undefined ? { signature } : {}) })
        continue
      }
      if (signature !== undefined) blocks.push({ type: 'thinking', thinking: asString(record.text) ?? '', signature })
    }
  }
  return blocks
}

/**
 * Merge neighbouring same-role turns. System turns never merge (each is its own
 * instruction), a clear_at turn stays standalone, and the leading compaction block
 * stays its own assistant message (the vendor requires exactly that shape).
 */
function mergeEntries(entries: WireEntry[]): WireEntry[] {
  const merged: WireEntry[] = []
  for (const entry of entries) {
    if (entry.content.length === 0) continue
    const last = merged[merged.length - 1]
    const standalone = entry.role === 'system' || entry.clear_at !== undefined || entry.content[0]?.type === 'compaction'
    const lastStandalone = last !== undefined && (last.role === 'system' || last.clear_at !== undefined || last.content[0]?.type === 'compaction')
    if (!standalone && !lastStandalone && last !== undefined && last.role === entry.role) {
      last.content = [...last.content, ...entry.content]
      continue
    }
    merged.push({ role: entry.role, content: [...entry.content], ...(entry.clear_at !== undefined ? { clear_at: entry.clear_at } : {}) })
  }
  return merged
}

/**
 * The stand-in declaration when every real tool is deferred and the history states a
 * tool change: the vendor refuses a tool change with no active declaration. Shape
 * transcribed from claude/mapper.ts CLAUDE_TOOL_UPDATE_PLACEHOLDER (read, not imported).
 */
const TOOL_UPDATE_PLACEHOLDER: { name: string; description: string; parameters: Record<string, unknown>; deferLoading?: true } = {
  name: 'tool_update_placeholder',
  description: 'Reserved. Keeps one tool declaration active so a mid-conversation tool change stays in the history. Never call it.',
  parameters: { type: 'object', properties: {} },
}

/** Tools send exactly name / description / input_schema / defer_loading; no name case normalization. */
function wireTools(options: GenerateOptions): Block[] {
  const tools = options.tools ?? []
  const needsPlaceholder = tools.length > 0 && tools.every(tool => tool.deferLoading === true) && hasToolChanges(options)
  const all = needsPlaceholder ? [TOOL_UPDATE_PLACEHOLDER, ...tools] : tools
  return all.map(tool => ({
    name: tool.name,
    description: tool.description ?? '',
    input_schema: stripMetaSchema(tool.parameters),
    ...(tool.deferLoading === true ? { defer_loading: true } : {}),
  }))
}

/** Thinking budgets per level, transcribed from claude/mapper.ts DEFAULT_THINKING_BUDGETS. */
const THINKING_BUDGETS: Readonly<Record<string, number>> = Object.freeze({ low: 2048, medium: 8192, high: 16384 })
const OFF_EFFORTS = new Set(['none', 'off', 'disabled'])

/** The selected effort: the request's own first, then the settings default; 'none' means off. */
function selectedEffort(options: GenerateOptions, settings: ClaudeApiSettings, entry: ClaudeApiModelEntry): string | undefined {
  const raw = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
    ? options.reasoningEffort.trim()
    : settings.defaultReasoningEffort
  if (raw === null || raw === undefined) return undefined
  if (OFF_EFFORTS.has(raw)) return 'none'
  return (entry.reasoningEfforts as readonly string[]).includes(raw) ? raw : undefined
}

interface ThinkingFields { thinking?: Block; outputConfig?: Block; enabled: boolean; budget: number }

/**
 * Thinking form: adaptive, budget or none. Send block_binding only on adaptive
 * preservedThinking requests; disabling is used only where the model permits it.
 */
function thinkingFields(options: GenerateOptions, settings: ClaudeApiSettings, entry: ClaudeApiModelEntry): ThinkingFields {
  const effort = selectedEffort(options, settings, entry)
  const binding = entry.preservedThinking ? { block_binding: { prefix_mismatch_behavior: 'drop_block' } } : {}
  if (effort === 'none' && entry.canDisableThinking && entry.thinkingMode !== 'none') {
    return { thinking: { type: 'disabled' }, enabled: false, budget: 0 }
  }
  if (entry.thinkingMode === 'adaptive') {
    return {
      thinking: { type: 'adaptive', display: 'summarized', ...binding },
      ...(effort !== undefined && effort !== 'none' ? { outputConfig: { effort } } : {}),
      enabled: true,
      budget: 0,
    }
  }
  if (entry.thinkingMode === 'budget') {
    const level = effort !== undefined && effort !== 'none' ? effort : 'medium'
    return { enabled: true, budget: THINKING_BUDGETS[level] ?? 8192, thinking: { type: 'enabled', ...binding } }
  }
  return { enabled: false, budget: 0 }
}

function cacheMarker(settings: ClaudeApiSettings): Block {
  return settings.cacheTtl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
}

const CACHE_MARKABLE_BLOCK_TYPES: ReadonlySet<string> = new Set(['text', 'image', 'tool_result'])

/**
 * Breakpoints on the finished body: system, two latest user tails and last non-deferred
 * tool, at most four. `5m` omits ttl; deferred tools and clear_at carry no marker.
 */
function markCacheBreakpoints(body: Record<string, unknown>, settings: ClaudeApiSettings): void {
  const marker = cacheMarker(settings)
  const system = body.system
  if (Array.isArray(system)) {
    for (const block of system.slice(2)) {
      if (isRecord(block)) {
        const scope = isRecord(block.cache_control) && block.cache_control.scope === 'global' ? 'global' : undefined
        block.cache_control = { ...marker, ...(scope === undefined ? {} : { scope }) }
      }
    }
  }
  const messages = body.messages
  if (Array.isArray(messages)) {
    // Keep the previous USER breakpoint as well as the current one. Otherwise the next
    // request can read only the system/tools cache: the cached history tail no longer
    // carries the breakpoint under which it was written. If the latest user tail is not
    // markable, preserve the existing no-message-marker behavior instead of moving it.
    const historyBlocks: Block[] = []
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const entry = messages[index]
      if (!isRecord(entry) || entry.role !== 'user') continue
      const block = entry.clear_at === undefined && Array.isArray(entry.content)
        ? entry.content[entry.content.length - 1]
        : undefined
      const markable = isRecord(block) && CACHE_MARKABLE_BLOCK_TYPES.has(String(block.type))
      if (historyBlocks.length === 0 && !markable) break
      if (markable) historyBlocks.push(block)
      if (historyBlocks.length === 2) break
    }
    for (const block of historyBlocks) block.cache_control = { ...marker }
  }
  // The tool marker is only legal ABOVE every system block: the wire renders tools
  // before system, so a 'global'-scoped system block ahead of it turns the narrower
  // tool marker into the exact "a global block was found after content with a
  // narrower cache scope" 400. The global system breakpoint already covers every
  // declaration rendered before it, so skip the tool marker there.
  const systemHasGlobal = Array.isArray(system) && system.some(
    block => isRecord(block) && isRecord(block.cache_control) && block.cache_control.scope === 'global',
  )
  const tools = body.tools
  if (!systemHasGlobal && Array.isArray(tools)) {
    const last = [...tools].reverse().find(tool => isRecord(tool) && tool.defer_loading !== true)
    if (isRecord(last)) last.cache_control = { ...marker }
  }

  // Static global + dynamic system + tools + two history markers can total five. Keep the
  // global head and both conversation markers; the non-global system tier is redundant once
  // a history breakpoint covers it. Never demote the global marker to make room.
  if (Array.isArray(system)) {
    let excess = countClaudeApiCacheBreakpoints(body) - 4
    for (const block of system.slice(2)) {
      if (excess <= 0) break
      if (!isRecord(block) || !isRecord(block.cache_control)) continue
      if (block.cache_control.scope === 'global') continue
      delete block.cache_control
      excess -= 1
    }
  }
}

/** How many cache_control markers one built body carries (walks the bytes, not the marking calls). */
export function countClaudeApiCacheBreakpoints(body: unknown): number {
  let count = 0
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const entry of value) visit(entry); return }
    if (!isRecord(value)) return
    if (value.cache_control !== undefined) count += 1
    for (const entry of Object.values(value)) visit(entry)
  }
  visit(body)
  return count
}

/**
 * Build one main-turn Messages request body. Pure: no clock, no randomness, no I/O.
 * The leading compact-checkpoint message is replaced by the stored compaction block
 * when the context's lookup finds it; otherwise it keeps its text form.
 */
export function buildClaudeApiRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  context: ClaudeApiRequestContext,
): Record<string, unknown> {
  const entry = context.entry
  const settings = context.settings
  const firstUserText = claudeApiFirstUserText(options)

  // Replace the checkpoint head first: on the wire it is an assistant message, so
  // placement rules use that role. Leading systems fold, making the first non-system
  // message the first wire entry.
  const leadingEnd = leadingSystemEndIndex(options.messages)
  const headIndex = leadingEnd < options.messages.length ? leadingEnd : -1
  const headMessage = headIndex >= 0 ? options.messages[headIndex] : undefined
  let headStored: { content: string; signature: string; toolChanges?: unknown } | undefined
  let headSupplement: string | null = null
  if (headMessage !== undefined && headMessage.source?.kind === 'compact-checkpoint' && context.compactionBlocks !== undefined) {
    const headText = textOf(headMessage.content)
    const summary = extractCheckpointSummary(headText)
    headStored = summary === null ? undefined : context.compactionBlocks.lookup(summary)
    if (headStored !== undefined) {
      headSupplement = extractCheckpointSupplement(headText)
    }
  }
  const placementMessages: Message[] = headStored !== undefined
    ? options.messages.map((message, index): Message => index === headIndex ? { role: 'assistant', content: [] } : message)
    : options.messages
  const inPlace = systemMessagesInPlace(placementMessages, entry)
  const foldedSystemTexts: string[] = []
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = extractSystemText(options.messages[index]!.content, sanitizeText)
    if (text !== '') foldedSystemTexts.push(text)
  }
  const wire: Message[] = []
  for (let index = leadingEnd; index < placementMessages.length; index += 1) {
    const message = placementMessages[index] as Message
    if (message.role !== 'system' || inPlace.has(index)) {
      wire.push(message)
      continue
    }
    const reminder = midConversationSystemToUserMessage(message, sanitizeText)
    if (reminder !== undefined) wire.push(reminder)
  }
  const turnScoped = turnScopedIndices(wire, entry)

  const entries: WireEntry[] = []
  for (let index = 0; index < wire.length; index += 1) {
    const message = wire[index] as Message
    if (index === 0 && headStored !== undefined) {
      entries.push({
        role: 'assistant',
        content: [{
          type: 'compaction',
          content: headStored.content,
          signature: headStored.signature,
          ...(headStored.toolChanges !== undefined ? { tool_changes: headStored.toolChanges } : {}),
        }],
      })
      if (headSupplement !== null) {
        entries.push({ role: 'user', content: [{ type: 'text', text: headSupplement }] })
      }
      continue
    }
    if (message.role === 'system') {
      entries.push({ role: 'system', content: systemContent(message, images, entry) })
      continue
    }
    if (message.role === 'developer' && statesToolChange(message)) {
      if (legalSystemSlot(wire, index)) {
        entries.push({ role: 'system', content: systemContent(message, images, entry) })
      } else {
        const note = toolChangeNote(message)
        if (note !== '') entries.push({ role: 'user', content: [{ type: 'text', text: note }] })
      }
      continue
    }
    if (turnScoped.has(index)) {
      const content: Block[] = []
      for (const block of message.content) {
        if (block.type === 'text' && typeof block.text === 'string') {
          const text = sanitizeText(block.text)
          if (text !== '') content.push({ type: 'text', text })
        }
      }
      entries.push({ role: 'system', content, clear_at: 'next_user_message' })
      continue
    }
    if (message.role === 'assistant') {
      entries.push({ role: 'assistant', content: assistantContent(message, options.model) })
      continue
    }
    entries.push({ role: 'user', content: userContent(message, images, entry) })
  }

  const systemText = foldedSystemTexts.join('\n\n')
  const system = buildClaudeCodeSystemBlocks({
    version: context.version,
    entrypoint: CLAUDE_API_ENTRYPOINT,
    firstUserText,
    context: context.firstParty,
    identityText: CLAUDE_API_IDENTITY_TEXT,
    ...(typeof options.system === 'string' && options.system.trim() !== '' ? { staticText: options.system } : {}),
    ...(systemText === '' ? {} : { dynamicText: systemText }),
    cacheTtl: settings.cacheTtl,
  })

  const fields = thinkingFields(options, settings, entry)
  const baseMax = options.maxTokens ?? Math.min(entry.maxOutputTokens, 16_384)
  let maxTokens = Math.min(entry.maxOutputTokens, Math.max(1, baseMax))
  let thinking = fields.thinking
  if (entry.thinkingMode === 'budget' && fields.enabled && fields.budget > 0) {
    // The budget form spends part of the response ceiling: inflate the cap to fit the
    // budget plus answer room, then clamp the budget so an answer always fits.
    maxTokens = Math.max(1024, Math.min(entry.maxOutputTokens, Math.max(baseMax, fields.budget + 4096)))
    const budget = Math.min(fields.budget, maxTokens - 1024)
    thinking = budget >= 1024 ? { type: 'enabled', budget_tokens: budget } : undefined
  }
  if (entry.thinkingMode === 'adaptive' && fields.enabled) {
    // Adaptive thinking is not budgeted separately: it spends the request ceiling, so any
    // ceiling below the model's own output cap can end the turn mid-thought (the advisor's
    // 4096 spent two consultations on thinking and never wrote text). The canonical 2.1.330
    // request sends the full cap for these models, and max_tokens is a ceiling, not a spend.
    maxTokens = entry.maxOutputTokens
  }
  const thinkingEnabled = thinking !== undefined && thinking.type !== 'disabled'
  const tools = wireTools(options)

  const messages = cleanOrphanedToolCalls(mergeEntries(entries), mergeEntries)
  if (messages[messages.length - 1]?.role === 'assistant') {
    messages.push({ role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] })
  }
  const body: Record<string, unknown> = {
    model: options.model,
    messages,
    system,
    ...(tools.length > 0 ? { tools } : {}),
    metadata: { user_id: claudeApiMetadataUserId(context.deviceId, context.sessionUuid) },
    max_tokens: maxTokens,
    ...(thinking === undefined ? {} : { thinking }),
    ...(thinkingEnabled && entry.contextEditing ? { context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] } } : {}),
    ...(fields.outputConfig === undefined ? {} : { output_config: fields.outputConfig }),
    ...(settings.fastMode && entry.fastMode !== null ? { speed: 'fast' } : {}),
    ...(entry.supportsTemperature && !thinkingEnabled && options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop_sequences: [...options.stop] } : {}),
    diagnostics: { previous_message_id: null },
    stream: true,
  }
  markCacheBreakpoints(body, settings)
  return body
}

/**
 * The anthropic-beta list derived from the FINAL BODY (never from settings): the base
 * set first, then the conditional betas in the spec table's order. A gateway silently
 * strips unlicensed fields, so the header must follow the bytes.
 */
export function deriveClaudeApiBetas(
  body: Record<string, unknown>,
  entry: ClaudeApiModelEntry,
  thinkingTokenCount = true,
): string[] {
  const betas = claudeCodeFirstPartyBetas({
    auth: 'api-key',
    model: typeof body.model === 'string' ? body.model : entry.id,
    thinkingTokenCount,
  })
  const messages = Array.isArray(body.messages) ? body.messages.filter(isRecord) : []
  const contentBlocks = messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(isRecord) : [])
  const hasCompactionBlock = contentBlocks.some(block => block.type === 'compaction')
  const hasTopCompaction = body.compaction !== undefined
  const hasToolChangeBlocks = contentBlocks.some(block => block.type === 'tool_addition' || block.type === 'tool_removal')
  const hasInlineToolDefinition = contentBlocks.some(block => block.type === 'tool_addition' && isRecord(block.tool) && block.tool.type === 'tool_definition')
  const systemBlocks = Array.isArray(body.system) ? body.system.filter(isRecord) : []
  const toolBlocks = Array.isArray(body.tools) ? body.tools.filter(isRecord) : []
  const hasOneHourCache = [...systemBlocks, ...contentBlocks, ...toolBlocks].some(
    block => isRecord(block.cache_control) && block.cache_control.ttl === '1h',
  )
  if (hasOneHourCache) betas.push(CLAUDE_CODE_BETA_EXTENDED_CACHE_TTL)
  if (isRecord(body.thinking) && body.thinking.block_binding !== undefined) betas.push(CLAUDE_API_BETA_THINKING_BINDING)
  if (hasTopCompaction || hasCompactionBlock) betas.push(CLAUDE_API_BETA_COMPACT)
  if (hasInlineToolDefinition || (hasTopCompaction && hasToolChangeBlocks)) betas.push(CLAUDE_API_BETA_INLINE_TOOLS)
  if (messages.some(message => message.clear_at !== undefined)) betas.push(CLAUDE_API_BETA_CLEAR_AT)
  if (body.speed !== undefined && entry.fastMode === 'beta') betas.push(CLAUDE_API_BETA_FAST_MODE)
  return mergeClaudeCodeBetas(betas)
}
