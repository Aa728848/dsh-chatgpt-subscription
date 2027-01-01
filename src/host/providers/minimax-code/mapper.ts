
import { asString, isRecord, safeJsonParse } from '../../common/json-utils.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import {
  LlmError,
  extractSystemText,
  leadingSystemEndIndex,
  midConversationUpdateToUserMessage,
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
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { repairMinimaxToolArguments } from './runtime-enhancements.ts'
import { REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'
import { MINIMAX_CODE_REASONING_SEED_TARGET } from '../../../shared/reasoning-seed-models.ts'
import { estimatedInputTokens } from '../../common/prompt-estimate.ts'
import {
  offloadOldestRequestImages,
  resolveRequestImages,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import {
  effortForModel,
  isThinkingDisabledEffort,
  minimaxCodeModelDef,
  type MinimaxCodeCatalogModel,
} from './model-catalog.ts'
import { createHash } from 'node:crypto'
import { videoOmissionText } from './modalities.ts'
// Traversal, byte budgeting and base64 encoding are shared with the Kimi Code
// line; only the wire shape and the wording below are this line's.
import {
  offloadOldestRequestVideos,
  requestHasVideo,
  resolveRequestVideos,
  videoBlockToInline,
  type AttachmentVideoReader,
  type ResolvedRequestVideos,
} from '../../common/video-request.ts'

export {
  offloadOldestRequestVideos,
  requestHasVideo,
  resolveRequestVideos,
  type AttachmentVideoReader,
  type ResolvedRequestVideos,
}
import {
  ANTHROPIC_VERSION,
  CONTEXT_HEADROOM_TOKENS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_MESSAGE_BODY_BYTES,
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  DEFAULT_MAX_TOKENS,
  MAX_REQUEST_VIDEO_BYTES,
  PROVIDER_ID,
  PROVIDER_NAME,
  maxMessageBodyBytes,
  maxRequestImageBytes,
} from './types.ts'

export {
  DEFAULT_MAX_MESSAGE_BODY_BYTES,
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  MAX_REQUEST_VIDEO_BYTES,
  estimatedInputTokens,
  maxMessageBodyBytes,
  maxRequestImageBytes,
  offloadOldestRequestImages,
  resolveRequestImages,
}
export type { AttachmentImageReader, ResolvedRequestImages }

/** Anthropic content blocks are plain JSON objects on the wire. */
type AnthropicBlock = Record<string, unknown>

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function sanitizeText(text: string): string {
  return text.replace(/\0/g, '')
}

/** Provenance scope for safe thinking replay. */
export interface MinimaxReplayScope {
  route: string
  model: string
  authOwner: string
  provider?: string
}

function jsonSafeValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      if (!Number.isFinite(value)) return undefined
      return Object.is(value, -0) ? 0 : value
    case 'object':
      break
    default:
      return undefined
  }
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return Array.from(value, (item) => jsonSafeValue(item, seen) ?? null)
    }
    const record: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      const child = jsonSafeValue((value as Record<string, unknown>)[key], seen)
      if (child !== undefined) record[key] = child
    }
    return record
  } finally {
    seen.delete(value)
  }
}

/** Media types the wire accepts as inline base64. */
const SUPPORTED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function attachmentOf(block: Record<string, unknown>): Record<string, unknown> | undefined {
  const attachment = block.attachment
  return isRecord(attachment) ? attachment : undefined
}

function attachmentLabel(block: Record<string, unknown>): string | undefined {
  const attachment = attachmentOf(block)
  return asString(attachment?.name) || asString(attachment?.attachmentId)
}

const NO_RESOLVED_IMAGES: ResolvedRequestImages = new Map()

/** Text that stands in for an attachment whose bytes could not be read. */
function unavailableImageText(block: Record<string, unknown>): string {
  const label = attachmentLabel(block)
  return '[image unavailable: ' + (label === undefined ? 'the attachment could not be read' : label)
    + ' could not be read from local storage. Ask the user to attach it again.]'
}

/**
 * Inline base64 image block for one DSH image block, or undefined when the bytes
 * are missing or in a media type the wire does not accept.
 */
function imageBlockToAnthropic(
  block: Record<string, unknown>,
  images: ResolvedRequestImages,
): AnthropicBlock | undefined {
  const attachment = attachmentOf(block)
  const attachmentId = asString(attachment?.attachmentId)
  if (attachmentId === undefined) return undefined
  const resolved = images.get(attachmentId)
  if (resolved === undefined || resolved.kind !== 'inline') return undefined
  if (!SUPPORTED_IMAGE_MEDIA_TYPES.has(resolved.mediaType)) return undefined
  return { type: 'image', source: { type: 'base64', media_type: resolved.mediaType, data: resolved.data } }
}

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
  return blocks.map((block) => {
    if (!isRecord(block)) return ''
    if (block.type === 'text' && typeof block.text === 'string') return sanitizeText(block.text)
    if (block.type === 'tool-result') return toolResultText(block.content)
    // A result image is named, not inlined: the request body has a ceiling and
    // inlining every result image would break the request rather than enrich it.
    if (block.type === 'image') return '[image: ' + (attachmentLabel(block) ?? 'attached image') + ']'
    return ''
  }).join('')
}

/**
 * Anthropic tool_result blocks, or undefined when the result contains no image;
 * undefined keeps a plain result a byte-identical string on the wire.
 */
function toolResultBlocks(blocks: unknown, images: ResolvedRequestImages): AnthropicBlock[] | undefined {
  if (!Array.isArray(blocks)) return undefined
  const out: AnthropicBlock[] = []
  let hasImage = false
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: sanitizeText(block.text) })
      continue
    }
    if (block.type === 'image') {
      hasImage = true
      const inline = imageBlockToAnthropic(block, images)
      out.push(inline ?? { type: 'text', text: unavailableImageText(block) })
      continue
    }
    if (block.type === 'tool-result') {
      const nested = toolResultBlocks(block.content, images)
      if (nested !== undefined) {
        hasImage = true
        out.push(...nested)
      }
    }
  }
  if (!hasImage) return undefined
  // The Messages wire requires at least one block, so the conservative shape wins.
  if (out[0]?.type !== 'text') out.unshift({ type: 'text', text: '' })
  return out
}

function toolCallArguments(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw === undefined || raw === null) return '{}'
  try {
    return JSON.stringify(raw)
  } catch {
    return '{}'
  }
}

/**
 * Whether one message is a tool result; only a real tool-result message carries its provenance tag.
 */
function isToolResultMessage(message: Message): boolean {
  return message.source?.kind === 'tool'
}

/**
 * Tool-enabled sessions must begin a non-trivial tool step with visible assistant text;
 * thinking does not count. Appended after the caller system text to preserve the cached prefix.
 */
export const TOOL_CALL_PREAMBLE_REMINDER =
  'For any non-trivial tool-call step, you MUST first send a non-empty, user-visible assistant text block. Thinking or reasoning content does not count as the preamble.'

/**
 * Order-stable system prompt fold: caller system text first, message text in history order.
 * Only TOOL_CALL_PREAMBLE_REMINDER is appended, and only when tools and a system prompt both exist.
 */
function leadingSystemText(options: GenerateOptions): string | undefined {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(options.system)
  const leadingEnd = leadingSystemEndIndex(options.messages)
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = extractSystemText(options.messages[index]!.content, sanitizeText)
    if (text !== '') parts.push(text)
  }
  if (parts.length === 0) return undefined
  if (options.tools && options.tools.length > 0) {
    if (!parts.join('\n\n').includes(TOOL_CALL_PREAMBLE_REMINDER)) {
      parts.push(TOOL_CALL_PREAMBLE_REMINDER)
    }
  }
  return parts.join('\n\n')
}

function nonSystemMessages(options: GenerateOptions): Message[] {
  const leadingEnd = leadingSystemEndIndex(options.messages)
  const out: Message[] = []
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (message.role !== 'system' && message.role !== 'developer') {
      out.push(message)
      continue
    }
    const reminder = midConversationUpdateToUserMessage(message, sanitizeText)
    if (reminder !== undefined) out.push(reminder)
  }
  return out
}

/**
 * The `mm_file://` reference recorded on a block by an upload; absent means the media stays inline.
 */
function uploadedRefOf(block: Record<string, unknown>): string | undefined {
  return asString(block['uploadedRef'])
}

function anthropicUserContent(
  message: Message,
  images: ResolvedRequestImages,
  videos: ResolvedRequestVideos | undefined,
  videoAccepted: boolean,
): AnthropicBlock[] {
  if (!Array.isArray(message.content)) return []
  const blocks: AnthropicBlock[] = []
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') blocks.push({ type: 'text', text })
      continue
    }
    // An uploaded reference is the finished media form, so check it before re-encoding.
    // Measured shape: `{ type, source: { type: "url", url: "mm_file://<id>" } }`; a bare id is rejected.
    const uploadedRef = uploadedRefOf(block)
    if (uploadedRef !== undefined && (block.type === 'image' || block.type === 'video')) {
      blocks.push({ type: block.type, source: { type: 'url', url: uploadedRef } })
      continue
    }
    if (block.type === 'image') {
      const inline = imageBlockToAnthropic(block, images)
      blocks.push(inline ?? { type: 'text', text: unavailableImageText(block) })
      continue
    }
    if (block.type === 'tool-result') {
      const callId = asString(block.toolCallId) ?? ''
      const resultBlocks = toolResultBlocks(block.content, images)
      blocks.push({
        type: 'tool_result',
        tool_use_id: callId,
        content: resultBlocks ?? toolResultText(block.content),
        ...(block.isError === true ? { is_error: true } : {}),
      })
      continue
    }
    if (block.type === 'video') {
      // Measured: `{ type: "video", source: { type: "base64" } }` is accepted and decoded;
      // a data URL fails at the colon, unlike the Kimi video_url framing.
      const outcome = videoBlockToInline(block, videos ?? new Map(), videoAccepted, videoOmissionText)
      if ('inline' in outcome) {
        blocks.push({
          type: 'video',
          source: {
            type: 'base64',
            media_type: outcome.inline.mediaType,
            data: outcome.inline.data,
          },
        })
      } else {
        // A clip this request cannot carry degrades to ordinary text, so the turn
        // still runs and the model learns why the video is absent.
        blocks.push({ type: 'text', text: outcome.omission })
      }
    }
  }
  return blocks
}

/**
 * Replay the assistant turn native blocks exactly as issued; a rebuilt block loses the signature.
 * No stored state means nothing to replay.
 */
/** Fingerprint the entire array of emitted visible blocks in an assistant message. */
function computeVisibleContentHash(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const canonical = blocks.map((b) => {
    if (!isRecord(b)) return null
    const type = asString(b.type) ?? ''
    if (type === 'text' || type === 'reasoning') return [type, sanitizeText(asString(b.text) ?? '')]
    if (type === 'tool-call') return [type, asString(b.id) ?? '', asString(b.name) ?? '', toolCallArguments(b.arguments)]
    return [type, jsonSafeValue(b)]
  })
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 32)
}

/**
 * Return the verbatim signed thinking block only when route, model and auth-owner provenance match.
 * Legacy unscoped or mismatched state is dropped.
 */
function replayedThinkingBlock(
  message: Message,
  index: number,
  expectedScope?: MinimaxReplayScope,
  block?: Record<string, unknown>,
): AnthropicBlock | undefined {
  const source = message.source
  if (source === undefined || source === null || !isRecord(source)) return undefined
  // Check source provider and model when declared
  if (source.provider && source.provider !== PROVIDER_ID && source.provider !== 'dsh-chatgpt-subscription') {
    return undefined
  }
  if (source.model && expectedScope && source.model !== expectedScope.model) {
    return undefined
  }
  const state = source.replayState
  if (!isRecord(state)) return undefined

  // Inspect provenance envelope (handles both state.response and flattened state)
  const resp = isRecord(state.response) ? state.response : state
  const stateRoute = asString(resp.route) ?? asString(resp.provider)
  const stateModel = asString(resp.model)
  const stateAuthOwner = asString(resp.authOwner)

  // Fail safely on legacy unscoped state: all three scope fields MUST be non-empty strings
  if (!stateRoute || !stateModel || !stateAuthOwner || stateAuthOwner.trim() === '') {
    return undefined
  }

  // Provenance verification against expectedScope: an absent scope never creates
  // an accepted scope, and the ROUTE and the MODEL must still be the ones the
  // block was signed under.
  if (expectedScope === undefined) return undefined
  if (expectedScope.route && stateRoute !== expectedScope.route) return undefined
  if (expectedScope.model && stateModel !== expectedScope.model) return undefined
  // The token itself may rotate without changing what the model signed; auth-owner mismatch alone is not rejected.
  // An empty owner still marks legacy unscoped state and does not replay.
  if (!expectedScope.authOwner || expectedScope.authOwner.trim() === '') return undefined

  // Retrieve native block by block-index mapping, response.blocks, or response.nativeBlocks
  let candidate: AnthropicBlock | undefined
  if (Array.isArray(state.blocks)) {
    const entry = state.blocks[index]
    if (isRecord(entry)) candidate = entry as AnthropicBlock
  }
  if (candidate === undefined && Array.isArray(resp.blocks)) {
    const entry = resp.blocks[index]
    if (isRecord(entry)) candidate = entry as AnthropicBlock
  }
  if (candidate === undefined && Array.isArray(resp.nativeBlocks)) {
    const entry = resp.nativeBlocks[index]
    if (isRecord(entry)) candidate = entry as AnthropicBlock
  }

  if (candidate === undefined) return undefined

  // Envelope binding: reject if turn blocks were compacted, reordered, or truncated
  if (Array.isArray(state.blocks) && state.blocks.length !== message.content.length) return undefined
  if (Array.isArray(resp.blocks) && resp.blocks.length !== message.content.length) return undefined

  // Full content hash binding: require nonempty visibleContentHash and exact match
  const stateVisibleHash = asString(resp.visibleContentHash)
  if (!stateVisibleHash || stateVisibleHash.trim() === '') return undefined
  if (computeVisibleContentHash(message.content) !== stateVisibleHash) return undefined

  // Authoritative raw signed block: require candidate.type exactly 'thinking' or 'redacted_thinking'
  if (candidate.type !== 'thinking' && candidate.type !== 'redacted_thinking') {
    return undefined
  }

  const visibleText = asString(block?.text) ?? ''

  if (candidate.type === 'redacted_thinking') {
    // Redacted thinking carries no visible text
    if (visibleText !== '') return undefined
    const data = asString(candidate.data)
    if (!data || data.trim() === '') return undefined
    return structuredClone(candidate)
  }

  // Candidate is 'thinking': strictly bind candidate native text to visible reasoning text
  const nativeThinking = asString(candidate.thinking) ?? ''
  if (sanitizeText(nativeThinking) !== sanitizeText(visibleText)) {
    return undefined
  }
  const signature = asString(candidate.signature)
  if (!signature || signature.trim() === '') return undefined

  return structuredClone(candidate)
}

/**
 * Replay only the fixed DeepSeek seed accepted by MiniMax upstream. Ordinary history still needs
 * its signed native block; a missing or mismatched seed envelope falls back to visible text.
 */
function seedThinkingBlock(
  message: Message,
  index: number,
  expectedScope: MinimaxReplayScope | undefined,
  block: Record<string, unknown>,
): AnthropicBlock | undefined {
  if (expectedScope?.route !== PROVIDER_ID || expectedScope.provider !== PROVIDER_ID
    || expectedScope.model !== MINIMAX_CODE_REASONING_SEED_TARGET.model || expectedScope.authOwner.trim() === '') return undefined
  const source = message.source
  if (!isRecord(source) || source.kind !== 'model' || source.provider !== PROVIDER_ID || source.model !== expectedScope.model) {
    return undefined
  }
  const state = source.replayState
  if (!isRecord(state)) return undefined
  const response = state.response
  if (!isRecord(response) || response.kind !== REASONING_SEED_SOURCE_KIND || response.form !== 'full'
    || response.provider !== PROVIDER_ID || response.model !== expectedScope.model) return undefined
  if (!Array.isArray(state.blocks) || state.blocks.length !== message.content.length) return undefined
  const marker = state.blocks[index]
  if (!isRecord(marker) || marker.type !== 'reasoning') return undefined
  const text = sanitizeText(typeof block.text === 'string' ? block.text : '')
  if (text.trim() === '') return undefined
  return { type: 'thinking', thinking: text }
}

function anthropicAssistantContent(
  message: Message,
  expectedScope?: MinimaxReplayScope,
): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  if (!Array.isArray(message.content)) return blocks

  for (let index = 0; index < message.content.length; index++) {
    const block = message.content[index]
    if (!isRecord(block)) continue

    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') blocks.push({ type: 'text', text })
      continue
    }

    if (block.type === 'tool-call' && typeof block.name === 'string') {
      const parsed = safeJsonParse(toolCallArguments(block.arguments))
      blocks.push({
        type: 'tool_use',
        id: asString(block.id) ?? 'toolu_' + blocks.length,
        name: block.name,
        input: isRecord(parsed) ? parsed : {},
      })
      continue
    }

    if (block.type === 'reasoning') {
      const replay = replayedThinkingBlock(message, index, expectedScope, block)
        ?? seedThinkingBlock(message, index, expectedScope, block)
      if (replay !== undefined) {
        blocks.push(replay)
        continue
      }
      // Ordinary history that cannot replay keeps its visible text instead of silently disappearing.
      // Redacted blocks have no text and are still dropped.
      const fallbackText = sanitizeText(typeof block.text === 'string' ? block.text : '')
      const trimmed = fallbackText.trim()
      if (trimmed !== '' && trimmed !== '[Reasoning redacted]') {
        blocks.push({ type: 'text', text: fallbackText })
      }
      continue
    }
  }

  return blocks
}

/**
 * Fold consecutive same-role turns because the Messages wire expects alternating user and assistant turns.
 */
function mergeAnthropicMessages(
  entries: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>,
): Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> {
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

/** The catalog entry for one request's model, or undefined when it is unknown. */
function catalogEntry(modelId: string): MinimaxCodeCatalogModel | undefined {
  return minimaxCodeModelDef(modelId)
}

/**
 * The `thinking` object one request carries, and the only thing that decides
 * WHICH CHANNEL the reasoning comes back in.
 * @returns the value for `thinking`, or undefined when the request should
 */
export function thinkingFieldFor(
  modelId: string,
  requestedEffort: string | undefined | null,
): { type: 'adaptive' | 'disabled' } | undefined {
  const model = catalogEntry(modelId)
  if (model === undefined) return undefined
  // Only a switchable model has a switch to state. An always-on model is on
  // whatever the request says, and a forced-on model cannot be turned off, so
  // for both the object is not a field the service needs.
  if (model.thinking !== 'toggle') return undefined
  return { type: isThinkingDisabledEffort(requestedEffort) ? 'disabled' : 'adaptive' }
}

/**
 * Build `output_config` from the effort level; null or unknown means no thinking control at all.
 * Level is depth, not channel, and composes with the thinking switch.
 */
export function outputConfigFor(
  modelId: string,
  requestedEffort: string | undefined | null,
): Record<string, unknown> | undefined {
  const model = catalogEntry(modelId)
  if (model === undefined) return undefined
  // always-on: nothing selectable, nothing to disable, and the model thinks by
  // default, so the honest request is the one that says nothing.
  if (model.thinking === 'always-on') return undefined
  // Thinking off carries no effort level, which would contradict the thinking object.
  if (isThinkingDisabledEffort(requestedEffort)) return undefined
  const effort = effortForModel(modelId, requestedEffort)
  return effort === null ? undefined : { effort }
}

/**
 * Forced-thinking models need at least 512 output tokens or a short request returns empty text.
 * The floor only raises smaller caller caps and never exceeds the model ceiling.
 */
export const MINIMAX_FORCED_THINKING_FLOOR_TOKENS = 512

/**
 * Raise a forced-thinking cap to the usable floor; leave toggleable models and absent caps alone.
 */
export function floorForcedThinkingTokens(modelId: string, requested: number | undefined): number | undefined {
  if (requested === undefined) return undefined
  const model = catalogEntry(modelId)
  const thinking = model?.thinking
  if (thinking !== 'always-on' && thinking !== 'forced-effort') return requested
  const raised = Math.max(requested, MINIMAX_FORCED_THINKING_FLOOR_TOKENS)
  // Never raise past the model declared output ceiling.
  return Math.min(raised, Math.max(requested, model?.maxTokens ?? requested))
}

/** Output cap one request asks for, tracked against the model's declared ceiling. */
export function maxOutputTokensFor(modelId: string, contextWindow?: number): number {
  const model = catalogEntry(modelId)
  const declared = model?.maxTokens ?? DEFAULT_MAX_TOKENS
  const preferred = Math.min(model?.defaultMaxTokens ?? declared, declared)
  const window = contextWindow ?? model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  return Math.max(1, Math.min(preferred, window - CONTEXT_HEADROOM_TOKENS))
}

/** Reduce a requested cap so prompt plus output still fit the window. */
export function clampOutputToContext(
  requested: number,
  contextWindow: number,
  estimatedInputTokens?: number,
): number {
  if (estimatedInputTokens === undefined || !Number.isFinite(estimatedInputTokens)) return requested
  const available = contextWindow - Math.max(0, estimatedInputTokens) - CONTEXT_HEADROOM_TOKENS
  if (available <= 0) return Math.min(requested, CONTEXT_HEADROOM_TOKENS)
  return Math.min(requested, available)
}

/**
 * Wire cache-marker budget; this module marks at most three, so four is a test-visible real limit.
 */
export const MAX_CACHE_BREAKPOINTS = 4

/**
 * Block types that legally accept a cache_control marker.
 */
const CACHE_MARKABLE_BLOCK_TYPES: ReadonlySet<string> = new Set(['text', 'image', 'tool_result'])

/**
 * Mark the last markable block of the last user message only. An assistant-final or unmarkable block
 * gets no marker: an uncached turn is better than a rejected one.
 */
function lastCacheableUserBlock(messages: ReadonlyArray<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>): AnthropicBlock | undefined {
  const lastMessage = messages[messages.length - 1]
  if (lastMessage === undefined || lastMessage.role !== 'user') return undefined
  const block = lastMessage.content[lastMessage.content.length - 1]
  if (block === undefined) return undefined
  return CACHE_MARKABLE_BLOCK_TYPES.has(String(block.type)) ? block : undefined
}

/**
 * Apply cache breakpoints to the final body and return how many were written.
 */
function markMinimaxCacheBreakpoints(body: Record<string, unknown>): number {
  let marked = 0

  const system = body.system
  if (Array.isArray(system)) {
    const last = system[system.length - 1] as AnthropicBlock | undefined
    if (last !== undefined) {
      last.cache_control = { type: 'ephemeral' }
      marked += 1
    }
  }

  const messages = body.messages as Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> | undefined
  if (Array.isArray(messages)) {
    const target = lastCacheableUserBlock(messages)
    if (target !== undefined) {
      target.cache_control = { type: 'ephemeral' }
      marked += 1
    }
  }

  const tools = body.tools
  if (Array.isArray(tools) && tools.length > 0) {
    const last = tools[tools.length - 1] as AnthropicBlock | undefined
    if (last !== undefined) {
      last.cache_control = { type: 'ephemeral' }
      marked += 1
    }
  }

  return marked
}

/**
 * Count markers in the finished body; tests use this rather than counting marker calls.
 */
export function countMinimaxCacheBreakpoints(body: unknown): number {
  let count = 0
  // A marker's own value is { type: 'ephemeral' } and holds no nested markers,
  // so a plain walk cannot double-count one.
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry)
      return
    }
    if (!isRecord(value)) return
    if (value.cache_control !== undefined) count += 1
    for (const entry of Object.values(value)) visit(entry)
  }
  visit(body)
  return count
}

/** Options for one built request that are not part of the conversation itself. */
export interface MinimaxRequestOptions {
  /**
   * Prompt-cache breakpoints default on; at most three mark the system, last user block and last tool.
   */
  cacheControl?: boolean
  /** Videos read for this request; absent means none were resolved. */
  videos?: ResolvedRequestVideos
  /**
   * Whether the selected model declares video input; otherwise a clip degrades to a text placeholder.
   */
  videoAccepted?: boolean
  /** Nonsecret hash of the adapter-selected auth owner, required to scope replay. */
  authOwner?: string
  /** Route identity for replay scoping; defaults to PROVIDER_ID. */
  route?: string
}

/** Build one Anthropic Messages body for this subscription. */
export function buildMinimaxRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  request: MinimaxRequestOptions = {},
): Record<string, unknown> {
  const expectedScope: MinimaxReplayScope | undefined = request.authOwner !== undefined
    ? {
        route: request.route ?? PROVIDER_ID,
        model: options.model,
        authOwner: request.authOwner,
        provider: PROVIDER_ID,
      }
    : undefined

  const videoAccepted = request.videoAccepted === true
  const entries: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = []
  for (const message of nonSystemMessages(options)) {
    if (isToolResultMessage(message)) {
      entries.push({ role: 'user', content: anthropicUserContent(message, images, request.videos, videoAccepted) })
      continue
    }
    entries.push({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.role === 'assistant'
        ? anthropicAssistantContent(message, expectedScope)
        : anthropicUserContent(message, images, request.videos, videoAccepted),
    })
  }

  const system = leadingSystemText(options)
  const maxTokens = options.maxTokens ?? maxOutputTokensFor(options.model)
  const requestedEffort = options.reasoningEffort === undefined ? null : String(options.reasoningEffort)
  const outputConfig = outputConfigFor(options.model, requestedEffort)
  const thinking = thinkingFieldFor(options.model, requestedEffort)
  const modelDef = catalogEntry(options.model)
  // Thinking and temperature are mutually exclusive; always-on and forced models count as thinking even with no level.
  const thinkingEngaged = outputConfig !== undefined
    || thinking?.type === 'adaptive'
    || modelDef?.thinking === 'always-on'
    || modelDef?.thinking === 'forced-effort'
  const caching = request.cacheControl !== false && modelDef?.supportsExplicitCache !== false

  const body: Record<string, unknown> = {
    model: options.model,
    max_tokens: maxTokens,
    // Required: the adapter reads SSE, and without this the endpoint returns one JSON message that looks truncated.
    stream: true,
    messages: cleanOrphanedToolCalls(mergeAnthropicMessages(entries), mergeAnthropicMessages),
    // A cache breakpoint cannot sit on a plain string, so the system prompt
    // takes the block-array form while caching is on - the shape MiniMax's
    // explicit-caching page marks - and stays the measured string when it is
    // off.
    ...(system === undefined ? {} : { system: caching ? [{ type: 'text', text: system }] : system }),
    ...(options.temperature === undefined || thinkingEngaged ? {} : { temperature: options.temperature }),
    ...(options.stop && options.stop.length > 0 ? { stop_sequences: options.stop } : {}),
    ...(options.tools && options.tools.length > 0
      ? {
          tools: options.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            // Eager input streaming: the tool's parameters may start arriving
            // before the model finished describing the call. The official agent
            // asks for it on every tool, and a tool whose arguments stream in
            // late is a tool the model waits on.
            eager_input_streaming: true,
            input_schema: stripMetaSchema(tool.parameters),
          })),
        }
      : {}),
    // The `thinking` object picks the channel the reasoning comes back in
    // (see thinkingFieldFor); the `output_config` carries the depth.
    ...(thinking === undefined ? {} : { thinking }),
    ...(outputConfig === undefined ? {} : { output_config: outputConfig }),
  }

  if (caching) markMinimaxCacheBreakpoints(body)
  return body
}

/**
 * Enforce this route own body ceiling, not Kimi 2 MB. It must only catch runaway conversations.
 * Returns the serialized body so the caller does not stringify it twice.
 */
export function assertRequestBodyFits(
  body: Record<string, unknown>,
  limit: number = maxMessageBodyBytes(),
): string {
  const serialized = JSON.stringify(body)
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes <= limit) return serialized
  throw new LlmError(
    PROVIDER_NAME + ' request was not sent: the serialized body is ' + bytes + ' bytes, above the '
    + limit + '-byte ceiling this route enforces. Compact the conversation or start a new '
    + 'session, and check for large tool results or attached media.',
    'PROVIDER_ERROR',
  )
}

/** One tool call accumulating across content-block deltas. */
interface PendingToolCall {
  blockIndex: number
  id: string
  name: string
  arguments: string
}

/** Stream accumulator for one Messages response. */
/** Native blocks the service issued for this turn, kept for exact replay. */
export interface MinimaxStreamState {
  provenance?: MinimaxReplayScope
  /** Native blocks by DSH block index (null if text/tool-call that has no native thinking). */
  replayBlocks: (AnthropicBlock | null)[]
  /** Wire content index -> pending thinking block info. */
  pendingThinking: Map<number, {
    dshIndex: number
    kind: 'thinking' | 'redacted_thinking'
    text: string
    signature: string
    data?: string
  }>
  blocks: OutboundContentBlock[]
  current: { index: number; type: 'text' | 'reasoning'; text: string } | null
  /** wire content-block index -> accumulating call. */
  toolCalls: Map<number, PendingToolCall>
  /** wire content-block index -> our block index. */
  contentIndexes: Map<number, number>
  hasContent: boolean
  hasToolCall: boolean
  finishReason: string | null
  /**
   * Raw in-band error object, recorded for the adapter to reclassify before output starts.
   */
  streamError?: Record<string, unknown>
  /**
   * Model id reported in `message_start.message.model`; recorded only, because the adapter owns the comparison.
   */
  answeredModel?: string
  done: boolean
  finished: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  sawUsage: boolean
  /**
   * The request's tool schemas by tool name, used to repair a streamed tool
   * call's arguments against the schema the model was given.
   */
  toolSchemas?: ReadonlyMap<string, unknown>
}

export interface MinimaxStreamStateOptions {
  model?: string
  authOwner?: string
  route?: string
  provider?: string
  /**
   * The request's tools, so a streamed tool call can be repaired against the
   * schema the model was given.
   */
  tools?: ReadonlyArray<{ name: string; parameters?: unknown }>
}

export function createStreamState(options?: MinimaxStreamStateOptions): MinimaxStreamState {
  const provenance: MinimaxReplayScope | undefined = (options?.model && options?.authOwner)
    ? {
        route: options.route ?? PROVIDER_ID,
        model: options.model,
        authOwner: options.authOwner,
        provider: options.provider ?? PROVIDER_ID,
      }
    : undefined

  const toolSchemas = options?.tools && options.tools.length > 0
    ? new Map(options.tools.map((tool) => [tool.name, tool.parameters]))
    : undefined

  return {
    provenance,
    toolSchemas,
    replayBlocks: [],
    pendingThinking: new Map(),
    blocks: [],
    current: null,
    toolCalls: new Map(),
    contentIndexes: new Map(),
    hasContent: false,
    hasToolCall: false,
    finishReason: null,
    done: false,
    finished: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    sawUsage: false,
  }
}

function closeCurrent(state: MinimaxStreamState): StreamChunk[] {
  if (state.current === null) return []
  const { index, type, text } = state.current
  const block: OutboundContentBlock = { type, text }
  state.blocks[index] = block
  state.current = null
  return [{ type: 'block-end', index, block }]
}

function openTextBlock(state: MinimaxStreamState, type: 'text' | 'reasoning'): StreamChunk[] {
  const out = closeCurrent(state)
  const index = state.blocks.length
  state.current = { index, type, text: '' }
  state.blocks.push({ type, text: '' })
  state.replayBlocks[index] = null
  out.push({ type: 'block-start', index, blockType: type })
  return out
}

/**
 * Repair tool arguments the model emitted in schema-invalid but recoverable shapes;
 * arguments that need no repair or do not parse are returned byte-for-byte.
 */
function finalizeToolCallArguments(
  name: string,
  rawArguments: string,
  toolSchemas?: ReadonlyMap<string, unknown>,
): string {
  if (rawArguments === '') return '{}'
  const parsed = safeJsonParse(rawArguments)
  if (!isRecord(parsed)) return rawArguments
  const repaired = repairMinimaxToolArguments(name, parsed, toolSchemas?.get(name))
  if (repaired.fixes.length === 0) return rawArguments
  return JSON.stringify(repaired.value)
}

function closeToolCalls(state: MinimaxStreamState): StreamChunk[] {
  const out: StreamChunk[] = []
  for (const [wireIndex, call] of [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    const block: OutboundContentBlock = {
      type: 'tool-call',
      id: toToolCallId(call.id),
      name: call.name,
      arguments: finalizeToolCallArguments(call.name, call.arguments, state.toolSchemas),
    }
    state.blocks[call.blockIndex] = block
    state.replayBlocks[call.blockIndex] = null
    out.push({ type: 'block-end', index: call.blockIndex, block })
    state.toolCalls.delete(wireIndex)
  }
  return out
}

function tokenUsage(state: MinimaxStreamState): TokenUsage {
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    ...(state.cacheReadTokens > 0 ? { cacheReadTokens: state.cacheReadTokens } : {}),
    ...(state.cacheWriteTokens > 0 ? { cacheWriteTokens: state.cacheWriteTokens } : {}),
  }
}

/**
 * Terminal event that ended the stream: `message_stop`, a stop reason without it, or an incomplete body.
 */
function streamCompletion(state: MinimaxStreamState): 'message_stop' | 'stop-reason' | 'stream-end' {
  if (state.done) return 'message_stop'
  return state.finishReason === null ? 'stream-end' : 'stop-reason'
}

/**
 * Whether the answer contains visible text or a tool call; reasoning alone is not actionable output.
 */
function hasVisibleOutput(state: MinimaxStreamState): boolean {
  if (state.hasToolCall) return true
  return state.blocks.some((block) => block.type === 'text' && block.text.trim() !== '')
}

/**
 * Stable phrase identifying a turn that ended with neither an answer nor a tool call.
 */
export const NO_ANSWER_PHRASE = 'ended the turn without an answer or a tool call'

function finishReasonFor(state: MinimaxStreamState): FinishReason {
  const reason = state.finishReason ?? ''
  if (reason === 'length' || reason === 'max_tokens') return { kind: 'max-tokens' }
  if (state.hasToolCall || reason === 'tool_use' || reason === 'tool_calls') return { kind: 'tool-calls' }
  // Forced thinking can consume the whole response and end with no visible output; report it instead of a silent completion.
  if (!hasVisibleOutput(state)) {
    return {
      kind: 'error',
      failure: {
        message:
          PROVIDER_NAME +
          ' ' +
          NO_ANSWER_PHRASE +
          ' — the response stopped before it did anything' +
          ` (finishReason: ${reason === '' ? '(none)' : reason}, stream ended by: ${streamCompletion(state)})`,
        code: 'PROVIDER_ERROR',
      },
    }
  }
  return { kind: 'stop' }
}

/** Flush every open block, then emit usage and the terminal finish. */
export function closeMinimaxStream(state: MinimaxStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = [...closeCurrent(state), ...closeToolCalls(state)]
  if (state.sawUsage) out.push({ type: 'usage', usage: tokenUsage(state) })

  const paddedBlocks = state.blocks.map((_, i) => {
    const b = state.replayBlocks[i]
    return b !== undefined && b !== null ? (jsonSafeValue(b) as AnthropicBlock) : null
  })
  const replayThinking = paddedBlocks.filter((b): b is AnthropicBlock => b !== null)
  const hasReplay = replayThinking.length > 0

  const visibleContentHash = computeVisibleContentHash(state.blocks)
  const replayState = hasReplay
    ? (state.provenance
      ? {
          response: {
            provider: state.provenance.provider ?? PROVIDER_ID,
            route: state.provenance.route ?? PROVIDER_ID,
            model: state.provenance.model,
            authOwner: state.provenance.authOwner,
            visibleContentHash,
            minimaxThinking: replayThinking,
          },
          blocks: paddedBlocks,
        }
      : {
          response: {
            visibleContentHash,
            minimaxThinking: replayThinking,
          },
          blocks: paddedBlocks,
        })
    : undefined

  out.push({
    type: 'finish',
    reason: finishReasonFor(state),
    ...(replayState !== undefined ? { replayState } : {}),
  })
  return out
}

/** Raise when a stream ended without the terminal event the protocol promises. */
export function assertStreamComplete(state: MinimaxStreamState): void {
  if (!state.done && state.finishReason === null) {
    throw new LlmError(PROVIDER_NAME + ' stream ended before its terminal event', 'PROVIDER_ERROR')
  }
}

/** Feed one SSE line from the Messages endpoint. */
export function processMinimaxStreamLine(line: string, state: MinimaxStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || !trimmed.startsWith('data:')) return []
  const payload = trimmed.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return []
  const event = safeJsonParse(payload)
  if (!isRecord(event)) return []
  const type = asString(event.type)
  const out: StreamChunk[] = []

  if (type === 'message_start') {
    const message = isRecord(event.message) ? event.message : undefined
    const usage = message !== undefined && isRecord(message.usage) ? message.usage : undefined
    if (usage !== undefined) {
      state.sawUsage = true
      state.inputTokens = numberOr(usage.input_tokens, 0)
      state.cacheReadTokens = numberOr(usage.cache_read_input_tokens, 0)
      state.cacheWriteTokens = numberOr(usage.cache_creation_input_tokens, 0)
      state.outputTokens = numberOr(usage.output_tokens, 0)
    }
    const stop = message === undefined ? undefined : asString(message.stop_reason)
    if (stop !== undefined) state.finishReason = stop
    // Record the answered model id; an unknown requested id is silently substituted and this header is the only signal.
    const answered = message === undefined ? undefined : asString(message.model)
    if (answered !== undefined) state.answeredModel = answered
    return out
  }

  if (type === 'content_block_start') {
    const contentIndex = numberOr(event.index, 0)
    const block = isRecord(event.content_block) ? event.content_block : {}
    const blockType = asString(block.type)
    out.push(...closeCurrent(state))
    if (blockType === 'tool_use') {
      const index = state.blocks.length
      const id = asString(block.id) ?? 'toolu_' + contentIndex
      const name = asString(block.name) ?? ''
      state.toolCalls.set(contentIndex, { blockIndex: index, id, name, arguments: '' })
      state.contentIndexes.set(contentIndex, index)
      state.blocks.push({ type: 'tool-call', id: toToolCallId(id), name, arguments: '' })
      state.hasToolCall = true
      state.hasContent = true
      out.push({ type: 'block-start', index, blockType: 'tool-call' })
      out.push({ type: 'tool-call-delta', index, id: toToolCallId(id), name, argumentsDelta: '' })
      return out
    }
    if (blockType === 'thinking' || blockType === 'redacted_thinking') {
      const index = state.blocks.length
      const kind: 'thinking' | 'redacted_thinking' = blockType === 'redacted_thinking' ? 'redacted_thinking' : 'thinking'
      const data = asString(block.data) ?? ''
      const signature = asString(block.signature) ?? ''
      const thinking = asString(block.thinking) ?? ''
      state.current = { index, type: 'reasoning', text: kind === 'thinking' ? thinking : '' }
      state.blocks.push({ type: 'reasoning', text: state.current.text })
      const initialReplay: AnthropicBlock = isRecord(event.content_block)
        ? structuredClone(event.content_block)
        : { type: blockType }
      state.replayBlocks[index] = initialReplay
      state.pendingThinking.set(contentIndex, { dshIndex: index, kind, text: thinking, signature, data })
      state.contentIndexes.set(contentIndex, index)
      out.push({ type: 'block-start', index, blockType: 'reasoning' })
      if (state.current.text !== '') {
        out.push({ type: 'reasoning-delta', index, text: state.current.text })
      }
      return out
    }
    out.push(...openTextBlock(state, 'text'))
    state.contentIndexes.set(contentIndex, state.current!.index)
    return out
  }

  if (type === 'content_block_delta') {
    const contentIndex = numberOr(event.index, 0)
    const delta = isRecord(event.delta) ? event.delta : {}
    const deltaType = asString(delta.type)

    if (deltaType === 'input_json_delta') {
      const pending = state.toolCalls.get(contentIndex)
      const partial = asString(delta.partial_json) ?? ''
      if (pending !== undefined) {
        pending.arguments += partial
        out.push({
          type: 'tool-call-delta',
          index: pending.blockIndex,
          id: toToolCallId(pending.id),
          name: pending.name,
          argumentsDelta: partial,
        })
      }
      return out
    }

    if (deltaType === 'signature_delta') {
      const signature = asString(delta.signature) ?? ''
      const pending = state.pendingThinking.get(contentIndex)
      if (pending !== undefined && signature !== '') {
        pending.signature += signature
        const replay = state.replayBlocks[pending.dshIndex]
        if (replay !== undefined && replay !== null) {
          replay.signature = (asString(replay.signature) ?? '') + signature
        }
      }
      return out
    }

    if (deltaType === 'data_delta') {
      const data = asString(delta.data) ?? ''
      const pending = state.pendingThinking.get(contentIndex)
      if (pending !== undefined && data !== '') {
        pending.data = (pending.data ?? '') + data
        const replay = state.replayBlocks[pending.dshIndex]
        if (replay !== undefined && replay !== null) {
          replay.data = (asString(replay.data) ?? '') + data
        }
      }
      return out
    }

    const text = deltaType === 'thinking_delta' ? asString(delta.thinking) : asString(delta.text)
    if (text !== undefined && text !== '') {
      const pending = state.pendingThinking.get(contentIndex)
      if (pending !== undefined) {
        pending.text += text
        const replay = state.replayBlocks[pending.dshIndex]
        if (replay !== undefined && replay !== null) {
          const field = replay.type === 'redacted_thinking' ? 'data' : 'thinking'
          replay[field] = (asString(replay[field]) ?? '') + text
        }
      }
      const index = state.contentIndexes.get(contentIndex) ?? state.current?.index
      const kind: 'text' | 'reasoning' = deltaType === 'thinking_delta' ? 'reasoning' : 'text'
      if (state.current === null || state.current.index !== index) {
        out.push(...closeCurrent(state))
        const next = state.blocks.length
        state.current = { index: next, type: kind, text: '' }
        state.blocks.push({ type: kind, text: '' })
        state.replayBlocks[next] = null
        state.contentIndexes.set(contentIndex, next)
        out.push({ type: 'block-start', index: next, blockType: kind })
      }
      state.current.text += sanitizeText(text)
      state.hasContent = true
      out.push({
        type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
        index: state.current.index,
        text: sanitizeText(text),
      })
    }
    return out
  }

  if (type === 'content_block_stop') {
    const contentIndex = numberOr(event.index, 0)
    const pending = state.toolCalls.get(contentIndex)
    if (pending !== undefined) {
      state.toolCalls.delete(contentIndex)
      const block: OutboundContentBlock = {
        type: 'tool-call',
        id: toToolCallId(pending.id),
        name: pending.name,
        arguments: finalizeToolCallArguments(pending.name, pending.arguments, state.toolSchemas),
      }
      state.blocks[pending.blockIndex] = block
      out.push({ type: 'block-end', index: pending.blockIndex, block })
      return out
    }
    out.push(...closeCurrent(state))
    return out
  }

  if (type === 'message_delta') {
    const delta = isRecord(event.delta) ? event.delta : undefined
    const stop = delta === undefined ? undefined : asString(delta.stop_reason)
    if (stop !== undefined && stop !== '') state.finishReason = stop
    const usage = isRecord(event.usage) ? event.usage : undefined
    if (usage !== undefined) {
      state.sawUsage = true
      // Real usage arrives in the terminal delta; fallbacks prevent a sparse delta from erasing message_start counters.
      state.inputTokens = numberOr(usage.input_tokens, state.inputTokens)
      state.cacheReadTokens = numberOr(usage.cache_read_input_tokens, state.cacheReadTokens)
      state.cacheWriteTokens = numberOr(usage.cache_creation_input_tokens, state.cacheWriteTokens)
      state.outputTokens = numberOr(usage.output_tokens, state.outputTokens)
    }
    return out
  }

  if (type === 'message_stop') {
    state.done = true
    return closeMinimaxStream(state)
  }

  if (type === 'error') {
    const error = isRecord(event.error) ? event.error : {}
    // Typed PROVIDER_ERROR here because output may already have reached the
    // caller; the adapter, which knows, reclassifies a transient one from this.
    state.streamError = error
    throw new LlmError(
      PROVIDER_NAME + ' stream error: ' + (asString(error.message) ?? 'unknown error'),
      isContextOverflow(error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR',
    )
  }

  return out
}

/** Whether one chunk stream carried any assistant content at all. */
export function streamHasContent(state: MinimaxStreamState): boolean {
  return state.hasContent
}

export { ANTHROPIC_VERSION, type ContentBlock }
