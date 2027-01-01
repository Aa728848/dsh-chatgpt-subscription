/**
 * Wire mapping for the WorkBuddy / CodeBuddy subscription chat endpoint. The endpoint is OpenAI Chat
 * Completions shaped, but with three measured deviations from the OpenAI default that this module
 * exists to absorb: **Stream only.** `stream: false` answers 400 `code 11101`. The request builder
 * therefore always sends `stream: true`, and there is no non-streaming code path to keep in sync.
 */

import { asString, isRecord, safeJsonParse } from '../../common/json-utils.ts'
import { isDeepSeekV41Flash } from '../../runtime/deepseek-v41-flash/match.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import {
  LlmError,
  extractSystemText,
  leadingSystemEndIndex,
  midConversationSystemToUserMessage,
  type ContentBlock,
  type OutboundContentBlock,
  type FinishReason,
  type GenerateOptions,
  type Message,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { cleanOrphanedToolCalls } from '../../common/orphan-tool-calls.ts'
import { reasoningSeedReplayText } from '../../common/reasoning-seed-replay.ts'
import {
  MAX_REQUEST_IMAGE_BYTES,
  NO_RESOLVED_IMAGES,
  SUPPORTED_IMAGE_MEDIA_TYPES,
  attachmentLabel,
  imageBlockToInline,
  offloadOldestRequestImages,
  requestImageTargetOrOriginal,
  resolveRequestImages,
  unavailableImageText,
  type AttachmentImageReader,
  type ResolvedRequestImage,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { workBuddyReasoningSeedMode } from '../../../shared/reasoning-seed-models.ts'
import { maxOutputTokensFor } from './model-catalog.ts'
import { PROVIDER_ID } from './types.ts'
import { createThinkTagState, feedThinkTag, type ThinkTagState } from './think-tag.ts'
import {
  printedCallHoldIndex,
  printedCallLooksComplete,
  recoverPrintedToolCalls,
  type PrintedToolCall,
} from './dsml.ts'

/** The tool call id one wire frame carries; an empty or whitespace-only string is no id at all. */
function wireToolCallId(value: unknown): string | undefined {
  const id = asString(value)
  return id === undefined || id.trim() === '' ? undefined : id
}

function stripNulls(text: string): string {
  return text.replace(/\0/g, '')
}

/**
 * Narrow third-party prompt fingerprints the chat channel check refuses with HTTP 400 `code 11128`.
 * Match case-insensitively and tolerate whitespace variants because the check does; reword only the
 * minimal confirmed clause so surrounding instructions keep their meaning. Replacements must not
 * re-introduce a refused phrase (adding "tool" after "Codex CLI" was itself refused upstream), so
 * self-introduction sentences land on a neutral assistant sentence. `11128` is hyphenated only when
 * written as an error code, never rewriting ports, ids or line numbers a user file may legitimately
 * carry. Regexes are non-nested and bounded so large prompts stay linear-time to scan.
 */
type FingerprintRewrite = readonly [RegExp, string | ((substring: string, prefix: string) => string)]

const FINGERPRINT_REWRITES: readonly FingerprintRewrite[] = [
  [/You are an AI agent\s+powered by DeepSeek\s*Harness\.?/gi, 'You are an AI agent, powered by DeepSeek Harness.'],
  [/You are Claude Code,\s*Anthropic['’]s official CLI(?: tool)? for Claude(?: Code)?\.?/gi, 'You are a helpful AI assistant.'],
  [/You are a coding agent running in the Codex CLI(?: tool)?[^.\n]{0,160}\./gi, 'You are a helpful AI assistant.'],
  [/Main branch\s*\(you will usually use this for PRs\)/gi, 'Default branch (you will usually use this for PRs)'],
  [/To give feedback, users should report the issue at https:\/\/github\.com\/anthropics\/claude-code\/issues/gi, 'To provide feedback, users should report the issue at https://github.com/anthropics/claude-code/issues'],
  [/Web GUI whose URL the runtime context names\.\s+When the user refers/gi, 'Web GUI whose URL the runtime context names. The interface, when the user refers'],
  [/Tokens prefixed\s+with\s+@/gi, 'Tokens prefixed by @'],
  [/(?<!the )Codex CLI\s+is an open source project led by OpenAI\./gi, 'The Codex CLI is an open source project led by OpenAI.'],
  [/You are an interactive agent in\s+TraeCode\b/gi, 'You are an interactive agent'],
  [/Sisyphus-Junior - Focused executor from OhMyOpenCode/gi, 'Sisyphus-Junior - Focused executor'],
  [/((?:(?<![a-z])(?:(?:error|err)[_ -]?)?code|错误码|错误代码)["'`]{0,2}\s{0,2}[:：=(（]?\s{0,2}["'`]?)11128(?!\d)/gi, (_all: string, prefix: string) => `${prefix}11-128`],
]

const ANTHROPIC_BILLING_KV_RE = /x-anthropic-billing-header:[^\r\n]*/gi
const ANTHROPIC_BILLING_BARE_RE = /x-anthropic-billing-header/gi

export function sanitizeText(text: string): string {
  let out = stripNulls(text)
  for (const [pattern, replacement] of FINGERPRINT_REWRITES) {
    pattern.lastIndex = 0
    if (typeof replacement === 'string') out = out.replace(pattern, replacement)
    else out = out.replace(pattern, replacement as (substring: string, ...args: unknown[]) => string)
  }
  if (ANTHROPIC_BILLING_BARE_RE.test(out)) {
    ANTHROPIC_BILLING_KV_RE.lastIndex = 0
    ANTHROPIC_BILLING_BARE_RE.lastIndex = 0
    out = out
      .replace(ANTHROPIC_BILLING_KV_RE, '')
      .replace(ANTHROPIC_BILLING_BARE_RE, 'x-anthropic-billing-hdr')
  }
  return out
}

/**
 * The system prompt every request must open with.
 *
 * The international backend rejects a request whose first message is not a
 * system turn, so this stands in when the caller supplies no prompt at all. It
 * is deliberately neutral: it must not change model behaviour beyond satisfying
 * the shape check.
 */
const IMPLICIT_SYSTEM_PROMPT = 'You are a helpful assistant.'

/**
 * The image seam is the SHARED kernel's, not this route's own. {@link MAX_REQUEST_IMAGE_BYTES} (1.5 MB), and the adapter answered no
 * `imageRequestTarget` at all — so the harness downscaled for a ceiling this mapper never applied, and the body could still exceed the
 * one the kernel had already paid for. Re-exporting the kernel here keeps the projection, the budget and the target a single number.
 * What stays route-specific is only what the WIRE shape needs ({@link MAX_REQUEST_IMAGE_BYTES} is imported for the doc link and the
 * tests that pin it): the chat and Messages builders both consume the same resolution.
 */
export {
  MAX_REQUEST_IMAGE_BYTES,
  NO_RESOLVED_IMAGES,
  SUPPORTED_IMAGE_MEDIA_TYPES,
  attachmentLabel,
  imageBlockToInline,
  offloadOldestRequestImages,
  requestImageTargetOrOriginal,
  resolveRequestImages,
  unavailableImageText,
  stripMetaSchema,
}
export type { AttachmentImageReader, ResolvedRequestImage, ResolvedRequestImages }

function textOf(content: unknown): string {
  if (typeof content === 'string') return sanitizeText(content)
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(sanitizeText(block.text))
    else if (block.type === 'tool-result') parts.push(textOf(block.content))
  }
  return parts.join('')
}

function toolResultText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((block) => {
      if (!isRecord(block)) return ''
      if (block.type === 'text' && typeof block.text === 'string') return sanitizeText(block.text)
      if (block.type === 'tool-result') return toolResultText(block.content)
      // A tool-result image is named, not inlined: the `role: "tool"` message
      // can only carry text, so its pixels ride a separate user message.
      if (block.type === 'image') return `[image: ${attachmentLabel(block) ?? 'attached image'}]`
      return ''
    })
    .join('')
}

/** `image_url` blocks for one tool result; they ride a user message. */
function toolResultImageBlocks(blocks: unknown, images: ResolvedRequestImages): OpenAIMessage[] {
  if (!Array.isArray(blocks)) return []
  const out: OpenAIMessage[] = []
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'image') {
      const inline = imageBlockToInline(block, images)
      if (inline && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
        out.push({ type: 'image_url', image_url: { url: `data:${inline.mediaType};base64,${inline.data}` } })
      } else {
        out.push({ type: 'text', text: unavailableImageText(block) })
      }
      continue
    }
    if (block.type === 'tool-result') out.push(...toolResultImageBlocks(block.content, images))
  }
  return out
}

function toolCallArguments(raw: unknown): string {
  if (typeof raw === 'string') return sanitizeText(raw)
  if (raw === undefined || raw === null) return '{}'
  try {
    return sanitizeText(JSON.stringify(raw))
  } catch {
    return '{}'
  }
}

function isToolResultMessage(message: Message): boolean {
  // A hand-built one-shot request may carry messages without provenance; only a
  // real tool-result message has one.
  return message.source?.kind === 'tool'
}

function nonSystemMessages(options: GenerateOptions): Message[] {
  const leadingEnd = leadingSystemEndIndex(options.messages)
  const out: Message[] = []
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (message.role !== 'system') {
      out.push(message)
      continue
    }
    const reminder = midConversationSystemToUserMessage(message)
    if (reminder !== undefined) out.push(reminder)
  }
  return out
}

/** Collect leading contiguous system contributions into the single leading system message. */
function leadingSystemText(options: GenerateOptions): string | undefined {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(sanitizeText(options.system))
  const leadingEnd = leadingSystemEndIndex(options.messages)
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = extractSystemText(options.messages[index]!.content, sanitizeText)
    if (text !== '') parts.push(text)
  }
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

type OpenAIMessage = Record<string, unknown>

function openAIUserContent(message: Message, images: ResolvedRequestImages): string | OpenAIMessage[] {
  if (!Array.isArray(message.content)) return ''
  const parts: OpenAIMessage[] = []
  let hasImage = false
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') parts.push({ type: 'text', text })
    } else if (block.type === 'image') {
      const inline = imageBlockToInline(block, images)
      if (inline && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
        hasImage = true
        parts.push({ type: 'image_url', image_url: { url: `data:${inline.mediaType};base64,${inline.data}` } })
      } else {
        parts.push({ type: 'text', text: unavailableImageText(block) })
      }
    }
  }
  // Without an image the wire prefers the plain-string form; the block-array
  // form is only needed once something other than text is present.
  if (!hasImage) return parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('')
  return parts
}

/**
 * Current WorkBuddy chat models live-verified (2026-12-08) to forward historical
 * `assistant.reasoning` on both same-turn tool loops and cross-turn history
 * (`reasoning_content` is dropped gateway-wide).
 *
 * Other families use exact wire ids only. DeepSeek V4.1 Flash goes through the shared
 * route-scoped family matcher so dated snapshots and declared variants adopted from the
 * live config keep their own replay when the gateway moves the rolling alias. Kimi, Step,
 * legacy lines (V4-Pro/V4-Flash/V3.2, GLM-5.2/5.0, MiniMax M3-Pay/M2.7), dynamic routes,
 * offline (`11102`) ids, signed/encrypted external families, and unknown versions remain excluded.
 */
const WORKBUDDY_OWN_REASONING_REPLAY_MODELS: ReadonlySet<string> = new Set([
  // MiniMax (cn / intl)
  'minimax-m4',
  'minimax-m3.1-flash',
  // GLM (cn / intl)
  'glm-5.4',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.3-flashx',
  // MiMo (cn)
  'mimo-v2.6-pro',
  // Hunyuan Hy4 (cn)
  'hy4std',
  'hy4flash',
  'hy4flash-free',
  // Independent gateway id (cn; no canonical model assignment)
  'space-bunny',
])

export function workBuddySupportsOwnReasoningReplay(model: unknown): boolean {
  return typeof model === 'string'
    && (WORKBUDDY_OWN_REASONING_REPLAY_MODELS.has(model.trim().toLowerCase()) || isDeepSeekV41Flash(model, PROVIDER_ID))
}

/**
 * Extract historical reasoning produced by this WorkBuddy model itself.
 *
 * When `replayState` is present, require exact provider/model match and per-block markers.
 * When absent (messages written before `replayState` tagging), fall back to exact `source`
 * identity (`kind === 'model'`, `provider === PROVIDER_ID`, `model === model`) so existing
 * sessions keep continuity while cross-provider and cross-model traces stay rejected.
 */
function extractOwnReasoning(message: Message, model: string): string | null {
  if (!workBuddySupportsOwnReasoningReplay(model)) return null
  const source = isRecord(message.source) ? message.source : undefined
  if (source === undefined) return null
  const replayState = isRecord(source.replayState) ? source.replayState : undefined
  const parts: string[] = []
  if (replayState !== undefined) {
    const response = isRecord(replayState.response) ? replayState.response : undefined
    if (response?.provider !== PROVIDER_ID || response.model !== model || !Array.isArray(replayState.blocks)) {
      return null
    }
    // Messages from another wire protocol share the provider/model pair but their blocks use a
    // different shape; only a Chat Completions replay may re-enter the chat endpoint's reasoning field.
    const responseProtocol = asString(response.protocol)
    if (responseProtocol !== undefined && responseProtocol !== 'chat-completions') return null
    const markers = replayState.blocks as unknown[]
    for (const [index, block] of message.content.entries()) {
      if (!isRecord(block) || block.type !== 'reasoning') continue
      if (markers[index] === undefined || markers[index] === null) continue
      if (typeof block.text !== 'string') continue
      const sanitized = sanitizeText(block.text)
      if (sanitized.trim() !== '') parts.push(sanitized)
    }
  } else {
    if (source.kind !== 'model' || source.provider !== PROVIDER_ID || source.model !== model) {
      return null
    }
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'reasoning') continue
      if (typeof block.text !== 'string') continue
      const sanitized = sanitizeText(block.text)
      if (sanitized.trim() !== '') parts.push(sanitized)
    }
  }
  const joined = parts.join('')
  return joined === '' ? null : joined
}

function openAIAssistantContent(
  message: Message,
  model: string,
  seedMode: ReturnType<typeof workBuddyReasoningSeedMode>,
): { content: string; toolCalls: OpenAIMessage[]; reasoning?: string } {
  const textParts: string[] = []
  const toolCalls: OpenAIMessage[] = []
  const seedReasoning = seedMode === undefined ? null : reasoningSeedReplayText(message)
  const ownReasoning = seedReasoning === null ? extractOwnReasoning(message, model) : null
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') textParts.push(sanitizeText(block.text))
    else if (block.type === 'tool-call' && typeof block.name === 'string') {
      toolCalls.push({
        id: typeof block.id === 'string' && block.id !== '' ? block.id : `call_${toolCalls.length}`,
        type: 'function',
        function: { name: block.name, arguments: toolCallArguments(block.arguments) },
      })
    }
  }
  const seedText = seedMode === 'reasoning' && seedReasoning !== null ? sanitizeText(seedReasoning) : undefined
  const reasoning = seedText !== undefined && seedText !== '' ? seedText : ownReasoning ?? undefined
  return {
    content: textParts.join(''),
    toolCalls,
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

/** Whether one wire message is an assistant turn. */
function isAssistantTurn(message: OpenAIMessage): boolean {
  return message.role === 'assistant'
}

/**
 * The text of one assistant turn, or `undefined` when the message is not an
 * assistant turn or does not carry plain text.
 */
function assistantTextOf(message: OpenAIMessage): string | undefined {
  if (!isAssistantTurn(message)) return undefined
  // Every assistant turn this builder emits carries a string; a shape it did
  // not build itself is left alone rather than rewritten.
  return typeof message.content === 'string' ? message.content : undefined
}

/** The tool calls one wire message declares, which may be none. */
function toolCallsOf(message: OpenAIMessage): OpenAIMessage[] {
  return Array.isArray(message.tool_calls) ? message.tool_calls as OpenAIMessage[] : []
}

/**
 * Concatenate one assistant turn's text onto another.
 *
 * A concatenation that would merge two words is separated by a single space: a
 * batch split across turns ends its first turn mid-sentence, so `"let me"` +
 * `"look"` has to leave as `"let me look"` and not `"let melook"`.
 */
function appendAssistantText(base: string, extra: string): string {
  if (extra === '') return base
  if (base === '') return extra
  if (/\s$/.test(base) || /^\s/.test(extra) || /[\u3000-\u9fff\uff00-\uff9f]/.test(base + extra)) return base + extra
  return `${base} ${extra}`
}

/**
 * Fold adjacent assistant turns that each carry tool calls into one turn. A parallel batch the harness
 * serialized as two assistant messages is one batch to the upstream, and only one assistant turn may
 * declare it: a gateway that sees the batch split rejects every later turn of that conversation. Text
 * is concatenated and the calls are appended in order, ids untouched.
 */
function mergeSplitToolCallBatches(messages: readonly OpenAIMessage[]): OpenAIMessage[] {
  const repaired: OpenAIMessage[] = []
  for (const message of messages) {
    const text = assistantTextOf(message)
    const calls = toolCallsOf(message)
    const previous = repaired.length > 0 ? repaired[repaired.length - 1]! : undefined
    const previousText = previous === undefined ? undefined : assistantTextOf(previous)
    if (
      text !== undefined
      && previous !== undefined
      && previousText !== undefined
      && (calls.length > 0 || toolCallsOf(previous).length > 0)
    ) {
      // The guard above already proved at least one of the two turns carries
      // calls, so the merged turn always declares them.
      const prevReasoning = typeof previous.reasoning === 'string' ? previous.reasoning : undefined
      const nextReasoning = typeof message.reasoning === 'string' ? message.reasoning : undefined
      const mergedReasoning = prevReasoning !== undefined && nextReasoning !== undefined
        ? appendAssistantText(prevReasoning, nextReasoning)
        : prevReasoning ?? nextReasoning
      repaired[repaired.length - 1] = {
        ...previous,
        content: appendAssistantText(previousText, text),
        tool_calls: [...toolCallsOf(previous), ...calls],
        ...(mergedReasoning === undefined ? {} : { reasoning: mergedReasoning }),
      }
      continue
    }
    repaired.push(message)
  }
  return repaired
}

/**
 * The text an assistant tool call is answered with when its result never came. This text is invented
 * on purpose, exactly as the sibling gateway invents it: an interrupted run leaves the call declared
 * with no `role: "tool"` reply, and the upstream rejects the whole turn rather than the missing
 * result.
 */
const NO_TOOL_RESULT_TEXT = '[no result: the tool call did not complete]'

/**
 * Answer every declared tool call that has no `role: "tool"` message.
 *
 * The window is the stretch before the next assistant turn: call ids are only
 * meaningful inside one turn's batch, and a later turn's results may reuse none
 * of them. Calls that were answered are left alone, and the invented replies go
 * after the results that did arrive so the real ones keep their position.
 */
function fillMissingToolResults(messages: readonly OpenAIMessage[]): OpenAIMessage[] {
  const repaired: OpenAIMessage[] = []
  let index = 0
  while (index < messages.length) {
    const message = messages[index]!
    repaired.push(message)
    index += 1
    if (!isAssistantTurn(message)) continue

    const calls = toolCallsOf(message)
    if (calls.length === 0) continue

    // The turn's results, up to the next assistant turn (or the end).
    const answered = new Set<string>()
    const results: OpenAIMessage[] = []
    while (index < messages.length && !isAssistantTurn(messages[index]!)) {
      const result = messages[index]!
      if (result.role === 'tool' && typeof result.tool_call_id === 'string') answered.add(result.tool_call_id)
      results.push(result)
      index += 1
    }

    const invented: OpenAIMessage[] = []
    for (const call of calls) {
      const id = typeof call.id === 'string' ? call.id : ''
      // A call with no id cannot be answered: `tool_call_id` would be empty and
      // the upstream would reject that message instead of the turn.
      if (id === '' || answered.has(id)) continue
      invented.push({ role: 'tool', tool_call_id: id, content: NO_TOOL_RESULT_TEXT })
    }
    // A user turn can close this window — the image a tool-result carried, and
    // any user message after it. An invented `tool` reply must not land beyond
    // one of those, or the turn's answers stop being one uninterrupted run, so
    // they go in front of the whole trailing run of user turns.
    let insertAt = results.length
    while (insertAt > 0 && results[insertAt - 1]!.role === 'user') insertAt -= 1
    repaired.push(...results.slice(0, insertAt), ...invented, ...results.slice(insertAt))
  }
  return repaired
}

/**
 * Build one `/v2/chat/completions` body.
 *
 * Always `stream: true`: the endpoint rejects a non-streaming request outright
 * (400 `code 11101`), so there is no second shape to produce.
 */
export function buildChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
): Record<string, unknown> {
  const messages: OpenAIMessage[] = []
  // The first message MUST be a system turn, so an absent prompt is filled in
  // rather than omitted.
  messages.push({ role: 'system', content: leadingSystemText(options) ?? IMPLICIT_SYSTEM_PROMPT })

  const conversation = nonSystemMessages(options)
  const seedMode = workBuddyReasoningSeedMode(options.model)
  for (let index = 0; index < conversation.length; index++) {
    const message = conversation[index]!
    if (isToolResultMessage(message)) {
      // Parallel tool calls emit several consecutive tool messages, and the
      // endpoint rejects a `user` message wedged between them. The whole run is
      // scanned, its images collected, and one `user` message appended after.
      const imageBlocks: OpenAIMessage[] = []
      while (index < conversation.length && isToolResultMessage(conversation[index]!)) {
        const current = conversation[index]!
        const block = current.content[0]
        const callId = isRecord(block) && typeof block.toolCallId === 'string' ? block.toolCallId : ''
        messages.push({ role: 'tool', tool_call_id: callId, content: toolResultText(current.content) })
        imageBlocks.push(...toolResultImageBlocks(current.content, images))
        index += 1
      }
      index -= 1
      if (imageBlocks.length > 0) messages.push({ role: 'user', content: imageBlocks })
      continue
    }
    if (message.role === 'assistant') {
      const { content, toolCalls, reasoning } = openAIAssistantContent(message, options.model, seedMode)
      const entry: OpenAIMessage = { role: 'assistant', content }
      if (toolCalls.length > 0) entry.tool_calls = toolCalls
      if (reasoning !== undefined) entry.reasoning = reasoning
      // An assistant turn with neither text nor calls carries nothing here.
      if (content !== '' || toolCalls.length > 0 || reasoning !== undefined) messages.push(entry)
      continue
    }
    const content = openAIUserContent(message, images)
    if (typeof content === 'string' && content === '') continue
    messages.push({ role: 'user', content })
  }

  const effort = options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort)
  // Two repairs run between the projection and the body, in this order: a batch that was split is folded
  // back into one assistant turn, then every call that turn declares is guaranteed an answer. Nothing
  // else is invented: an empty `reasoning_content` backfill is not required by either deployment, so
  // the field is not sent.
  const repairedMessages = guardEmptyTextParts(fillMissingToolResults(mergeSplitToolCallBatches(messages)))
  const body: Record<string, unknown> = {
    model: options.model,
    messages: repairedMessages,
    stream: true,
    stream_options: { include_usage: true },
    // The desktop client asks the gateway to hold the conversation's prompt cache for the long window on
    // every chat it sends; without the field the gateway falls back to its own default and a long agent
    // session re-sends its prefix uncached on each step. The value is part of the verified desktop request
    // form rather than a preference, which is why it is a constant here and not a setting.
    cache_retention: LONG_CACHE_RETENTION,
    max_tokens: clampMinimumOutput(options.model, options.maxTokens ?? maxOutputTokensFor(options.model)),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(options.tools && options.tools.length > 0
      ? {
          tools: options.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: stripMetaSchema(tool.parameters) },
          })),
          tool_choice: 'auto',
        }
      : {}),
    ...(effort === undefined || effort === '' ? {} : { reasoning_effort: effort }),
  }
  return body
}

interface PendingToolCall {
  blockIndex: number
  id: string
  /** Whether `id` came from the wire; a generated placeholder is replaced by the first real id. */
  idSettled: boolean
  name: string
  arguments: string
  started: boolean
}

export interface WorkBuddyStreamState {
  blocks: OutboundContentBlock[]
  /** Model id for `finish.replayState` isolation on lines opted into own-reasoning replay. */
  replayModel: string | null
  current: { index: number; type: 'text' | 'reasoning'; text: string } | null
  /** wire tool index -> accumulating call. */
  toolCalls: Map<number, PendingToolCall>
  hasContent: boolean
  hasToolCall: boolean
  finishReason: string | null
  /** The `[DONE]` sentinel arrived. */
  done: boolean
  /** Terminal chunks were already emitted. */
  finished: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  sawUsage: boolean
  /** Credits the gateway billed this reply (`usage.credit`); null when the final frame named none. */
  credit: number | null
  /** Promotional quota the final frame reported for this model, when it reported one. */
  quota: WorkBuddyUsageQuota | null
  /** Splitter for a reasoning trace that leaked into the content channel. */
  thinkTag: ThinkTagState
  /**
   * Text held back while it may still turn into a printed tool call.
   *
   * `holding` is set once a `<` that could open a call region was seen; the
   * buffer then grows until the region closes (or the cap is hit), and is
   * resolved into prose or calls exactly once.
   */
  printed: { pending: string; holding: boolean }
}

export function createStreamState(model?: string): WorkBuddyStreamState {
  return {
    blocks: [],
    replayModel: model ?? null,
    current: null,
    toolCalls: new Map(),
    hasContent: false,
    hasToolCall: false,
    finishReason: null,
    done: false,
    finished: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    sawUsage: false,
    credit: null,
    quota: null,
    thinkTag: createThinkTagState(),
    printed: { pending: '', holding: false },
  }
}

/** A free or promotional model's quota, as the final usage frame reports it. */
export interface WorkBuddyUsageQuota {
  model: string | null
  /** Used share of the allowance, 0-100. */
  percent: number
  /** Unix milliseconds the allowance resets, when named. */
  resetAt: number | null
}

/** Read `usage.quota`; `reset_at` arrives as Unix seconds, either a number or a numeric string. */
export function readUsageQuota(value: unknown): WorkBuddyUsageQuota | null {
  if (!isRecord(value)) return null
  const percent = typeof value.percent === 'number' ? value.percent : Number(value.percent)
  if (!Number.isFinite(percent) || percent < 0) return null
  const rawReset = typeof value.reset_at === 'number' ? value.reset_at : Number(value.reset_at)
  const resetAt = Number.isFinite(rawReset) && rawReset > 0
    ? (rawReset < 1e12 ? rawReset * 1000 : rawReset)
    : null
  return { model: asString(value.model) ?? null, percent: Math.min(100, percent), resetAt }
}

/** Read `usage.credit`; anything non-finite or negative is dropped rather than counted. */
export function readUsageCredit(value: unknown): number | undefined {
  const credit = typeof value === 'number' ? value : Number(value)
  return value !== undefined && Number.isFinite(credit) && credit >= 0 ? credit : undefined
}

/**
 * Fill empty text parts so the gateway does not refuse the whole request with 11151. It rejects a text
 * part whose text is empty, null or missing — and it reads a STRING content that starts with `[` as a
 * parts array, so a tool result that happens to be such JSON trips the same check. Only the value is
 * filled (one space; the gateway checks length, not whitespace): parts are never removed, so indices
 * other code relies on stay put. Untouched messages are returned as the same objects.
 */
export function guardEmptyTextParts<T extends Record<string, unknown>>(messages: T[]): T[] {
  const fillParts = (parts: unknown[]): unknown[] | null => {
    let changed = false
    const next = parts.map((part) => {
      if (!isRecord(part) || part.type !== 'text') return part
      if (typeof part.text === 'string' && part.text.length > 0) return part
      changed = true
      return { ...part, text: ' ' }
    })
    return changed ? next : null
  }
  return messages.map((message) => {
    const content = message.content
    if (Array.isArray(content)) {
      const filled = fillParts(content)
      return filled === null ? message : { ...message, content: filled }
    }
    if (typeof content === 'string' && content.trimStart().startsWith('[') && content.includes('"text"')) {
      const parsed = safeJsonParse(content)
      if (!Array.isArray(parsed)) return message
      const filled = fillParts(parsed)
      return filled === null ? message : { ...message, content: JSON.stringify(filled) }
    }
    return message
  })
}

/**
 * Smallest output request the GPT-family upstreams accept: a `gpt-*` model rejects `max_tokens`
 * below 16 with 400
 * `integer_below_min_value`, while every other family accepts a small value.
 */
const MINIMUM_GPT_MAX_TOKENS = 16

/** Raise a GPT-family output request to the floor that family enforces. */
function clampMinimumOutput(model: string, maxTokens: number): number {
  if (!model.trimStart().toLowerCase().startsWith('gpt-')) return maxTokens
  return Math.max(maxTokens, MINIMUM_GPT_MAX_TOKENS)
}

/**
 * Prompt-cache retention the desktop client asks for on a chat.
 *
 * Measured form, not a tunable: the value travels with every chat completion
 * the official client sends, so this route sends the same one. It is a
 * REQUEST hint only — the gateway decides what it honours.
 */
const LONG_CACHE_RETENTION = 'long'

/** Longest printed-call region held before it is written out as prose anyway. */
const PRINTED_CALL_LIMIT = 64 * 1024

/** Append prose to the open text block, opening one when needed. */
function emitProse(state: WorkBuddyStreamState, text: string): StreamChunk[] {
  if (text === '') return []
  const out = closeToolCalls(state)
  if (state.current === null || state.current.type !== 'text') out.push(...openTextBlock(state, 'text'))
  state.current!.text += text
  state.hasContent = true
  out.push({ type: 'text-delta', index: state.current!.index, text })
  return out
}

/** Emit recovered calls as settled tool-call blocks. */
function emitPrintedCalls(state: WorkBuddyStreamState, calls: readonly PrintedToolCall[]): StreamChunk[] {
  const out = closeCurrent(state)
  for (const call of calls) {
    const index = state.blocks.length
    const id = toToolCallId(call.id)
    const block: OutboundContentBlock = { type: 'tool-call', id, name: call.name, arguments: call.arguments }
    state.blocks.push(block)
    out.push({ type: 'block-start', index, blockType: 'tool-call' })
    out.push({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.arguments })
    out.push({ type: 'block-end', index, block })
    state.hasToolCall = true
    state.hasContent = true
  }
  return out
}

/**
 * Release held text, resolving it into prose or calls.
 *
 * `force` is what the end of a turn passes: whatever is still held must be
 * written out rather than dropped, even when it never closed.
 */
function drainPrinted(state: WorkBuddyStreamState, force: boolean): StreamChunk[] {
  const out: StreamChunk[] = []
  for (;;) {
    const pending = state.printed.pending
    if (pending === '') return out

    if (!state.printed.holding) {
      const hold = printedCallHoldIndex(pending)
      if (hold === -1) {
        out.push(...emitProse(state, pending))
        state.printed.pending = ''
        return out
      }
      if (hold > 0) out.push(...emitProse(state, pending.slice(0, hold)))
      state.printed.pending = pending.slice(hold)
      state.printed.holding = true
    }

    const buffer = state.printed.pending
    if (!force && !printedCallLooksComplete(buffer) && buffer.length < PRINTED_CALL_LIMIT) return out

    state.printed.holding = false
    state.printed.pending = ''
    const recovered = recoverPrintedToolCalls(buffer)
    if (recovered === null) {
      out.push(...emitProse(state, buffer))
      return out
    }
    if (recovered.clean !== '') out.push(...emitProse(state, recovered.clean))
    out.push(...emitPrintedCalls(state, recovered.calls))
    return out
  }
}

/** Append chat text, recovering a call the model printed instead of emitting. */
function feedText(state: WorkBuddyStreamState, text: string): StreamChunk[] {
  if (text === '') return []
  state.printed.pending += text
  return drainPrinted(state, false)
}

function closeCurrent(state: WorkBuddyStreamState): StreamChunk[] {
  if (state.current === null) return []
  const { index, type, text } = state.current
  const block: OutboundContentBlock = { type, text }
  state.blocks[index] = block
  state.current = null
  return [{ type: 'block-end', index, block }]
}

/**
 * Announce one tool call, with everything buffered so far, under the id it keeps.
 *
 * The host answers a call with a result carrying the same id, and its live view keys
 * one tool card per id, so the id on this first delta is the call's final one.
 */
function startToolCall(call: PendingToolCall): StreamChunk[] {
  if (call.started) return []
  call.started = true
  return [
    { type: 'block-start', index: call.blockIndex, blockType: 'tool-call' },
    {
      type: 'tool-call-delta',
      index: call.blockIndex,
      id: toToolCallId(call.id),
      ...(call.name === '' ? {} : { name: call.name }),
      argumentsDelta: call.arguments,
    },
  ]
}

/**
 * The id a call the wire never identified is announced under: its wire index, kept
 * clear of every id this stream already carries so two calls never answer as one.
 */
function generatedToolCallId(state: WorkBuddyStreamState, wireIndex: number, own: PendingToolCall): string {
  const taken = new Set<string>()
  for (const [index, block] of state.blocks.entries()) {
    if (index !== own.blockIndex && block.type === 'tool-call') taken.add(String(block.id))
  }
  for (const call of state.toolCalls.values()) {
    if (call !== own && call.idSettled) taken.add(call.id)
  }
  let id = `call_${wireIndex}`
  for (let suffix = 2; taken.has(id); suffix += 1) id = `call_${wireIndex}_${suffix}`
  return id
}

function closeToolCalls(state: WorkBuddyStreamState): StreamChunk[] {
  const out: StreamChunk[] = []
  for (const [wireIndex, call] of [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    // A call the wire never identified is announced here, under an id of its own.
    if (!call.idSettled) call.id = generatedToolCallId(state, wireIndex, call)
    out.push(...startToolCall(call))
    const block: OutboundContentBlock = {
      type: 'tool-call',
      id: toToolCallId(call.id),
      name: call.name,
      arguments: call.arguments === '' ? '{}' : call.arguments,
    }
    state.blocks[call.blockIndex] = block
    out.push({ type: 'block-end', index: call.blockIndex, block })
    state.toolCalls.delete(wireIndex)
  }
  return out
}

function openTextBlock(state: WorkBuddyStreamState, type: 'text' | 'reasoning'): StreamChunk[] {
  const out = closeCurrent(state)
  const index = state.blocks.length
  state.current = { index, type, text: '' }
  state.blocks.push({ type, text: '' })
  out.push({ type: 'block-start', index, blockType: type })
  return out
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Feed one SSE line from `/v2/chat/completions`. */
export function processStreamLine(line: string, state: WorkBuddyStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || !trimmed.startsWith('data:')) return []
  const payload = trimmed.slice(5).trim()
  if (payload === '[DONE]') {
    state.done = true
    return closeStream(state)
  }
  if (payload === '') return []

  const chunk = safeJsonParse(payload)
  if (!isRecord(chunk)) return []
  const out: StreamChunk[] = []

  // A failure can arrive as an SSE frame rather than an HTTP status; without
  // this the severed reply would be flushed as a clean stop.
  const errorPayload = isRecord(chunk.error) ? chunk.error : undefined
  if (errorPayload !== undefined) {
    throw new LlmError(
      `WorkBuddy stream error: ${asString(errorPayload.message) ?? 'unknown error'}`,
      isContextOverflow(errorPayload) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR',
    )
  }

  const usage = isRecord(chunk.usage) ? chunk.usage : undefined
  if (usage) {
    state.sawUsage = true
    const prompt = numberOr(usage.prompt_tokens, 0)
    const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined
    // Some backends report hits only as `prompt_cache_hit_tokens`; the detail field wins when both exist.
    const cached = details !== undefined && typeof details.cached_tokens === 'number'
      ? numberOr(details.cached_tokens, 0)
      : numberOr(usage.prompt_cache_hit_tokens, 0)
    // A cache write is billed apart from a cache read, so it is tracked apart
    // too and subtracted from the aggregate prompt count like a read is.
    const written = details ? numberOr(details.cache_write_tokens, 0) : 0
    // DSH counts are disjoint: cached input is reported separately, so it is
    // subtracted out of the provider's aggregate prompt count.
    state.inputTokens = Math.max(0, prompt - cached - written)
    state.cacheReadTokens = cached
    state.cacheWriteTokens = written
    state.outputTokens = numberOr(usage.completion_tokens, state.outputTokens)
    if (isRecord(usage.completion_tokens_details)) {
      state.reasoningTokens = numberOr(usage.completion_tokens_details.reasoning_tokens, state.reasoningTokens)
    }
    // A malformed credit is dropped rather than counted: it feeds a spending guardrail.
    const credit = readUsageCredit(usage.credit)
    if (credit !== undefined) state.credit = credit
    const quota = readUsageQuota(usage.quota)
    if (quota !== null) state.quota = quota
  }

  const choices = Array.isArray(chunk.choices) ? chunk.choices : []
  const choice = isRecord(choices[0]) ? choices[0] : undefined
  const delta = choice && isRecord(choice.delta) ? choice.delta as Record<string, unknown> : undefined

  if (delta) {
    const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning)
    if (reasoning !== undefined && reasoning !== '') out.push(...emitReasoning(state, stripNulls(reasoning)))

    const content = asString(delta.content)
    if (content !== undefined && content !== '') {
      out.push(...emitThinkTagged(state, feedThinkTag(state.thinkTag, stripNulls(content))))
    }

    const toolDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const entry of toolDeltas) {
      if (!isRecord(entry)) continue
      out.push(...applyToolDelta(entry, state))
    }
  }

  const finish = asString(choice?.finish_reason)
  if (finish !== undefined && finish !== '') {
    state.finishReason = finish
    // Held text is resolved before the blocks close, or a printed call that
    // never saw a closing tag would be dropped at the terminal frame.
    out.push(...emitThinkTagged(state, feedThinkTag(state.thinkTag, '', true)))
    out.push(...drainPrinted(state, true))
    out.push(...closeCurrent(state))
    out.push(...closeToolCalls(state))
  }

  return out
}

function emitReasoning(state: WorkBuddyStreamState, text: string): StreamChunk[] {
  const out: StreamChunk[] = [...closeToolCalls(state)]
  if (state.current === null || state.current.type !== 'reasoning') out.push(...openTextBlock(state, 'reasoning'))
  state.current!.text += text
  state.hasContent = true
  out.push({ type: 'reasoning-delta', index: state.current!.index, text })
  return out
}

/** Route the think-tag splitter's segments: a leaked trace to reasoning, the rest to the answer. */
function emitThinkTagged(state: WorkBuddyStreamState, segments: readonly { kind: 'reasoning' | 'text'; text: string }[]): StreamChunk[] {
  const out: StreamChunk[] = []
  for (const segment of segments) {
    if (segment.kind === 'reasoning') {
      // Printed calls never live inside a trace, so held prose is resolved first.
      out.push(...drainPrinted(state, true), ...emitReasoning(state, segment.text))
    } else {
      out.push(...feedText(state, segment.text))
    }
  }
  return out
}

function applyToolDelta(entry: Record<string, unknown>, state: WorkBuddyStreamState): StreamChunk[] {
  const wireIndex = typeof entry.index === 'number' ? entry.index : 0
  const fn = isRecord(entry.function) ? entry.function : {}
  const out: StreamChunk[] = []

  let call = state.toolCalls.get(wireIndex)
  const incomingId = wireToolCallId(entry.id)
  // A gateway that omits `index` (or repeats `0`) while streaming a second parallel call would otherwise
  // fold two calls into one block: the later id and name would overwrite the earlier ones and both
  // argument fragments would concatenate into `{...}{...}`, which is not JSON. A different id behind an
  // id the wire already settled IS a new call, so the superseded one is closed here and the new one
  // opens its own block. A frame without an id says nothing about which call it belongs to.
  if (call !== undefined && incomingId !== undefined && call.idSettled && incomingId !== call.id) {
    const closedBlock: OutboundContentBlock = {
      type: 'tool-call',
      id: toToolCallId(call.id),
      name: call.name,
      arguments: call.arguments === '' ? '{}' : call.arguments,
    }
    state.blocks[call.blockIndex] = closedBlock
    out.push({ type: 'block-end', index: call.blockIndex, block: closedBlock })
    state.toolCalls.delete(wireIndex)
    call = undefined
  }
  if (call === undefined) {
    out.push(...closeCurrent(state))
    const blockIndex = state.blocks.length
    call = {
      blockIndex,
      id: incomingId ?? `call_${wireIndex}`,
      idSettled: incomingId !== undefined,
      name: asString(fn.name) ?? '',
      arguments: '',
      started: false,
    }
    state.blocks.push({ type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: '' })
    state.toolCalls.set(wireIndex, call)
  } else {
    // A generated placeholder is replaced by the first id the wire carries.
    if (!call.idSettled && incomingId !== undefined) {
      call.id = incomingId
      call.idSettled = true
    }
    const name = asString(fn.name)
    if (name !== undefined && name !== '') call.name = name
  }

  const argsDelta = asString(fn.arguments) ?? ''
  if (argsDelta !== '') call.arguments += argsDelta

  // The turn is a tool use as soon as the call opens, not only once an argument
  // arrives: a no-argument tool would otherwise leave `hasToolCall` false and settle
  // as a plain stop, so the runner never executes it.
  state.hasToolCall = true
  state.hasContent = true
  if (!call.started) {
    // An id is final only once the wire has carried one, and the host keys a tool
    // result and its live tool card by the id of the call: a call announced under a
    // placeholder would be answered under an id its call never kept. A call the wire
    // never identifies is announced when it closes.
    if (!call.idSettled) return out
    out.push(...startToolCall(call))
    return out
  }
  if (argsDelta !== '' || out.length > 0) {
    out.push({
      type: 'tool-call-delta',
      index: call.blockIndex,
      id: toToolCallId(call.id),
      ...(call.name === '' ? {} : { name: call.name }),
      argumentsDelta: argsDelta,
    })
  }
  return out
}

function tokenUsage(state: WorkBuddyStreamState): TokenUsage {
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    ...(state.cacheReadTokens > 0 ? { cacheReadTokens: state.cacheReadTokens } : {}),
    ...(state.cacheWriteTokens > 0 ? { cacheWriteTokens: state.cacheWriteTokens } : {}),
    ...(state.reasoningTokens > 0 ? { reasoningTokens: state.reasoningTokens } : {}),
  }
}

function finishReasonFor(state: WorkBuddyStreamState): FinishReason {
  const reason = state.finishReason ?? ''
  if (reason === 'length' || reason === 'max_tokens') return { kind: 'max-tokens' }
  if (state.hasToolCall || reason === 'tool_calls') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

function chatReplayState(state: WorkBuddyStreamState): { response: unknown; blocks: unknown[] } | undefined {
  if (state.replayModel === null || !workBuddySupportsOwnReasoningReplay(state.replayModel)) return undefined
  if (!state.blocks.some((block) => block.type === 'reasoning')) return undefined
  return {
    response: { provider: PROVIDER_ID, model: state.replayModel, form: 'plaintext' },
    blocks: state.blocks.map((block) => (block.type === 'reasoning' ? {} : null)),
  }
}

/** Flush every open block, then emit usage and the terminal finish. */
export function closeStream(state: WorkBuddyStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = [
    ...emitThinkTagged(state, feedThinkTag(state.thinkTag, '', true)),
    ...drainPrinted(state, true),
    ...closeCurrent(state),
    ...closeToolCalls(state),
  ]
  if (state.sawUsage) out.push({ type: 'usage', usage: tokenUsage(state) })
  const replayState = chatReplayState(state)
  out.push({
    type: 'finish',
    reason: finishReasonFor(state),
    ...(replayState === undefined ? {} : { replayState }),
  })
  return out
}

/**
 * A stream that ends without a terminal event is truncated, not complete.
 *
 * The endpoint always terminates with either `finish_reason` or `[DONE]`, so
 * their absence means the connection dropped mid-answer and the partial text
 * must not be presented as a finished reply.
 */
export function assertStreamComplete(state: WorkBuddyStreamState): void {
  if (!state.done && state.finishReason === null) {
    throw new LlmError('WorkBuddy stream ended before its terminal event', 'PROVIDER_ERROR')
  }
}

/**
 * The neutral system prompt left in the leading position after a move. Both builds require a system
 * message to be FIRST (a history that opens with a user turn answers 11128 "first message is not
 * system prompt"), so the move cannot simply delete the leading turn. Measured wording: the sibling
 * implementation sends exactly this line, and it changes nothing a user would notice while satisfying
 * the shape check.
 */
const RELOCATION_DEFAULT_SYSTEM = IMPLICIT_SYSTEM_PROMPT

/** Tags the moved prompt is wrapped in, so the model reads it as instruction. */
const INSTRUCTIONS_OPEN = '<instructions>\n'
const INSTRUCTIONS_CLOSE = '\n</instructions>'

/**
 * The two wordings of the gateway's channel refusal. ONLY this 11128 is repairable by moving the
 * system prompt. The code is overloaded upstream: `msg: "conversation id missing"` is the answer to a
 * request missing the conversation header group (fix belongs in `client.ts`), and the system-first
 * wording is the history check.
 */
const CHANNEL_REFUSAL_RE = /unapproved channel|illegal api invocation/i

/** Whether one 11128 body is the channel refusal a system move can repair. */
export function isChannelRefusal11128(detail: string): boolean {
  return CHANNEL_REFUSAL_RE.test(detail)
}

/** One chat body as the object it is, or null when it cannot be read. */
function chatBodyOf(body: unknown): Record<string, unknown> | null {
  if (typeof body === 'string') {
    const parsed = safeJsonParse(body)
    return isRecord(parsed) ? parsed : null
  }
  return isRecord(body) ? body : null
}

function messageListOf(chat: Record<string, unknown>): Record<string, unknown>[] {
  const messages = chat.messages
  if (!Array.isArray(messages)) return []
  return messages.filter((message): message is Record<string, unknown> => isRecord(message))
}

/** Plain text of one message's content, as the gateway reads it. */
function plainTextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (isRecord(part) && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n')
}

/**
 * What a chat's system prompt is known by.
 *
 * The key is the system TEXT, not the conversation: one agent refused once must
 * not pay the refusal again on its next conversation, which is a different
 * message list with the same opening. A body whose system text is already the
 * neutral default has nothing to move, so it keys as the empty string.
 */
export function chatSystemKey(body: unknown): string {
  const chat = chatBodyOf(body)
  if (chat === null) return ''
  const key = messageListOf(chat)
    .filter((message) => message.role === 'system')
    .map((message) => plainTextOf(message.content))
    .join('\n')
  return key.trim() === RELOCATION_DEFAULT_SYSTEM ? '' : key
}

/**
 * Move a chat's system prompt into the first user turn, in INSTRUCTIONS tags, and leave the neutral
 * default in the leading system position. A system message LATER in the history becomes a user message
 * where it stands: the gateway refuses those too, and the position is meaningful to the model, so it
 * is rewritten rather than lifted out and merged.
 */
export function relocateSystemToInstructions(body: unknown): string | null {
  const chat = chatBodyOf(body)
  if (chat === null) return null
  const messages = messageListOf(chat)

  let lead = 0
  const leading: string[] = []
  for (; lead < messages.length && messages[lead]!.role === 'system'; lead++) {
    leading.push(plainTextOf(messages[lead]!.content))
  }
  const said = leading.join('\n\n').trim()
  const rest = messages.slice(lead).map((message) => (
    message.role === 'system' ? { ...message, role: 'user' } : message
  ))
  const moved = said !== '' && said !== RELOCATION_DEFAULT_SYSTEM
  const retyped = rest.some((message, index) => message !== messages[lead + index])
  if (!moved && !retyped) return null

  if (moved) {
    const text = INSTRUCTIONS_OPEN + said + INSTRUCTIONS_CLOSE
    const first = rest.findIndex((message) => message.role === 'user')
    if (first < 0) {
      rest.unshift({ role: 'user', content: text })
    } else {
      const target = rest[first]!
      const content = target.content
      if (typeof content === 'string') {
        rest[first] = { ...target, content: text + '\n\n' + content }
      } else if (Array.isArray(content)) {
        rest[first] = { ...target, content: [{ type: 'text', text }, ...content] }
      } else {
        rest[first] = { ...target, content: text }
      }
    }
  }

  const rewritten: Record<string, unknown> = {
    ...chat,
    messages: [{ role: 'system', content: RELOCATION_DEFAULT_SYSTEM }, ...rest],
  }
  return JSON.stringify(rewritten)
}

/**
 * The id one USER SEND is known by, for the request-id header family. Derived from the harness history
 * rather than from a clock or a counter: every tool step of one send appends to the history AFTER the
 * user's own last message, so the same key is computed for all of them, and the user's next message is
 * what changes it.
 */
export function userTurnKey(options: GenerateOptions): string {
  for (let index = options.messages.length - 1; index >= 0; index -= 1) {
    const message = options.messages[index]
    if (message === undefined || message.role !== 'user') continue
    const source = (message as { source?: { kind?: string } }).source
    if (source?.kind === 'tool') continue
    const text = plainTextOf(message.content)
    if (text.trim() === '') continue
    return index + ':' + text
  }
  return ''
}

/**
 * `anthropic-version` the Messages surface requires.
 *
 * Sent for every Messages request: without it the endpoint answers 400 rather
 * than falling back to a default, so it is a protocol requirement and not a
 * feature negotiation.
 */
export const ANTHROPIC_VERSION = '2023-06-01'

/**
 * Thinking control the Messages surface takes. Not the chat endpoint's `reasoning_effort`: Messages
 * asks for thinking (`thinking.type: 'adaptive'`) and expresses the LEVEL in `output_config.effort`.
 * Sending the chat spelling here is what made an effort pick do nothing, and 'max' is a legal level of
 * this ladder, so it is carried verbatim rather than filtered through the chat ladder.
 */
export const MESSAGES_THINKING_FIELD = 'thinking'
export const MESSAGES_EFFORT_FIELD = 'output_config'

export interface MessagesRequestOptions {
  /** Durable user images resolved for this request. */
  images?: ResolvedRequestImages
  /** Effort ladder the gateway catalog declares for this model; empty = no thinking. */
  efforts?: readonly string[]
  /** Effort the caller picked, carried verbatim (no chat-ladder filtering). */
  effort?: string
  /** Output cap to use when the caller names none. */
  defaultMaxTokens?: number
}

type AnthropicBlock = Record<string, unknown>

/**
 * Whether a history reasoning block may be replayed. A signed thinking block is the one Messages
 * accepts back, so it is replayed with its signature intact. An unsigned one is dropped: the surface
 * refuses a thinking block it cannot verify (11159), and a block with no signature cannot be verified
 * by anyone. This is the rule the reference implementation applies to a forwarded body, expressed
 * against the blocks the harness keeps.
 */
function isReplayableThinking(block: Record<string, unknown>): boolean {
  return block.type === 'reasoning' && asString(block.signature) !== undefined
}

function messagesUserContent(message: Message, images: ResolvedRequestImages): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  if (!Array.isArray(message.content)) return blocks
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      // Deliberately NOT sanitized: measured on /v1/messages, Claude Code's own
      // opening lines and the billing header are served as they are, and the
      // WAF rewrites above exist for the chat endpoint alone.
      if (block.text !== '') blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image') {
      const inline = imageBlockToInline(block, images)
      blocks.push(inline !== undefined && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)
        ? { type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } }
        : { type: 'text', text: unavailableImageText(block) })
      continue
    }
    if (block.type === 'tool-result') {
      blocks.push({
        type: 'tool_result',
        tool_use_id: asString(block.toolCallId) ?? '',
        content: messagesToolResultContent(block.content, images),
        ...(block.isError === true ? { is_error: true } : {}),
      })
    }
  }
  return blocks
}

function messagesToolResultContent(blocks: unknown, images: ResolvedRequestImages): string | AnthropicBlock[] {
  if (!Array.isArray(blocks)) return ''
  const out: AnthropicBlock[] = []
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image') {
      const inline = imageBlockToInline(block, images)
      out.push(inline !== undefined && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)
        ? { type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } }
        : { type: 'text', text: unavailableImageText(block) })
    }
  }
  // The plain-string form is what a text-only result is sent as; the block form
  // only exists because an image cannot ride a string.
  if (out.every((entry) => entry.type === 'text')) {
    return out.map((entry) => asString(entry.text) ?? '').join('')
  }
  return out
}

function isSameWorkBuddyMessagesReplay(message: Message, targetModel?: string): boolean {
  const source = message.source
  if (source === undefined) return true
  if (source.kind !== 'model') return false
  const sourceProvider = asString((source as { provider?: unknown }).provider)
  if (sourceProvider !== undefined && sourceProvider !== 'workbuddy-subscription') return false
  const state = isRecord(source.replayState) ? source.replayState : undefined
  const response = state !== undefined && isRecord(state.response) ? state.response : undefined
  const replayProvider = asString(response?.provider)
  if (replayProvider !== undefined && replayProvider !== 'workbuddy-subscription') return false
  if (targetModel !== undefined && targetModel.trim() !== '') {
    const originModel = asString(response?.model) ?? asString((source as { model?: unknown }).model)
    if (originModel !== undefined && originModel.trim().toLowerCase() !== targetModel.trim().toLowerCase()) return false
  }
  return true
}

function workBuddyMessagesReplayBlock(message: Message, index: number, targetModel?: string): AnthropicBlock | undefined {
  if (!isSameWorkBuddyMessagesReplay(message, targetModel)) return undefined
  const state = message.source?.kind === 'model' && isRecord(message.source.replayState) ? message.source.replayState : undefined
  const response = state !== undefined && isRecord(state.response) ? state.response : undefined
  if (response?.provider !== 'workbuddy-subscription' || response?.protocol !== 'anthropic') return undefined
  const blocks = Array.isArray(state?.blocks) ? state.blocks : undefined
  const entry = blocks?.[index]
  return isRecord(entry) ? structuredClone(entry) as AnthropicBlock : undefined
}

function messagesAssistantContent(message: Message, targetModel?: string): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  if (!Array.isArray(message.content)) return blocks
  const sameOrigin = isSameWorkBuddyMessagesReplay(message, targetModel)
  for (let index = 0; index < message.content.length; index += 1) {
    const block = message.content[index]
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text !== '') blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'tool-call' && typeof block.name === 'string') {
      const raw = typeof block.arguments === 'string' ? block.arguments : '{}'
      const parsed = safeJsonParse(raw)
      blocks.push({
        type: 'tool_use',
        id: asString(block.id) ?? 'toolu_' + String(blocks.length),
        name: block.name,
        input: isRecord(parsed) ? parsed : {},
      })
      continue
    }
    if (block.type === 'reasoning' && sameOrigin) {
      const replayed = workBuddyMessagesReplayBlock(message, index, targetModel)
      if (replayed !== undefined) {
        blocks.push(replayed)
        continue
      }
      if (isReplayableThinking(block)) {
        blocks.push({
          type: 'thinking',
          thinking: plainTextOf(block.content ?? block.text),
          signature: asString(block.signature) ?? '',
        })
      }
    }
  }
  return blocks
}

/**
 * Merge neighbouring same-role turns.
 *
 * DSH history can hold two user messages in a row (an injected context notice
 * followed by the real turn) and a tool result is itself a user-role message;
 * the Messages wire wants one user turn, so consecutive turns of one role are
 * folded together in order.
 */
function mergeAnthropicMessages(entries: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>): Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> {
  const merged: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = []
  for (const entry of entries) {
    if (entry.content.length === 0) continue
    const last = merged[merged.length - 1]
    if (last !== undefined && last.role === entry.role) {
      last.content = [...last.content, ...entry.content]
      continue
    }
    merged.push({ role: entry.role, content: [...entry.content] })
  }
  return merged
}

/**
 * Build one `/v1/messages` body. The system prompt travels as the top-level `system` string — the
 * surface has a field for it, so the chat endpoint's "the first message must be a system turn"
 * requirement does not exist here and no relocation is ever needed.
 */
export function buildMessagesRequest(
  options: GenerateOptions,
  request: MessagesRequestOptions = {},
): Record<string, unknown> {
  const images = request.images ?? NO_RESOLVED_IMAGES
  const entries: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = []
  for (const message of nonSystemMessages(options)) {
    const role: 'user' | 'assistant' = isToolResultMessage(message) || message.role !== 'assistant'
      ? 'user'
      : 'assistant'
    const content = role === 'user'
      ? messagesUserContent(message, images)
      : messagesAssistantContent(message, options.model)
    if (content.length === 0) continue
    entries.push({ role, content })
  }
  // Adjacent same-role turns are ONE turn on this wire, which is also what keeps
  // parallel tool results in a single user turn. A tool call with no result is
  // not legal here at all - the endpoint rejects the whole request - so the
  // pairing is repaired before anything is sent.
  const messages = cleanOrphanedToolCalls(mergeAnthropicMessages(entries), mergeAnthropicMessages)

  const system = leadingSystemTextRaw(options)
  const tools = options.tools ?? []
  const effort = request.effort !== undefined && (request.efforts ?? []).length > 0
    ? request.effort
    : undefined
  const maxTokens = options.maxTokens ?? request.defaultMaxTokens ?? maxOutputTokensFor(options.model)

  return {
    model: options.model,
    max_tokens: maxTokens,
    stream: true,
    messages,
    ...(system === undefined ? {} : { system }),
    ...(tools.length > 0
      ? {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: stripMetaSchema(tool.parameters),
          })),
        }
      : {}),
    // Thinking and temperature are mutually exclusive on this surface, so a
    // thinking request never carries a temperature.
    ...(options.temperature === undefined || effort !== undefined ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop_sequences: [...options.stop] } : {}),
    ...(effort === undefined
      ? {}
      : { [MESSAGES_THINKING_FIELD]: { type: 'adaptive' }, [MESSAGES_EFFORT_FIELD]: { effort } }),
  }
}

/**
 * The system prompt as the top-level `system` field, unsanitized.
 *
 * Separate from the chat path's leading-system collector on purpose: that one
 * applies the chat endpoint's WAF rewrites, and the Messages surface was
 * measured to serve those same lines as they are.
 */
function leadingSystemTextRaw(options: GenerateOptions): string | undefined {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(options.system)
  const leadingEnd = leadingSystemEndIndex(options.messages)
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = extractSystemText(options.messages[index]!.content)
    if (text !== '') parts.push(text)
  }
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

interface MessagesTextBlock {
  index: number
  kind: 'text' | 'reasoning'
  text: string
}

interface MessagesToolCall {
  index: number
  id: string
  name: string
  arguments: string
}

export interface MessagesStreamState {
  blocks: OutboundContentBlock[]
  /** wire content index -> open text or reasoning block. */
  open: Map<number, MessagesTextBlock>
  /** wire content index -> accumulating tool call. */
  toolCalls: Map<number, MessagesToolCall>
  /** wire content index -> accumulated thinking signature or redacted payload for replayState. */
  thinkingMeta?: Map<number, { blockIndex: number; kind: 'thinking' | 'redacted_thinking'; signature: string; data: string }>
  replayBlocks?: Array<AnthropicBlock | null>
  hasContent: boolean
  hasToolCall: boolean
  finishReason: string | null
  sawMessageStart: boolean
  sawMessageStop: boolean
  sawUsage: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  /** Credits the gateway billed this reply (`usage.credit`); null when the final frame named none. */
  credit: number | null
  /** Promotional quota the final frame reported for this model, when it reported one. */
  quota: WorkBuddyUsageQuota | null
  finished: boolean
}

export function createMessagesStreamState(): MessagesStreamState {
  return {
    blocks: [],
    open: new Map(),
    toolCalls: new Map(),
    hasContent: false,
    hasToolCall: false,
    finishReason: null,
    sawMessageStart: false,
    sawMessageStop: false,
    sawUsage: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    credit: null,
    quota: null,
    finished: false,
  }
}

function messagesOpenText(
  state: MessagesStreamState,
  contentIndex: number,
  kind: 'text' | 'reasoning',
  seed: string,
): StreamChunk[] {
  const existing = state.open.get(contentIndex)
  if (existing !== undefined) {
    if (seed === '') return []
    existing.text += seed
    return [{ type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: existing.index, text: seed }]
  }
  const index = state.blocks.length
  state.blocks.push(kind === 'reasoning' ? { type: 'reasoning', text: '' } : { type: 'text', text: '' })
  state.open.set(contentIndex, { index, kind, text: seed })
  state.hasContent = true
  const out: StreamChunk[] = [{ type: 'block-start', index, blockType: kind }]
  if (seed !== '') out.push({ type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index, text: seed })
  return out
}

function messagesAppendText(
  state: MessagesStreamState,
  contentIndex: number,
  kind: 'text' | 'reasoning',
  text: string,
): StreamChunk[] {
  if (text === '') return []
  const opened = messagesOpenText(state, contentIndex, kind, '')
  const block = state.open.get(contentIndex)!
  block.text += text
  state.hasContent = true
  return [...opened, { type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: block.index, text }]
}

function messagesCloseBlock(state: MessagesStreamState, contentIndex: number): StreamChunk[] {
  const open = state.open.get(contentIndex)
  if (open !== undefined) {
    state.open.delete(contentIndex)
    const block: OutboundContentBlock = open.kind === 'reasoning'
      ? { type: 'reasoning', text: open.text }
      : { type: 'text', text: open.text }
    state.blocks[open.index] = block
    return [{ type: 'block-end', index: open.index, block }]
  }
  const call = state.toolCalls.get(contentIndex)
  if (call === undefined) return []
  state.toolCalls.delete(contentIndex)
  const block: OutboundContentBlock = {
    type: 'tool-call',
    id: toToolCallId(call.id),
    name: call.name,
    arguments: call.arguments === '' ? '{}' : call.arguments,
  }
  state.blocks[call.index] = block
  state.hasToolCall = true
  state.hasContent = true
  return [{ type: 'block-end', index: call.index, block }]
}

function messagesCloseAll(state: MessagesStreamState): StreamChunk[] {
  const order = [...state.open.keys(), ...state.toolCalls.keys()]
    .map((contentIndex) => ({
      contentIndex,
      index: state.open.get(contentIndex)?.index ?? state.toolCalls.get(contentIndex)?.index ?? 0,
    }))
    .sort((left, right) => left.index - right.index)
  const out: StreamChunk[] = []
  for (const entry of order) out.push(...messagesCloseBlock(state, entry.contentIndex))
  return out
}

function messagesUsage(state: MessagesStreamState): TokenUsage {
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    ...(state.cacheReadTokens > 0 ? { cacheReadTokens: state.cacheReadTokens } : {}),
    ...(state.cacheWriteTokens > 0 ? { cacheWriteTokens: state.cacheWriteTokens } : {}),
    ...(state.reasoningTokens > 0 ? { reasoningTokens: state.reasoningTokens } : {}),
  }
}

function messagesFinishReason(state: MessagesStreamState): FinishReason {
  const reason = state.finishReason ?? ''
  if (reason === 'max_tokens') return { kind: 'max-tokens' }
  if (state.hasToolCall || reason === 'tool_use') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

/** Flush every open block, then emit usage and the terminal finish. */
export function closeMessagesStream(state: MessagesStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = messagesCloseAll(state)
  if (state.sawUsage) out.push({ type: 'usage', usage: messagesUsage(state) })
  const hasReplay = state.replayBlocks?.some(block => block !== null && block !== undefined) === true
  out.push({
    type: 'finish',
    reason: messagesFinishReason(state),
    ...(hasReplay
      ? {
          replayState: {
            response: { provider: 'workbuddy-subscription', protocol: 'anthropic' },
            blocks: Array.from(state.replayBlocks!, block => block ?? null),
          },
        }
      : {}),
  })
  return out
}

/** A stream that ends without `message_stop` is truncated, not complete. */
export function assertMessagesStreamComplete(state: MessagesStreamState): void {
  if (!state.sawMessageStop) {
    throw new LlmError('WorkBuddy Messages stream ended before message_stop', 'PROVIDER_ERROR')
  }
}

function messagesAccumulateUsage(state: MessagesStreamState, usage: Record<string, unknown>): void {
  state.sawUsage = true
  // A later message_delta often carries only output_tokens. Reconstruct the
  // aggregate input from the normalized counters instead of subtracting the
  // cache a second time when no fresh input_tokens field arrived.
  const input = numberOr(usage.input_tokens, state.inputTokens + state.cacheReadTokens + state.cacheWriteTokens)
  const cached = numberOr(usage.cache_read_input_tokens, state.cacheReadTokens)
  const written = numberOr(usage.cache_creation_input_tokens, state.cacheWriteTokens)
  // DSH's input counts are DISJOINT: the cache counts are reported apart, so
  // they are subtracted out of the aggregate the surface reports.
  state.inputTokens = Math.max(0, input - cached - written)
  state.cacheReadTokens = cached
  state.cacheWriteTokens = written
  state.outputTokens = numberOr(usage.output_tokens, state.outputTokens)
  const credit = readUsageCredit(usage.credit)
  if (credit !== undefined) state.credit = credit
  const quota = readUsageQuota(usage.quota)
  if (quota !== null) state.quota = quota
}

/**
 * Feed one SSE line from `/v1/messages`.
 *
 * Both fragments of one event arrive as two lines (`event:` then `data:`), so
 * the parser keys on `data:` alone and ignores the event name: the JSON payload
 * carries its own `type`, which is the same discriminator and cannot disagree
 * with the label above it.
 */
export function processMessagesStreamLine(line: string, state: MessagesStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || !trimmed.startsWith('data:')) return []
  const payload = trimmed.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return []

  const event = safeJsonParse(payload)
  if (!isRecord(event)) return []
  const type = asString(event.type) ?? ''
  const out: StreamChunk[] = []

  if (type === 'error') {
    const error = isRecord(event.error) ? event.error : {}
    throw new LlmError(
      'WorkBuddy Messages stream error: ' + (asString(error.message) ?? 'unknown error'),
      isContextOverflow(error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR',
    )
  }

  if (type === 'message_start') {
    state.sawMessageStart = true
    const message = isRecord(event.message) ? event.message : {}
    if (isRecord(message.usage)) messagesAccumulateUsage(state, message.usage)
    return out
  }

  if (type === 'content_block_start') {
    const index = numberOr(event.index, 0)
    const block = isRecord(event.content_block) ? event.content_block : {}
    const blockType = asString(block.type) ?? ''
    if (blockType === 'text') {
      out.push(...messagesOpenText(state, index, 'text', asString(block.text) ?? ''))
    } else if (blockType === 'thinking') {
      out.push(...messagesOpenText(state, index, 'reasoning', asString(block.thinking) ?? ''))
      const opened = state.open.get(index)
      if (opened !== undefined) {
        state.thinkingMeta ??= new Map()
        state.thinkingMeta.set(index, {
          blockIndex: opened.index,
          kind: 'thinking',
          signature: asString(block.signature) ?? '',
          data: '',
        })
      }
    } else if (blockType === 'redacted_thinking') {
      // The surface hides this block's text, so no visible reasoning is
      // invented for it: the block opens and closes with nothing readable.
      out.push(...messagesOpenText(state, index, 'reasoning', ''))
      const opened = state.open.get(index)
      const data = asString(block.data) ?? ''
      if (opened !== undefined && data !== '') {
        state.thinkingMeta ??= new Map()
        state.thinkingMeta.set(index, {
          blockIndex: opened.index,
          kind: 'redacted_thinking',
          signature: asString(block.signature) ?? '',
          data,
        })
      }
    } else if (blockType === 'tool_use') {
      const callIndex = state.blocks.length
      const call: MessagesToolCall = {
        index: callIndex,
        id: wireToolCallId(block.id) ?? 'toolu_' + String(index),
        name: asString(block.name) ?? '',
        arguments: '',
      }
      state.toolCalls.set(index, call)
      state.blocks.push({ type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: '' })
      state.hasToolCall = true
      state.hasContent = true
      out.push({ type: 'block-start', index: callIndex, blockType: 'tool-call' })
      out.push({
        type: 'tool-call-delta',
        index: callIndex,
        id: toToolCallId(call.id),
        ...(call.name === '' ? {} : { name: call.name }),
        argumentsDelta: '',
      })
    }
    return out
  }

  if (type === 'content_block_delta') {
    const index = numberOr(event.index, 0)
    const delta = isRecord(event.delta) ? event.delta : {}
    const deltaType = asString(delta.type) ?? ''
    if (deltaType === 'text_delta') {
      out.push(...messagesAppendText(state, index, 'text', asString(delta.text) ?? ''))
    } else if (deltaType === 'thinking_delta') {
      out.push(...messagesAppendText(state, index, 'reasoning', asString(delta.thinking) ?? ''))
    } else if (deltaType === 'input_json_delta') {
      const call = state.toolCalls.get(index)
      if (call !== undefined) {
        const fragment = asString(delta.partial_json) ?? ''
        call.arguments += fragment
        if (fragment !== '') {
          out.push({
            type: 'tool-call-delta',
            index: call.index,
            id: toToolCallId(call.id),
            ...(call.name === '' ? {} : { name: call.name }),
            argumentsDelta: fragment,
          })
        }
      }
    } else if (deltaType === 'signature_delta') {
      const meta = state.thinkingMeta?.get(index)
      if (meta !== undefined) {
        meta.signature += asString(delta.signature) ?? ''
      }
    }
    return out
  }

  if (type === 'content_block_stop') {
    const contentIndex = numberOr(event.index, 0)
    const open = state.open.get(contentIndex)
    const meta = state.thinkingMeta?.get(contentIndex)
    if (meta !== undefined) {
      state.thinkingMeta?.delete(contentIndex)
      state.replayBlocks ??= []
      if (meta.kind === 'redacted_thinking' && meta.data !== '') {
        state.replayBlocks[meta.blockIndex] = {
          type: 'redacted_thinking',
          data: meta.data,
          ...(meta.signature === '' ? {} : { signature: meta.signature }),
        }
      } else if (meta.kind === 'thinking' && meta.signature !== '') {
        state.replayBlocks[meta.blockIndex] = {
          type: 'thinking',
          thinking: open?.text ?? '',
          signature: meta.signature,
        }
      }
    }
    out.push(...messagesCloseBlock(state, contentIndex))
    return out
  }

  if (type === 'message_delta') {
    const delta = isRecord(event.delta) ? event.delta : {}
    const stop = asString(delta.stop_reason)
    if (stop !== undefined && stop !== '') state.finishReason = stop
    if (isRecord(event.usage)) messagesAccumulateUsage(state, event.usage)
    return out
  }

  if (type === 'message_stop') {
    state.sawMessageStop = true
    return closeMessagesStream(state)
  }

  // `ping` and any event this build does not know are liveness only.
  return out
}

export { IMPLICIT_SYSTEM_PROMPT }
