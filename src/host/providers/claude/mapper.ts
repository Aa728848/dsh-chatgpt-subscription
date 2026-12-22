/**
 * Wire mapping for the Anthropic Messages API behind a SUBSCRIPTION credential.
 */

import { asString, isRecord, safeJsonParse } from '../../common/json-utils.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import {
  buildClaudeCodeSystemBlocks,
  claudeCodeFirstUserText,
  claudeCodeMetadataUserId,
  type ClaudeCodeFirstPartyContext,
} from '../_claude-shared/claude-code-first-party.ts'
import { isTurnScopedReminderSource } from '../_claude-shared/turn-scoped-reminders.ts'
import {
  LlmError,
  extractSystemText,
  leadingSystemEndIndex,
  midConversationSystemToUserMessage,
  type ContentBlock,
  type FinishReason,
  type GenerateOptions,
  type Message,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { toClaudeToolUseId, toToolCallId } from '../../common/brand-compat.ts'
import { cleanOrphanedToolCalls } from '../../common/orphan-tool-calls.ts'
import {
  claudeFastModeFor,
  claudeModelBindsThinkingToPrefix,
  claudeModelCanDisableThinking,
  claudeSupportsContextEditing,
  claudeModelSupportsTemperature,
  claudeSupportsMidConversationSystemMessages,
  claudeThinkingMode,
  maxOutputTokensFor,
  type ClaudeModelEntry,
} from './model-catalog.ts'
import {
  cacheControlFor,
  CLAUDE_DEFAULT_CACHE_TTL,
  PROVIDER_ID,
  type ClaudeCacheTtl,
} from './types.ts'

/**
 * Parsers degrade an unknown wire shape to "not stated" rather than throwing:
 * payloads are external and several harness generations are supported.
 */

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Copy a value into lossless JSON. -0, Infinity, holes, cycles and unsupported
 * types are normalized or dropped; undefined slots become null or are removed.
 */
function jsonSafeValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      if (!Number.isFinite(value)) return undefined
      // JSON has no negative zero: it round-trips as 0, so normalize it here
      // rather than let the harness reject the chunk.
      return Object.is(value, -0) ? 0 : value
    case 'object':
      break
    default:
      // function, symbol, bigint, undefined
      return undefined
  }
  if (seen.has(value)) return undefined
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      // Array.from, not .map: .map SKIPS holes and leaves them holes, which is
      // exactly the "dense array" promise below not being kept.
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

/**
 * Remove NUL (truncates inside JSON encoders) and unpaired surrogates (upstream
 * rejects their lone escape with invalid JSON).
 */
function sanitizeText(text: string): string {
  return text.replace(/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
}

/**
 * Structural cancellation check: abort-shaped values are not all Error
 * instances, and misclassifying a real read failure would hide it.
 */
function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  if (typeof error !== 'object' || error === null) return false
  return (error as { name?: unknown }).name === 'AbortError'
}

// Thinking: effort, budget, and the four-case form

/** Exact identity text; MUST be system[0] and stay a literal so tests compare bytes. */
export const CLAUDE_CODE_IDENTITY_TEXT = "You are Claude Code, Anthropic's official CLI for Claude."

/** Answer room the budget clamp always leaves below the response ceiling. */
export const MIN_ANSWER_TOKENS = 1024

/**
 * Wire limit on cache breakpoints. This module marks at most three, so the test can
 * assert against the real number instead of a magic three.
 */
export const MAX_CACHE_BREAKPOINTS = 4

/**
 * Block types that accept cache_control. Thinking blocks appear only in
 * assistant turns, which this module never marks.
 */
const CACHE_MARKABLE_BLOCK_TYPES: ReadonlySet<string> = new Set(['text', 'image', 'tool_result'])

/** Thinking budget per level, transcribed from the reference, not a preference. */
export const DEFAULT_THINKING_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
})

/**
 * Default level for an absent or foreign effort. Medium cannot make a modest
 * request consume the whole response ceiling the way high can.
 */
export const DEFAULT_THINKING_LEVEL = 'medium'

/** Caller-supplied overrides for {@link DEFAULT_THINKING_BUDGETS}. */
export type ThinkingBudgets = Readonly<Record<string, number | undefined>>

/** Collapse xhigh/max to high, as the reference does; unknown levels pass through. */
export function clampReasoning(effort: string | undefined | null): string | undefined {
  if (effort === undefined || effort === null) return undefined
  const normalized = String(effort).trim().toLowerCase()
  if (normalized === '') return undefined
  return normalized === 'xhigh' || normalized === 'max' ? 'high' : normalized
}

/** Budget for one level with overrides applied; unknown levels yield undefined. */
export function thinkingBudgetForLevel(
  level: string | undefined | null,
  customBudgets?: ThinkingBudgets,
): number | undefined {
  const table: Record<string, number | undefined> = { ...DEFAULT_THINKING_BUDGETS, ...(customBudgets ?? {}) }
  const key = clampReasoning(level)
  if (key === undefined) return undefined
  const budget = table[key]
  return typeof budget === 'number' && Number.isFinite(budget) ? budget : undefined
}

/** Clamp a budget so MIN_ANSWER_TOKENS still fit under the ceiling. */
export function clampThinkingBudgetToAnswerRoom(budget: number, ceiling: number): number {
  return Math.min(budget, Math.max(0, ceiling - MIN_ANSWER_TOKENS))
}

/**
 * Budget-table level: absent and off-tokens use medium; unknown levels pass through
 * so arithmetic reports them unavailable rather than silently substituting.
 */
export function thinkingBudgetLevel(effort: string | undefined | null): string {
  const clamped = clampReasoning(effort)
  if (clamped === undefined || THINKING_OFF_EFFORTS.has(clamped)) return DEFAULT_THINKING_LEVEL
  return clamped
}

/**
 * Fit thinking inside the resolved ceiling. Undefined base means the model cap;
 * coercing to zero or an unknown level to NaN would leave no room for an answer.
 */
export function adjustMaxTokensForThinking(
  baseMaxTokens: number | undefined,
  modelMaxTokens: number,
  reasoningLevel: string | undefined | null,
  customBudgets?: ThinkingBudgets,
): { maxTokens: number; thinkingBudget: number | undefined } {
  let thinkingBudget = thinkingBudgetForLevel(reasoningLevel, customBudgets)
  const maxTokens = baseMaxTokens === undefined
    ? modelMaxTokens
    : Math.min(baseMaxTokens + (thinkingBudget ?? 0), modelMaxTokens)
  if (thinkingBudget !== undefined && maxTokens <= thinkingBudget) {
    thinkingBudget = clampThinkingBudgetToAnswerRoom(thinkingBudget, maxTokens)
  }
  return { maxTokens, thinkingBudget }
}

/** Resolve the ceiling as caller cap ?? model cap, never zero. */
export function resolveMaxTokens(options: GenerateOptions): number {
  return options.maxTokens ?? maxOutputTokensFor(options.model)
}

/** Off-tokens shared with the Kimi line; real levels pass through unchanged. */
const THINKING_OFF_EFFORTS = new Set(['none', 'off', 'disabled'])

/** Whether one caller effort means 'thinking off'. */
export function thinkingRequestedOff(effort: string | undefined | null): boolean {
  if (effort === undefined || effort === null) return false
  return THINKING_OFF_EFFORTS.has(String(effort).trim().toLowerCase())
}

/** The thinking and output_config fields one request carries. */
export interface ClaudeThinkingFields {
  thinking?: Record<string, unknown>
  outputConfig?: Record<string, unknown>
}

/**
 * Whether the request actually thinks. A generous true would inflate the ceiling
 * by a budget the model can never spend.
 */
export function claudeRequestThinks(
  model: string,
  effort: string | undefined | null,
  catalog?: readonly ClaudeModelEntry[],
): boolean {
  const mode = claudeThinkingMode(model, catalog)
  if (mode === 'none') return false
  return !(thinkingRequestedOff(effort) && claudeModelCanDisableThinking(model, catalog))
}
/**
 * Build thinking/output_config for one model and effort. Disable wins only when
 * the model supports it; otherwise mid-convo keeps its binding, adaptive adds the
 * binding only for prefix-check models, and budget spends a fitted budget.
 */
export function claudeThinking(
  model: string,
  effort: string | undefined,
  level: string,
  maxTokens: number,
  customBudgets?: ThinkingBudgets,
  catalog?: readonly ClaudeModelEntry[],
): ClaudeThinkingFields {
  const mode = claudeThinkingMode(model, catalog)
  if (mode === 'none') return {}

  const namedEffort = effort !== undefined && effort !== '' && !thinkingRequestedOff(effort) ? effort : undefined
  const off = thinkingRequestedOff(effort)

  /** A disable request is legal only where the model allows it. */
  if (off && claudeModelCanDisableThinking(model, catalog)) return { thinking: { type: 'disabled' } }

  /** Mid-convo cannot drop block_binding; that is what causes persistent 400s. */
  if (mode === 'mid-convo') {
    return {
      thinking: {
        type: 'adaptive',
        display: 'summarized',
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      },
      /** The reference forces high unless the caller names an effort. */
      outputConfig: { effort: namedEffort ?? 'high' },
    }
  }

  if (mode === 'adaptive') {
    /** Prefix-check models need the binding even in adaptive form; an edit would otherwise poison every later request. */
    const binding = claudeModelBindsThinkingToPrefix(model, catalog)
      ? { block_binding: { prefix_mismatch_behavior: 'drop_block' } }
      : {}
    return {
      thinking: { type: 'adaptive', display: 'summarized', ...binding },
      ...(namedEffort === undefined ? {} : { outputConfig: { effort: namedEffort } }),
    }
  }

  // Case 3, budget: the older form, and the only one whose size is a number this
  // module chooses. The budget table has no entry for a level it does not name,
  // so the middle level answers instead of the arithmetic turning into NaN.
  const budget = thinkingBudgetForLevel(level, customBudgets)
    ?? thinkingBudgetForLevel(DEFAULT_THINKING_LEVEL, customBudgets)
  if (budget === undefined) return {}
  return {
    thinking: {
      type: 'enabled',
      budget_tokens: clampThinkingBudgetToAnswerRoom(budget, maxTokens),
      display: 'summarized',
    },
  }
}

/** Canonical Claude Code tool spellings; membership matters, order is the reference's. */
export const CLAUDE_CODE_TOOL_NAMES: readonly string[] = Object.freeze([
  'Read',
  'Write',
  'Edit',
  'Bash',
  'Grep',
  'Glob',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'KillShell',
  'NotebookEdit',
  'Skill',
  'Task',
  'TaskOutput',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
])

const CANONICAL_BY_LOWER_NAME = new Map(CLAUDE_CODE_TOOL_NAMES.map((name) => [name.toLowerCase(), name]))

/**
 * The canonical spelling of one tool name, or undefined when it has none.
 *
 * This is the single-name rule: case-insensitive membership, canonical output.
 */
export function canonicalClaudeToolName(name: string): string | undefined {
  return CANONICAL_BY_LOWER_NAME.get(name.trim().toLowerCase())
}

/** The per-request tool-name translation both directions of the wire share. */
export interface ClaudeToolNames {
  /** False when a collision disabled normalization; both maps are then identity. */
  enabled: boolean
  /** Caller spelling -> the name to send. */
  toWire: ReadonlyMap<string, string>
  /** Exact wire name -> caller spelling. */
  byExact: ReadonlyMap<string, string>
  /** Lower-cased wire name -> caller spelling; consulted only after byExact. */
  byLower: ReadonlyMap<string, string>
}

/**
 * Build both directions of tool-name translation. Any exact or case-insensitive
 * collision disables normalization: a reply could not then be attributed safely.
 */
export function claudeToolNames(tools?: readonly { name: string }[]): ClaudeToolNames {
  const offered = (tools ?? []).map((tool) => tool.name).filter((name) => typeof name === 'string' && name !== '')

  const wireNames = offered.map((name) => canonicalClaudeToolName(name) ?? name)
  const seenExact = new Set<string>()
  const seenLower = new Set<string>()
  let collision = false
  for (const wireName of wireNames) {
    const lower = wireName.toLowerCase()
    if (seenExact.has(wireName) || seenLower.has(lower)) {
      collision = true
      break
    }
    seenExact.add(wireName)
    seenLower.add(lower)
  }

  const toWire = new Map<string, string>()
  const byExact = new Map<string, string>()
  const byLower = new Map<string, string>()
  for (let index = 0; index < offered.length; index++) {
    const name = offered[index] as string
    const wireName = collision ? name : (wireNames[index] as string)
    toWire.set(name, wireName)
    byExact.set(wireName, name)
    if (!byLower.has(wireName.toLowerCase())) byLower.set(wireName.toLowerCase(), name)
  }
  return { enabled: !collision, toWire, byExact, byLower }
}

/** The wire name for one caller tool name under a request's translation. */
export function claudeWireToolName(name: string, names?: ClaudeToolNames): string {
  if (names !== undefined) {
    const mapped = names.toWire.get(name)
    if (mapped !== undefined) return mapped
    return names.enabled ? (canonicalClaudeToolName(name) ?? name) : name
  }
  return canonicalClaudeToolName(name) ?? name
}

/**
 * Resolve a returned name to the caller's spelling: exact first, then
 * case-insensitive, leaving unknown names untouched.
 */
export function claudeOriginalToolName(name: string, names?: ClaudeToolNames): string {
  if (names === undefined) return name
  const exact = names.byExact.get(name)
  if (exact !== undefined) return exact
  return names.byLower.get(name.toLowerCase()) ?? name
}

/**
 * Attachment seam: verified bytes plus a downscaled request version. A backend
 * without readImageRequest rejects the call like any unreadable image.
 */
export type AttachmentImageReader = Pick<AttachmentStore, 'readImage' | 'readImageRequest'>

/** One durable image resolved for an in-flight request, or proven unreadable. */
export type ResolvedRequestImage =
  | { readonly kind: 'inline'; readonly mediaType: string; readonly data: string }
  | { readonly kind: 'unavailable' }
  /**
   * Readable but over the per-image ceiling: not sent. Distinct from unavailable so
   * the user is told that the bytes were read but no request version fitted.
   */
  | { readonly kind: 'oversized' }

/** Resolved images keyed by durable attachment id; consumed by one request build. */
export type ResolvedRequestImages = ReadonlyMap<string, ResolvedRequestImage>

const NO_RESOLVED_IMAGES: ResolvedRequestImages = new Map()

/**
 * Total base64 image budget per request. Leaves room for text/tools inside the
 * 32MB envelope while catching runaway requests locally instead of as a 413.
 */
export const MAX_REQUEST_IMAGE_BYTES = 8 * 1024 * 1024

/**
 * Separate per-image ceiling: an image can exceed this while the request is
 * small, and upstream refuses it either way. The request-version target below
 * produces about 4.7MB, under this 5MB limit.
 */
export const MAX_SINGLE_REQUEST_IMAGE_BYTES = 5 * 1024 * 1024

const OMITTED_IMAGE_TEXT =
  '[image omitted to keep the request within its size limit; older images are omitted first. '
  + 'If this image is still needed, read its file again when a path is available; otherwise ask the user to attach it again.]'

/** Media types this wire accepts as inline base64. Transcribed from the API docs. */
const SUPPORTED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function attachmentOf(block: Record<string, unknown>): ImageAttachmentRef | undefined {
  const attachment = block.attachment
  if (!isRecord(attachment)) return undefined
  return typeof attachment.attachmentId === 'string' ? attachment as unknown as ImageAttachmentRef : undefined
}

function attachmentLabel(block: Record<string, unknown>): string | undefined {
  const attachment = isRecord(block.attachment) ? block.attachment : undefined
  return asString(attachment?.name) || asString(attachment?.attachmentId)
}

function collectImageRefs(content: unknown, refs: Map<string, ImageAttachmentRef>): void {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') {
      const attachment = attachmentOf(block)
      if (attachment) refs.set(attachment.attachmentId, attachment)
      continue
    }
    // Tool results nest their own content, and a screenshot or a read_image
    // result carries its pixels there. Stopping at the top level made every
    // tool-produced image unresolvable before it could reach the wire.
    if (block.type === 'tool-result') collectImageRefs(block.content, refs)
  }
}

function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4
}

/**
 * The inline payload one image block carries, without its data-URL prefix.
 *
 * The prefix is not sent, so it is not counted either.
 */
function inlinePayloadOf(block: Record<string, unknown>): string | undefined {
  let data = asString(block.data) || asString(block.base64)
  const source = isRecord(block.source) ? block.source : undefined
  if (!data && source) data = asString(source.data) || asString(source.base64)
  if (data === undefined || data === '') return undefined
  if (data.startsWith('data:')) {
    const matched = data.match(/^data:([^;,]+);base64,(.*)$/s)
    if (matched) data = matched[2] ?? ''
  }
  return data === '' ? undefined : data
}

/**
 * Base64 bytes one image contributes. Use the resolution map, not stored-size
 * estimates: scaled versions are smaller and unavailable images carry zero bytes.
 */
function requestImageBytes(block: Record<string, unknown>, images?: ResolvedRequestImages): number | undefined {
  const inline = inlinePayloadOf(block)
  if (inline !== undefined) {
    // An inline payload over the per-image ceiling is degraded to a visible
    // placeholder when the body is built, so it carries no image bytes and
    // must not be counted against the request budget.
    return inline.length > MAX_SINGLE_REQUEST_IMAGE_BYTES ? undefined : inline.length
  }
  const attachment = attachmentOf(block)
  if (!attachment) return undefined
  if (images === undefined) return base64Length(attachment.bytes)
  const resolved = images.get(attachment.attachmentId)
  // An image that resolved to 'unavailable' or 'oversized' is serialized as a
  // short text placeholder, so it carries no image payload.
  return resolved?.kind === 'inline' ? resolved.data.length : undefined
}

function collectRequestImageBytes(content: unknown, lengths: number[], images?: ResolvedRequestImages): void {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!isRecord(block)) continue
    // Tool results nest their own content, and a screenshot or a read_image
    // result carries its pixels there. Stopping at the top level left every
    // tool-produced image outside the budget while the builder sent it, so the
    // request grew past the route's own ceiling and only the upstream answered.
    if (block.type === 'tool-result') {
      collectRequestImageBytes(block.content, lengths, images)
      continue
    }
    if (block.type !== 'image') continue
    const bytes = requestImageBytes(block, images)
    if (bytes !== undefined) lengths.push(bytes)
  }
}

/**
 * Replace oldest inline images with a visible placeholder once the request exceeds
 * the image budget. Pass the same resolution map as the body so the count
 * measures what is actually sent.
 */
export function offloadOldestRequestImages(options: GenerateOptions, images?: ResolvedRequestImages): GenerateOptions {
  const lengths: number[] = []
  for (const message of options.messages) collectRequestImageBytes(message.content, lengths, images)
  const excess = lengths.reduce((sum, bytes) => sum + bytes, 0) - MAX_REQUEST_IMAGE_BYTES
  if (excess <= 0) return options

  let omitted = 0
  let freed = 0
  for (const bytes of lengths) {
    if (freed >= excess) break
    freed += bytes
    omitted += 1
  }

  const remaining = { count: omitted }
  // Walks the same shape, in the same order, as the measurement above: index N
  // has to name the Nth occurrence that was measured, or the count is spent on
  // the wrong images and the budget is met by replacing the wrong ones.
  const replaceIn = (content: unknown): { content: unknown; replaced: boolean } => {
    if (!Array.isArray(content) || remaining.count === 0) return { content, replaced: false }
    let replaced = false
    const next = content.map((block) => {
      if (remaining.count === 0 || !isRecord(block)) return block
      if (block.type === 'image') {
        if (requestImageBytes(block, images) === undefined) return block
        remaining.count -= 1
        replaced = true
        return { type: 'text', text: OMITTED_IMAGE_TEXT } as ContentBlock
      }
      if (block.type === 'tool-result' && Array.isArray(block.content)) {
        const inner = replaceIn(block.content)
        if (!inner.replaced) return block
        replaced = true
        return { ...block, content: inner.content }
      }
      return block
    })
    return { content: next, replaced }
  }
  const messages = options.messages.map((message) => {
    const result = replaceIn(message.content)
    if (!result.replaced) return message
    return { ...message, content: result.content } as typeof message
  })
  return { ...options, messages }
}

/** Longest edge accepted normally; stored images may be up to 8192px. */
export const MAX_IMAGE_EDGE = 8000

/**
 * Above 20 images every image must be <=2000px. History only grows, so one wide
 * screenshot then makes every later turn fail with a 400.
 */
export const MANY_IMAGE_EDGE = 2000

/** Image count above which {@link MANY_IMAGE_EDGE} applies. TRANSCRIBED. */
export const MANY_IMAGE_THRESHOLD = 20

/** 3.5MiB raw (~4.9MB base64) keeps downscaled versions under the 5MB per-image ceiling. */
const REQUEST_IMAGE_VERSION_MAX_BYTES = 3.5 * 1024 * 1024

function countRequestImages(content: unknown): number {
  if (!Array.isArray(content)) return 0
  let count = 0
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') count += 1
    else if (block.type === 'tool-result') count += countRequestImages(block.content)
  }
  return count
}

/** Count image blocks before resolution; overcounting only lowers the ceiling and cannot cause a rejection. */
export function requestImageEdgeLimit(options: GenerateOptions): number {
  let count = 0
  for (const message of options.messages) count += countRequestImages(message.content)
  return count > MANY_IMAGE_THRESHOLD ? MANY_IMAGE_EDGE : MAX_IMAGE_EDGE
}

/** Downscale target when the long edge exceeds the limit; unusable dimensions are sent as stored. */
export function requestImageEdgeTarget(
  ref: ImageAttachmentRef,
  edge: number,
): {
  width: number
  height: number
  maxPixels: number
  maxBytes: number
  maxImageBytes: number
  imageTargetBytes: number
} | undefined {
  const { width, height } = ref
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined
  if (Math.max(width, height) <= edge) return undefined
  // Older attachment stores consume maxPixels/maxBytes; 0.2.3+ stores consume
  // width/height/maxImageBytes/imageTargetBytes. Derive the old budget from the
  // unrounded aspect ratio: multiplying rounded target dimensions can let a thin
  // image exceed the long-edge ceiling.
  const maxPixels = Math.max(1, Math.floor(edge * edge * (Math.min(width, height) / Math.max(width, height))))
  const byteLimits = {
    maxBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
    maxImageBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
    imageTargetBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
  }
  return width >= height
    ? { width: edge, height: Math.max(1, Math.round(edge * height / width)), maxPixels, ...byteLimits }
    : { width: Math.max(1, Math.round(edge * width / height)), height: edge, maxPixels, ...byteLimits }
}

/**
 * Resolve every durable image. Unreadable -> unavailable, over-edge -> downscaled
 * request version; stored history is never changed.
 */
export async function resolveRequestImages(
  options: GenerateOptions,
  attachments: AttachmentImageReader | undefined,
  signal?: AbortSignal,
): Promise<ResolvedRequestImages> {
  const refs = new Map<string, ImageAttachmentRef>()
  for (const message of options.messages) collectImageRefs(message.content, refs)
  if (refs.size === 0) return NO_RESOLVED_IMAGES

  const edge = requestImageEdgeLimit(options)
  const resolved = new Map<string, ResolvedRequestImage>()
  await Promise.all([...refs].map(async ([attachmentId, ref]) => {
    if (!attachments) {
      resolved.set(attachmentId, { kind: 'unavailable' })
      return
    }
    try {
      const target = requestImageEdgeTarget(ref, edge)
      if (target !== undefined) {
        const version = await attachments.readImageRequest(ref, target, signal)
        if (Math.max(version.width, version.height) > edge) {
          resolved.set(attachmentId, { kind: 'unavailable' })
          return
        }
        const scaled = Buffer.from(version.data).toString('base64')
        if (scaled.length <= MAX_SINGLE_REQUEST_IMAGE_BYTES) {
          resolved.set(attachmentId, { kind: 'inline', mediaType: version.mediaType, data: scaled })
          return
        }
        // Even the edge-scaled version is over the PER-IMAGE ceiling, so the
        // limit that bites here is bytes rather than pixels: the same scaling
        // path is asked again with a byte target.
        resolved.set(attachmentId, await scaledWithinPerImageLimit(ref, attachments, signal))
        return
      }
      const stored = await attachments.readImage(ref, signal)
      const data = Buffer.from(stored.data).toString('base64')
      if (data.length <= MAX_SINGLE_REQUEST_IMAGE_BYTES) {
        resolved.set(attachmentId, {
          kind: 'inline',
          mediaType: stored.ref.mediaType,
          data,
        })
        return
      }
      // The stored image fits the EDGE limit but not the BYTE limit. It is
      // scaled rather than dropped — see scaledWithinPerImageLimit.
      resolved.set(attachmentId, await scaledWithinPerImageLimit(ref, attachments, signal))
    } catch (error) {
      if (isAbort(error, signal)) throw error
      resolved.set(attachmentId, { kind: 'unavailable' })
    }
  }))
  return resolved
}

/**
 * Bring a byte-oversized image under the per-image ceiling via the scaling path;
 * when no version fits, resolve to a visible oversized placeholder.
 */
async function scaledWithinPerImageLimit(
  ref: ImageAttachmentRef,
  attachments: AttachmentImageReader,
  signal?: AbortSignal,
): Promise<ResolvedRequestImage> {
  const { width, height } = ref
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return { kind: 'oversized' }
  }
  try {
    const target = {
      width,
      height,
      maxBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
      maxImageBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
      imageTargetBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
    }
    const version = await attachments.readImageRequest(ref, target, signal)
    const data = Buffer.from(version.data).toString('base64')
    if (data.length > MAX_SINGLE_REQUEST_IMAGE_BYTES) return { kind: 'oversized' }
    return { kind: 'inline', mediaType: version.mediaType, data }
  } catch (error) {
    if (isAbort(error, signal)) throw error
    return { kind: 'oversized' }
  }
}

/** Inline payload or failure kind; unavailable and oversized are reported differently. */
type InlineImage =
  | { kind: 'inline'; mediaType: string; data: string }
  | { kind: 'unavailable' }
  | { kind: 'oversized' }

/** Attachment media type comes from the verified reference, not the caller-supplied block. */
function imageBlockToInline(block: Record<string, unknown>, images: ResolvedRequestImages): InlineImage {
  let data = asString(block.data) || asString(block.base64)
  const source = isRecord(block.source) ? block.source : undefined
  if (!data && source) data = asString(source.data) || asString(source.base64)
  let mediaType =
    asString(block.mimeType)
    || asString(block.mediaType)
    || (source ? asString(source.mimeType) || asString(source.mediaType) : undefined)
    || 'image/png'

  if (data?.startsWith('data:')) {
    const matched = data.match(/^data:([^;,]+);base64,(.*)$/s)
    if (matched) {
      mediaType = matched[1] || mediaType
      data = matched[2] || ''
    }
  }
  if (data) {
    // An INLINE payload over the per-image ceiling cannot be scaled: there is
    // no stored image behind it to derive a request version from, so the
    // request version path is unavailable. It degrades visibly rather than
    // being sent and refused.
    if (data.length > MAX_SINGLE_REQUEST_IMAGE_BYTES) return { kind: 'oversized' }
    return { kind: 'inline', mediaType, data }
  }

  const attachment = attachmentOf(block)
  const resolved = attachment ? images.get(attachment.attachmentId) : undefined
  if (resolved === undefined) return { kind: 'unavailable' }
  if (resolved.kind === 'oversized') return { kind: 'oversized' }
  if (resolved.kind === 'unavailable') return { kind: 'unavailable' }
  return { kind: 'inline', mediaType: resolved.mediaType, data: resolved.data }
}

function unavailableImageText(block: Record<string, unknown>): string {
  const label = attachmentLabel(block)
  const subject = label ? label + ' could not be read' : 'the image could not be read'
  return '[image unavailable: ' + subject + '; ask the user to attach it again if the image is needed]'
}

function unsupportedImageText(block: Record<string, unknown>, mediaType: string): string {
  const label = attachmentLabel(block)
  const subject = label ? label + ' uses' : 'the image uses'
  return '[image omitted: ' + subject + ' ' + mediaType
    + ', which this endpoint does not accept inline; supported types are image/png, image/jpeg, image/gif and image/webp.]'
}

function oversizedImageText(block: Record<string, unknown>): string {
  const label = attachmentLabel(block)
  const subject = label ? label + ' is' : 'the image is'
  return '[image omitted: ' + subject + ' larger than the per-image limit of '
    + (MAX_SINGLE_REQUEST_IMAGE_BYTES / (1024 * 1024))
    + ' MB (base64) and could not be scaled down; ask the user to attach a smaller image if it is needed]'
}

/** One inline image block for the wire, or the placeholder that replaces it. */
function imageBlockFor(block: Record<string, unknown>, images: ResolvedRequestImages): Record<string, unknown> {
  const inline = imageBlockToInline(block, images)
  if (inline.kind === 'unavailable') return { type: 'text', text: unavailableImageText(block) }
  if (inline.kind === 'oversized') return { type: 'text', text: oversizedImageText(block) }
  if (!SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
    return { type: 'text', text: unsupportedImageText(block, inline.mediaType) }
  }
  return { type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } }
}

type AnthropicBlock = Record<string, unknown>

/** Wire message entry; the role is widened for mid-conversation system messages. */
type ClaudeWireEntry = { role: 'user' | 'assistant' | 'system'; content: AnthropicBlock[]; clear_at?: 'next_user_message' }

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

/**
 * Wire role: system and assistant keep theirs; user, developer and flattened tool
 * all become user turns, so tool results sit where the vendor expects them.
 */
function wireRoleOf(message: Message): 'user' | 'assistant' | 'system' {
  if (message.role === 'system') return 'system'
  return message.role === 'assistant' ? 'assistant' : 'user'
}

/**
 * The indices of the system messages that KEEP their place inside `messages`.
 */
export function claudeSystemMessagesInPlace(options: GenerateOptions, catalog?: readonly ClaudeModelEntry[]): ReadonlySet<number> {
  const inPlace = new Set<number>()
  if (!claudeSupportsMidConversationSystemMessages(options.model, catalog)) return inPlace

  const messages = options.messages
  const leadingEnd = leadingSystemEndIndex(messages)
  for (let index = leadingEnd; index < messages.length; index += 1) {
    if (messages[index]?.role !== 'system') continue
    const previous = messages[index - 1]
    const next = messages[index + 1]
    const followsUser = previous !== undefined && wireRoleOf(previous) === 'user'
    const precedesAssistantOrEnds = next === undefined || wireRoleOf(next) === 'assistant'
    if (followsUser && precedesAssistantOrEnds) inPlace.add(index)
  }
  return inPlace
}

/**
 * Fold leading systems into the top-level system field; keep mid-conversation
 * systems in place when legal, else as a user reminder, preserving the cached prefix.
 */
function messagesForTheWire(options: GenerateOptions, catalog?: readonly ClaudeModelEntry[]): Message[] {
  const leadingEnd = leadingSystemEndIndex(options.messages)
  const inPlace = claudeSystemMessagesInPlace(options, catalog)
  const wire: Message[] = []
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index] as Message
    if (message.role !== 'system' || inPlace.has(index)) {
      wire.push(message)
      continue
    }
    const reminder = midConversationSystemToUserMessage(message, sanitizeText)
    if (reminder !== undefined) wire.push(reminder)
  }
  return wire
}

/**
 * Turn-scoped reminder positions on the final wire. Pure function of history and catalog:
 * a clear_at message renders only until the next user/tool_result turn and must stay verbatim.
 */
function claudeTurnScopedIndices(wire: readonly Message[], modelId: string, catalog?: readonly ClaudeModelEntry[]): ReadonlySet<number> {
  const result = new Set<number>()
  if (!claudeSupportsMidConversationSystemMessages(modelId, catalog)) return result
  for (let index = 0; index < wire.length; index += 1) {
    const message = wire[index]
    if (message === undefined || message.role !== 'user' || !isTurnScopedReminderSource(message.source)) continue
    if (!message.content.some(block => block.type === 'text' && typeof block.text === 'string' && block.text !== '')) continue
    const previous = wire[index - 1]
    const next = wire[index + 1]
    // Only follow a user turn: tool changes and clear_at also must never sit after a paused assistant turn.
    const followsUser = previous !== undefined && wireRoleOf(previous) === 'user'
    const precedesAssistantOrEnds = next === undefined || wireRoleOf(next) === 'assistant'
    if (followsUser && precedesAssistantOrEnds) result.add(index)
  }
  return result
}

/** clear_at carries text blocks only (no cache_control, tool blocks or output_config). */
function claudeTurnScopedContent(message: Message): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') blocks.push({ type: 'text', text })
    }
  }
  return blocks
}

/** Read clear_at from the built body so the beta header follows the bytes. */
export function claudeBodyHasClearAt(payload: Record<string, unknown>): boolean {
  const messages = payload['messages']
  if (!Array.isArray(messages)) return false
  return (messages as Array<Record<string, unknown>>).some(message => isRecord(message) && message['clear_at'] !== undefined)
}

function isSameClaudeSubscriptionReplay(message: Message, targetModel?: string): boolean {
  const source = message.source
  if (source === undefined) return true
  if (source.kind !== 'model') return false
  const sourceProvider = asString((source as { provider?: unknown }).provider)
  if (sourceProvider !== undefined && sourceProvider !== PROVIDER_ID && sourceProvider !== 'claude') return false
  const state = isRecord(source.replayState) ? source.replayState : undefined
  const response = state !== undefined && isRecord(state.response) ? state.response : undefined
  const replayProvider = asString(response?.provider)
  if (replayProvider !== undefined && replayProvider !== PROVIDER_ID && replayProvider !== 'claude') return false
  if (targetModel !== undefined && targetModel.trim() !== '') {
    const want = targetModel.trim().toLowerCase()
    const originModel = asString(response?.model) ?? asString((source as { model?: unknown }).model)
    if (originModel !== undefined && originModel.trim().toLowerCase() !== want) return false
  }
  return true
}

/**
 * Replay reasoning verbatim from the stream envelope when present; otherwise use
 * the block only when signed, because upstream rejects unsigned thinking. Rejects
 * cross-provider (`claude-api`, relays, etc.) and cross-model thinking signatures.
 */
function replayedThinkingBlock(
  message: Message,
  index: number,
  block: Record<string, unknown>,
  targetModel?: string,
): AnthropicBlock | undefined {
  if (!isSameClaudeSubscriptionReplay(message, targetModel)) return undefined
  const replay = replayBlockFor(message, index)
  const type = asString(replay?.type) === 'redacted_thinking' ? 'redacted_thinking' : 'thinking'
  const signature = asString(replay?.signature) || asString(block.signature)

  if (type === 'redacted_thinking') {
    const data = asString(replay?.data) || asString(block.data) || asString(block.redacted_data)
    // A redacted block carries no readable text at all, so the payload IS the
    // block. Without it there is nothing to replay.
    if (data === undefined) return undefined
    return { type: 'redacted_thinking', data, ...(signature === undefined ? {} : { signature }) }
  }

  const thinking = asString(replay?.thinking) || asString(block.text) || ''
  // A thinking block without its signature cannot be replayed and must not be
  // sent unsigned: the server rejects it, and the turn then fails for a reason
  // nothing in the request explains.
  if (signature === undefined) return undefined
  return { type: 'thinking', thinking, signature }
}

/** The replay envelope entry emitted for one block, when the message carries one. */
function replayBlockFor(message: Message, index: number): Record<string, unknown> | undefined {
  const source = message.source
  if (source === undefined || source.kind !== 'model') return undefined
  const state = source.replayState
  if (!isRecord(state)) return undefined
  if (Array.isArray(state.blocks)) {
    const entry = state.blocks[index]
    return isRecord(entry) ? entry : undefined
  }
  const response = isRecord(state.response) ? state.response : undefined
  const blocks = response !== undefined && Array.isArray(response.blocks) ? response.blocks : undefined
  const entry = blocks === undefined ? undefined : blocks[index]
  return isRecord(entry) ? entry : undefined
}

/**
 * System prompt is a pure, order-stable fold: one-shot header then history text.
 * Turn-varying content belongs in a trailing user message; one changed head byte
 * invalidates the whole cached prefix.
 */
function foldedClaudeSystemText(options: GenerateOptions, _catalog?: readonly ClaudeModelEntry[]): string | undefined {
  const parts: string[] = []
  const leadingEnd = leadingSystemEndIndex(options.messages)
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = extractSystemText(options.messages[index]!.content, sanitizeText)
    if (text !== '') parts.push(text)
  }
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

export function leadingSystemText(options: GenerateOptions, catalog?: readonly ClaudeModelEntry[]): string | undefined {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(options.system)
  // Fold only systems that cannot keep their slot. Folding a legal one moves it to the
  // head and invalidates the cached prefix. The caller's top-level system stays separate.
  const folded = foldedClaudeSystemText(options, catalog)
  if (folded !== undefined) parts.push(folded)
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

export interface ClaudeFirstPartyRequest {
  version: string
  deviceId: string
  accountUuid: string
  context: ClaudeCodeFirstPartyContext
  entrypoint?: string
}

/**
 * System array: identity first, always. Cache marker goes on the last block by
 * default so it covers identity too; false opts out.
 */
export function buildClaudeSystemBlocks(
  options: GenerateOptions,
  cacheControl: boolean = true,
  ttl: ClaudeCacheTtl = CLAUDE_DEFAULT_CACHE_TTL,
  firstParty?: ClaudeFirstPartyRequest,
  catalog?: readonly ClaudeModelEntry[],
): AnthropicBlock[] {
  if (firstParty !== undefined) {
    return buildClaudeCodeSystemBlocks({
      version: firstParty.version,
      entrypoint: firstParty.entrypoint ?? 'cli',
      firstUserText: claudeCodeFirstUserText(options.messages),
      context: firstParty.context,
      identityText: CLAUDE_CODE_IDENTITY_TEXT,
      ...(typeof options.system === 'string' && options.system.trim() !== '' ? { staticText: options.system } : {}),
      ...(foldedClaudeSystemText(options, catalog) === undefined ? {} : { dynamicText: foldedClaudeSystemText(options, catalog) }),
      cacheTtl: ttl,
    }).map(block => ({ ...block }))
  }
  const blocks: AnthropicBlock[] = [{ type: 'text', text: CLAUDE_CODE_IDENTITY_TEXT }]
  const userText = leadingSystemText(options, catalog)
  if (userText !== undefined) blocks.push({ type: 'text', text: userText })
  if (cacheControl) {
    const last = blocks[blocks.length - 1] as AnthropicBlock
    // The TTL is applied HERE as well as in markClaudeCacheBreakpoints. This
    // function is exported and writes its own marker, so leaving it at the
    // plain form would hand a caller that builds blocks directly the five-minute
    // tier whatever it asked for; the request builder overwrites it afterwards,
    // so both writes must agree.
    last.cache_control = cacheControlFor(ttl)
  }
  return blocks
}

/**
 * Up to two user-tail breakpoints: current and previous. An unmarkable latest
 * block yields none rather than moving the marker to an earlier turn.
 */
function lastCacheableUserBlocks(messages: ReadonlyArray<ClaudeWireEntry>): AnthropicBlock[] {
  let tail = messages.length - 1
  while (tail >= 0 && messages[tail]?.clear_at !== undefined) tail -= 1
  const lastMessage = tail >= 0 ? messages[tail] : undefined
  if (lastMessage === undefined || lastMessage.role !== 'user') return []
  const blocks: AnthropicBlock[] = []
  for (let index = tail; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'user' || message.clear_at !== undefined) continue
    const block = message.content[message.content.length - 1]
    const markable = block !== undefined && CACHE_MARKABLE_BLOCK_TYPES.has(String(block.type))
    if (index === tail && !markable) return []
    if (markable) blocks.push(block)
    if (blocks.length === 2) break
  }
  return blocks
}

/**
 * Mark the FINISHED body so merged messages and full tools are visible. An
 * assistant tail stays unmarked because the next request does not resend it.
 */
function markClaudeCacheBreakpoints(body: Record<string, unknown>, ttl: ClaudeCacheTtl = CLAUDE_DEFAULT_CACHE_TTL): number {
  let marked = 0
  const marker = cacheControlFor(ttl)

  const system = body.system
  if (Array.isArray(system)) {
    for (let index = 0; index < system.length; index += 1) {
      const entry = system[index] as AnthropicBlock | undefined
      if (entry === undefined || !isRecord(entry)) continue
      const isLast = index === system.length - 1
      if (!isLast && !isRecord(entry.cache_control)) continue
      const scope = isRecord(entry.cache_control) && entry.cache_control.scope === 'global' ? 'global' : undefined
      entry.cache_control = { ...marker, ...(scope === undefined ? {} : { scope }) }
      marked += 1
    }
  }

  const messages = body.messages as ClaudeWireEntry[] | undefined
  const userTargets: AnthropicBlock[] = []
  if (Array.isArray(messages)) {
    const targets = lastCacheableUserBlocks(messages)
    for (const target of targets) {
      target.cache_control = { ...marker }
      userTargets.push(target)
      marked += 1
    }
  }

  /** Tool marker only above all system blocks; a global system marker already covers them. */
  const systemHasGlobal = Array.isArray(system) && system.some(
    (block) => isRecord(block) && isRecord(block.cache_control) && block.cache_control.scope === 'global',
  )
  const tools = body.tools
  if (!systemHasGlobal && Array.isArray(tools) && tools.length > 0) {
    /** Mark the last non-deferred tool; deferred declarations are outside the cached prefix. */
    const last = [...tools].reverse().find(
      (entry) => isRecord(entry) && entry['defer_loading'] !== true,
    ) as AnthropicBlock | undefined
    if (last !== undefined) {
      last.cache_control = { ...marker }
      marked += 1
    }
  }

  // Anthropic accepts at most 4 cache_control breakpoints per request; trim the older
  // user-history breakpoint first so static system/tool prefixes and the active tail survive.
  while (marked > 4 && userTargets.length > 1) {
    const oldest = userTargets.pop()
    if (oldest === undefined) break
    delete oldest.cache_control
    marked -= 1
  }

  return marked
}

/** Count markers in the built bytes (tests only), never the marking calls. */
export function countClaudeCacheBreakpoints(body: unknown): number {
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

/** One tool definition in the wire shape. */
function wireTool(tool: { name: string; description?: string; parameters?: unknown; deferLoading?: true }, names: ClaudeToolNames): AnthropicBlock {
  const schema: Record<string, unknown> = isRecord(tool.parameters)
    ? { ...tool.parameters }
    : { type: 'object', properties: {} }
  // A JSON-Schema meta keyword the Messages API neither needs nor accepts as a
  // schema property of its own.
  delete schema.$schema
  return {
    name: claudeWireToolName(tool.name, names),
    description: tool.description ?? '',
    input_schema: schema,
    // A deferred definition stays in the request but out of the system-prompt
    // prefix, which is what lets a tool arrive mid-conversation without the
    // cached prefix changing underneath it.
    ...(tool.deferLoading === true ? { defer_loading: true as const } : {}),
  }
}

/**
 * Placeholder declaration when every tool is deferred: the vendor requires one
 * active declaration for a mid-conversation tool change.
 */
const CLAUDE_TOOL_UPDATE_PLACEHOLDER = {
  name: 'tool_update_placeholder',
  description: 'Reserved. Keeps one tool declaration active so a mid-conversation tool change stays in the history. Never call it.',
  parameters: { type: 'object', properties: {} },
}

/** Whether one message states a tool change this wire can carry. */
function claudeMessageStatesToolChange(message: Message): boolean {
  return Array.isArray(message.content) && message.content.some((block) => isRecord(block)
    && (block.type === 'tool-addition' || block.type === 'tool-removal'))
}

/** Text fallback for a tool change at a position that rejects a system message; declarations stay untouched. */
function claudeToolChangeNote(message: Message): string {
  const added: string[] = []
  const removed: string[] = []
  for (const block of message.content as readonly unknown[]) {
    if (!isRecord(block)) continue
    const name = typeof block.toolName === 'string' ? block.toolName.trim() : ''
    if (name === '') continue
    if (block.type === 'tool-addition') added.push(name)
    else if (block.type === 'tool-removal') removed.push(name)
  }
  const notes: string[] = []
  if (added.length > 0) notes.push(`[The tool(s) ${added.map((name) => `"${name}"`).join(', ')} are now available.]`)
  if (removed.length > 0) {
    notes.push(`[The tool(s) ${removed.map((name) => `"${name}"`).join(', ')} are no longer available. Do not call them again: any call will fail.]`)
  }
  return notes.join('\n')
}

/** Whether any message states a tool change that this wire can carry. */
export function claudeHasToolChanges(options: GenerateOptions): boolean {
  return options.messages.some((message) => message.role === 'developer'
    && Array.isArray(message.content)
    && message.content.some((block) => isRecord(block)
      && (block.type === 'tool-addition' || block.type === 'tool-removal')))
}

/** Read tool-change blocks off the built body so beta headers follow the bytes. */
export function claudeBodyHasToolChanges(payload: Record<string, unknown>): boolean {
  const messages = payload['messages']
  if (!Array.isArray(messages)) return false
  return (messages as Record<string, unknown>[]).some((message) => {
    const content = message['content']
    return Array.isArray(content) && (content as Record<string, unknown>[]).some((block) =>
      block['type'] === 'tool_addition' || block['type'] === 'tool_removal')
  })
}

/** Wire tools; all-deferred plus a history change gets one active placeholder. */
function claudeWireTools(options: GenerateOptions, names: ClaudeToolNames): AnthropicBlock[] {
  const tools = options.tools ?? []
  const needsPlaceholder = tools.length > 0
    && tools.every((tool) => tool.deferLoading === true)
    && claudeHasToolChanges(options)
  const all = needsPlaceholder ? [CLAUDE_TOOL_UPDATE_PLACEHOLDER, ...tools] : tools
  return all.map((tool) => wireTool(tool, names))
}

/**
 * System-role turn: text and images use normal block shapes. Tool results are
 * dropped because the wire documents no tool role inside a system message.
 */
function claudeSystemContent(message: Message, images: ResolvedRequestImages): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  if (!Array.isArray(message.content)) return blocks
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
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') pendingText.push(text)
      continue
    }
    flushText()
    if (block.type === 'image') {
      blocks.push(imageBlockFor(block, images))
    }
    // A tool change stated here keeps the declaration list at the head exactly
    // as the conversation started it: the addition names a declaration already
    // in `tools`, and the removal withdraws it from this point onward without
    // dropping the definition. Both are beta shapes, licensed by the header the
    // request builder derives from this same body.
    if (block.type === 'tool-addition' || block.type === 'tool-removal') {
      const name = typeof block.toolName === 'string' ? block.toolName.trim() : ''
      if (name === '') continue
      blocks.push({
        type: block.type === 'tool-addition' ? 'tool_addition' : 'tool_removal',
        tool: { type: 'tool_reference', name: claudeWireToolName(name) },
      })
    }
  }
  flushText()
  return blocks
}

/** One user-role turn's blocks. */
function claudeUserContent(message: Message, images: ResolvedRequestImages): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  if (!Array.isArray(message.content)) return blocks
  // Harness 0.1.7 shape: the message IS the tool result, and its content is the
  // result blocks rather than a carrier block. The call id lives on the message.
  if (isFlattenedToolMessage(message)) {
    const record = message as unknown as Record<string, unknown>
    const callId = typeof record.toolCallId === 'string' ? record.toolCallId : ''
    blocks.push(toolResultBlockFor(callId, message.content, record.isError === true, images))
    return blocks
  }
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') blocks.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      blocks.push(imageBlockFor(block, images))
      continue
    }
    if (block.type === 'tool-result') {
      blocks.push(toolResultBlock(block, images))
    }
  }
  return blocks
}

/** Whether one message is the flattened 0.1.7 tool result (see isToolResultMessage). */
function isFlattenedToolMessage(message: Message): boolean {
  if ((message as { role?: unknown }).role !== 'tool') return false
  return !message.content.some((block) => isRecord(block) && block.type === 'tool-result')
}

/**
 * Tool results live in user messages on this wire. Keep text-only results as a
 * plain string; use the block-array form only once images are present.
 */
function toolResultBlock(block: Record<string, unknown>, images: ResolvedRequestImages): AnthropicBlock {
  return toolResultBlockFor(
    typeof block.toolCallId === 'string' ? block.toolCallId : '',
    block.content,
    block.isError === true,
    images,
  )
}

/** One tool_result block from a call id, its result blocks, and its outcome. */
function toolResultBlockFor(
  toolUseId: string,
  resultBlocks: unknown,
  isError: boolean,
  images: ResolvedRequestImages,
): AnthropicBlock {
  const rich = toolResultContent(resultBlocks, images)
  return {
    type: 'tool_result',
    tool_use_id: toClaudeToolUseId(toolUseId),
    content: rich ?? toolResultText(resultBlocks),
    ...(isError ? { is_error: true } : {}),
  }
}

function toolResultText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((block) => {
      if (!isRecord(block)) return ''
      if (block.type === 'text' && typeof block.text === 'string') return sanitizeText(block.text)
      if (block.type === 'tool-result') return toolResultText(block.content)
      if (block.type === 'image') {
        const label = attachmentLabel(block)
        return label ? '[image: ' + label + ']' : '[image]'
      }
      return ''
    })
    .join('')
}

/**
 * The block-array form of one tool result, or undefined when it holds no image.
 * Returning undefined is what keeps a text-only result a plain string on the
 * wire.
 */
function toolResultContent(blocks: unknown, images: ResolvedRequestImages): AnthropicBlock[] | undefined {
  if (!Array.isArray(blocks)) return undefined
  const out: AnthropicBlock[] = []
  let hasImage = false
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      // An empty text block is a 400 upstream, inside a tool_result too.
      const text = sanitizeText(block.text)
      if (text !== '') out.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      hasImage = true
      out.push(imageBlockFor(block, images))
      continue
    }
    if (block.type === 'tool-result') {
      const nested = toolResultContent(block.content, images)
      if (nested !== undefined) {
        hasImage = true
        out.push(...nested)
      }
    }
  }
  if (!hasImage) return undefined
  // Lead with text, as the reference does. It must NOT be empty: an image-only
  // result (a screenshot, read_image) must not get `text: ''`, which upstream
  // rejects, failing the turn and every later one that replays it.
  if (out[0]?.type !== 'text') out.unshift({ type: 'text', text: '(see attached image)' })
  return out
}

/** One assistant-role turn's blocks. */
function claudeAssistantContent(message: Message, names: ClaudeToolNames, targetModel?: string): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  if (!Array.isArray(message.content)) return blocks
  for (let index = 0; index < message.content.length; index++) {
    const block = message.content[index] as unknown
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
        id: toClaudeToolUseId(typeof block.id === 'string' && block.id !== '' ? block.id : 'toolu_' + blocks.length),
        name: claudeWireToolName(block.name, names),
        // The wire wants the parsed object, not the JSON string DSH carries.
        input: isRecord(parsed) ? parsed : {},
      })
      continue
    }
    if (block.type === 'reasoning') {
      const replay = replayedThinkingBlock(message, index, block, targetModel)
      if (replay !== undefined) blocks.push(replay)
    }
  }
  return blocks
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

/** Whether one message is a tool result rather than an ordinary user turn. */
function isToolResultMessage(message: Message): boolean {
  // A hand-built one-shot request may carry messages without provenance; a
  // tool-result block in the content is the other signal, and either is enough.
  if (message.source?.kind === 'tool') return true
  if (!Array.isArray(message.content)) return false
  if (message.content.some((block) => isRecord(block) && block.type === 'tool-result')) return true
  // Harness 0.1.7 flattens tool results into role:'tool' with result blocks and the
  // call id on the message. Missing this shape leaves tool_use dangling.
  return (message as { role?: unknown }).role === 'tool'
}

/**
 * Merge same-role turns: DSH can emit consecutive user/tool-result turns while
 * the wire wants one user turn per run; folding in order keeps results first.
 */
function mergeClaudeMessages(entries: ClaudeWireEntry[]): ClaudeWireEntry[] {
  const merged: ClaudeWireEntry[] = []
  for (const entry of entries) {
    if (entry.content.length === 0) continue
    const last = merged[merged.length - 1]
    // System messages never merge: later ones have higher precedence, and merging moves
    // the point where the instruction starts applying.
    if (entry.role !== 'system' && last !== undefined && last.role === entry.role) {
      last.content = [...last.content, ...entry.content]
      continue
    }
    merged.push({ role: entry.role, content: [...entry.content], ...(entry.clear_at !== undefined ? { clear_at: entry.clear_at } : {}) })
  }
  return merged
}

/** Options this builder reads beyond GenerateOptions. */
export interface ClaudeRequestOptions {
  /**
   * `options.maxTokens` is already the final ceiling, thinking included, as the
   * official client's CLAUDE_CODE_MAX_OUTPUT_TOKENS: not widened for a budget.
   */
  maxTokensFinal?: boolean
  /** A ceiling for a caller's own max_tokens, thinking included; it only lowers. */
  maxOutputLimit?: number
  /** Cache breakpoints default on: system tail, last two user tails, last non-deferred tool. */
  cacheControl?: boolean
  /**
   * Cache tier defaults to 5m. 1h needs the extended-cache beta and matches the
   * official CLI while the plan draws on included usage.
   */
  cacheTtl?: ClaudeCacheTtl
  /** First-party context; production passes this on every Messages request. */
  firstParty?: ClaudeFirstPartyRequest
  /** Per-line opt-in; the catalog still decides whether speed is legal. */
  fastMode?: boolean
  /**
   * Tool-name translation to use. Pass the same value to createStreamState so
   * the response side maps back through the identical table.
   */
  toolNames?: ClaudeToolNames
  /** Caller overrides for the thinking budget table. */
  thinkingBudgets?: ThinkingBudgets
  /** Capability table for this build; parameterized so tests can exercise a no-thinking model. */
  catalog?: readonly ClaudeModelEntry[]
}

/**
 * Build the Messages body. Field order is fixed because cch signs the serialized
 * string, so incidental reordering is forbidden. Caching is on unless opted out.
 */
export function buildClaudeRequestBody(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  request: ClaudeRequestOptions = {},
): Record<string, unknown> {
  const names = request.toolNames ?? claudeToolNames(options.tools)
  const effort = options.reasoningEffort === undefined || options.reasoningEffort === null
    ? undefined
    : String(options.reasoningEffort)

  const catalog = request.catalog
  const modelMax = maxOutputTokensFor(options.model, catalog)
  // The ALREADY-RESOLVED cap. Passing options.maxTokens straight through would
  // change which branch of adjustMaxTokensForThinking runs (see the module doc).
  const baseMax = resolveMaxTokens(options)
  const level = thinkingBudgetLevel(effort)
  // The ceiling is inflated to fit the thinking budget ONLY for a request that
  // will actually think: a request that is not thinking must ask for exactly the
  // cap it was given.
  const adjustedMax = request.maxTokensFinal !== true && claudeRequestThinks(options.model, effort, catalog)
    ? adjustMaxTokensForThinking(baseMax, modelMax, level, request.thinkingBudgets).maxTokens
    : baseMax
  // Before the thinking fields are derived, so a budget always fits under it.
  const maxTokens = request.maxOutputLimit === undefined ? adjustedMax : Math.min(adjustedMax, request.maxOutputLimit)
  const { thinking, outputConfig } = claudeThinking(options.model, effort, level, maxTokens, request.thinkingBudgets, catalog)

  const entries: ClaudeWireEntry[] = []
  const wire = messagesForTheWire(options, catalog)
  const turnScoped = claudeTurnScopedIndices(wire, options.model, catalog)
  for (let index = 0; index < wire.length; index += 1) {
    const message = wire[index] as Message
    if (turnScoped.has(index)) {
      const content = claudeTurnScopedContent(message)
      if (content.length > 0) entries.push({ role: 'system', content, clear_at: 'next_user_message' })
      continue
    }
    // Keep a legal mid-conversation system message in place. Folding moves it to the
    // head, invalidating the cache and signed thinking blocks.
    if (message.role === 'system') {
      entries.push({ role: 'system', content: claudeSystemContent(message, images) })
      continue
    }
    // A developer message that states a tool change becomes a system turn: the
    // vendor carries `tool_addition` / `tool_removal` in a `role: "system"`
    // message and nowhere else. Text in the same message rides along, which the
    // vendor also allows explicitly. A developer message WITHOUT a change keeps
    // its old shape (a user turn) so this branch changes nothing else.
    if (message.role === 'developer' && claudeMessageStatesToolChange(message)) {
      // The vendor accepts such a message only directly after a user turn and
      // only when an assistant turn follows or it ends the list; any other
      // position is a 400. When the history does not offer a legal slot, the
      // change is stated as a user-turn note instead: the declarations stay put
      // either way, so the prefix is safe in both shapes.
      const previous = wire[index - 1]
      const next = wire[index + 1]
      const legal = previous !== undefined && wireRoleOf(previous) === 'user'
        && (next === undefined || wireRoleOf(next) === 'assistant')
      if (legal) {
        entries.push({ role: 'system', content: claudeSystemContent(message, images) })
        continue
      }
      const note = claudeToolChangeNote(message)
      if (note !== '') entries.push({ role: 'user', content: [{ type: 'text', text: note }] })
      continue
    }
    if (isToolResultMessage(message)) {
      entries.push({ role: 'user', content: claudeUserContent(message, images) })
      continue
    }
    entries.push({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.role === 'assistant'
        ? claudeAssistantContent(message, names, options.model)
        : claudeUserContent(message, images),
    })
  }

  // A temperature alongside enabled thinking is an upstream error, so it is
  // sent only when the model accepts one AND thinking is not enabled.
  const thinkingEnabled = thinking !== undefined && thinking.type !== 'disabled'
  const temperatureAllowed = claudeModelSupportsTemperature(options.model, catalog) && !thinkingEnabled

  const caching = request.cacheControl !== false
  const cacheTtl = request.cacheTtl ?? CLAUDE_DEFAULT_CACHE_TTL

  const messages = cleanOrphanedToolCalls(mergeClaudeMessages(entries), mergeClaudeMessages)
  if (messages[messages.length - 1]?.role === 'assistant') {
    // Upstream rejects assistant prefill. This wire-only continuation leaves the
    // durable DSH history and the assistant's replay blocks untouched.
    messages.push({ role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] })
  }
  const firstParty = request.firstParty
  const contextEditing = claudeSupportsContextEditing(options.model, catalog)
  const body: Record<string, unknown> = {
    model: options.model,
    messages,
    system: buildClaudeSystemBlocks(options, caching, cacheTtl, firstParty, catalog),
    ...(options.tools !== undefined && options.tools.length > 0
      ? { tools: claudeWireTools(options, names) }
      : {}),
    ...(firstParty === undefined ? {} : {
      metadata: { user_id: claudeCodeMetadataUserId(firstParty.deviceId, firstParty.accountUuid, firstParty.context.sessionUuid) },
    }),
    max_tokens: maxTokens,
    ...(thinking === undefined ? {} : { thinking }),
    ...(thinkingEnabled && contextEditing
      ? { context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] } }
      : {}),
    ...(outputConfig === undefined ? {} : { output_config: outputConfig }),
    ...(request.fastMode === true && claudeFastModeFor(options.model, catalog) !== null ? { speed: 'fast' } : {}),
    ...(temperatureAllowed && options.temperature !== undefined ? { temperature: options.temperature } : {}),
    /** Stop sequences are forwarded; dropping them would silently ignore the caller. */
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop_sequences: [...options.stop] } : {}),
    ...(firstParty === undefined ? {} : { diagnostics: { previous_message_id: null } }),
    stream: true,
  }

  /** Mark after the body is finished: message markers need the merged list and tools need the full array. */
  if (caching) markClaudeCacheBreakpoints(body, cacheTtl)
  return body
}

/** Read block_binding from the built body so the beta header follows the bytes. */
export function claudeBodyBindsThinking(body: Record<string, unknown>): boolean {
  return isRecord(body.thinking) && body.thinking.block_binding !== undefined
}

/** One tool_use block accumulating across input_json_delta fragments. */
interface PendingToolCall {
  /** Index of the DSH block this call occupies. */
  index: number
  /** Wire id, kept beside the DSH-block id so a replay is byte-exact. */
  id: string
  /** The name the CALLER declared, which is what DSH dispatches on. */
  name: string
  /** The name the WIRE carried, which is what a replay must send back. */
  wireName: string
  /** Concatenated partial_json fragments, verbatim. */
  arguments: string
}

/** One text block currently receiving deltas. */
interface OpenTextBlock {
  index: number
  text: string
}

/** Open thinking block: stream text immediately, accumulate signature/data for replay. */
interface PendingThinking {
  index: number
  kind: 'thinking' | 'redacted_thinking'
  text: string
  signature: string
  data: string
}

/** Accumulated state of one Anthropic SSE stream. */
export interface ClaudeStreamState {
  /** Model id that produced the stream, stored in replayState to prevent cross-model signature replay. */
  model?: string
  /** Emitted blocks by DSH index; a slot exists from the moment its block opens. */
  blocks: ContentBlock[]
  /** Anthropic content index -> the DSH index of the open text block. */
  openText: Map<number, OpenTextBlock>
  /** Anthropic content index -> the accumulating tool call. */
  toolCalls: Map<number, PendingToolCall>
  /** Anthropic content index -> an open thinking block. */
  pending: Map<number, PendingThinking>
  /**
   * Replay slot is null, never undefined, when there is no verbatim wire block:
   * undefined is not lossless JSON and would fail the whole turn.
   */
  replayBlocks: (Record<string, unknown> | null)[]
  /** Tool-name translation the response side maps back through. */
  toolNames: ClaudeToolNames | undefined
  sawMessageStart: boolean
  sawMessageStop: boolean
  hasContent: boolean
  hasToolCall: boolean
  /** Anthropic stop_reason, verbatim. */
  finishReason: string | null
  /** `stop_details.explanation` from the final message_delta, when stated. */
  stopExplanation?: string
  /** In-band error object; the adapter uses it to decide whether retry is still safe. */
  streamError?: Record<string, unknown>
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Estimate from the streamed (possibly summarized) thinking text. */
  reasoningTokens: number
  /** Server-reported thinking tokens outrank the estimate; summarized text understates raw reasoning. */
  reportedReasoningTokens: number | undefined
  speed?: 'standard' | 'fast'
  serviceTier?: string
  inferenceGeo?: string
  sawUsage: boolean
  finished: boolean
}

/** Fresh stream state; pass the request's tool-name table so response names map back. */
export function createStreamState(toolNames?: ClaudeToolNames, model?: string): ClaudeStreamState {
  return {
    ...(model !== undefined && model.trim() !== '' ? { model: model.trim() } : {}),
    blocks: [],
    openText: new Map(),
    toolCalls: new Map(),
    pending: new Map(),
    replayBlocks: [],
    toolNames,
    sawMessageStart: false,
    sawMessageStop: false,
    hasContent: false,
    hasToolCall: false,
    finishReason: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    reportedReasoningTokens: undefined,
    sawUsage: false,
    finished: false,
  }
}

/** Estimate thinking tokens (~4 chars/token); the wire reports only aggregate output. */
function estimateReasoningTokens(text: string): number {
  if (text === '') return 0
  return Math.ceil(text.length / 4)
}

function closeTextBlock(state: ClaudeStreamState, contentIndex: number): StreamChunk[] {
  const open = state.openText.get(contentIndex)
  if (open === undefined) return []
  state.openText.delete(contentIndex)
  const block: ContentBlock = { type: 'text', text: open.text }
  state.blocks[open.index] = block
  /** Text was already streamed; null (not undefined) keeps replayState lossless. */
  state.replayBlocks[open.index] = null
  state.hasContent = true
  return [{ type: 'block-end', index: open.index, block }]
}

function openTextAt(state: ClaudeStreamState, contentIndex: number): { chunks: StreamChunk[]; block: OpenTextBlock } {
  const existing = state.openText.get(contentIndex)
  if (existing !== undefined) return { chunks: [], block: existing }
  const index = state.blocks.length
  state.blocks.push({ type: 'text', text: '' })
  const block: OpenTextBlock = { index, text: '' }
  state.openText.set(contentIndex, block)
  return { chunks: [{ type: 'block-start', index, blockType: 'text' }], block }
}

/**
 * Concatenate tool fragments, then parse once. On failure carry the raw text so
 * DSH produces a visible tool error instead of silently calling with {}.
 */
function closeToolCall(state: ClaudeStreamState, contentIndex: number): StreamChunk[] {
  const pending = state.toolCalls.get(contentIndex)
  if (pending === undefined) return []
  state.toolCalls.delete(contentIndex)
  const parsed = safeJsonParse(pending.arguments)
  /** Replay the parsed object but expose the raw argument bytes the model produced. */
  const block: ContentBlock = {
    type: 'tool-call',
    id: toToolCallId(pending.id),
    name: pending.name,
    arguments: pending.arguments === '' ? '{}' : pending.arguments,
  }
  state.blocks[pending.index] = block
  /**
   * Replay the original wire id/name, since caller spellings can change later.
   * jsonSafeValue strips -0/Infinity values that would break lossless JSON.
   */
  state.replayBlocks[pending.index] = {
    type: 'tool_use',
    id: pending.id,
    name: pending.wireName,
    input: jsonSafeValue(parsed) ?? {},
  }
  state.hasToolCall = true
  state.hasContent = true
  return [{ type: 'block-end', index: pending.index, block }]
}

/**
 * Close thinking: text was streamed already; only replay waits for the signature.
 * Unsigned blocks are shown but dropped on the next request.
 */
function closeThinkingBlock(state: ClaudeStreamState, contentIndex: number): StreamChunk[] {
  const pending = state.pending.get(contentIndex)
  if (pending === undefined) return []
  state.pending.delete(contentIndex)
  const text = pending.kind === 'thinking' ? pending.text : ''
  const block: ContentBlock = { type: 'reasoning', text }
  state.blocks[pending.index] = block
  state.replayBlocks[pending.index] = pending.kind === 'redacted_thinking'
    ? {
        type: 'redacted_thinking',
        data: pending.data,
        ...(pending.signature === '' ? {} : { signature: pending.signature }),
      }
    : {
        type: 'thinking',
        thinking: pending.text,
        ...(pending.signature === '' ? {} : { signature: pending.signature }),
      }
  state.reasoningTokens += estimateReasoningTokens(text)
  return [{ type: 'block-end', index: pending.index, block }]
}

/**
 * Stream thinking text immediately so TTFT/TPS and the UI include the thinking
 * phase; only the replay entry waits for the signature.
 */
function openThinkingBlock(
  state: ClaudeStreamState,
  contentIndex: number,
  block: Record<string, unknown>,
  kind: PendingThinking['kind'],
): StreamChunk[] {
  const index = state.blocks.length
  state.blocks.push({ type: 'reasoning', text: '' })
  const seed = kind === 'thinking' ? asString(block.thinking) ?? '' : ''
  state.pending.set(contentIndex, {
    index,
    kind,
    text: seed,
    signature: asString(block.signature) ?? '',
    data: asString(block.data) ?? '',
  })
  const out: StreamChunk[] = [{ type: 'block-start', index, blockType: 'reasoning' }]
  if (seed !== '') out.push({ type: 'reasoning-delta', index, text: seed })
  return out
}

/** Flush every still-open block, in DSH index order. */
function flushOpenBlocks(state: ClaudeStreamState): StreamChunk[] {
  const closers: Array<{ index: number; close: () => StreamChunk[] }> = []
  for (const [contentIndex, open] of state.openText) {
    closers.push({ index: open.index, close: () => closeTextBlock(state, contentIndex) })
  }
  for (const [contentIndex, pending] of state.toolCalls) {
    closers.push({ index: pending.index, close: () => closeToolCall(state, contentIndex) })
  }
  for (const [contentIndex, pending] of state.pending) {
    closers.push({ index: pending.index, close: () => closeThinkingBlock(state, contentIndex) })
  }
  closers.sort((left, right) => left.index - right.index)
  const out: StreamChunk[] = []
  for (const closer of closers) out.push(...closer.close())
  return out
}

/**
 * Keep usage counters disjoint: input excludes cache reads/writes. Summing them
 * would double-count cached turns.
 */
export type ClaudeTokenUsage = TokenUsage & {
  speed?: 'standard' | 'fast'
  service_tier?: string
  inference_geo?: string
}

function tokenUsage(state: ClaudeStreamState): ClaudeTokenUsage {
  // Capped at outputTokens: reasoning is a subset of output, and DSH discards a
  // usage record whose reasoning count exceeds its output count.
  const reasoningTokens = Math.min(state.reportedReasoningTokens ?? state.reasoningTokens, state.outputTokens)
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    ...(state.cacheReadTokens > 0 ? { cacheReadTokens: state.cacheReadTokens } : {}),
    ...(state.cacheWriteTokens > 0 ? { cacheWriteTokens: state.cacheWriteTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(state.speed === undefined ? {} : { speed: state.speed }),
    ...(state.serviceTier === undefined ? {} : { service_tier: state.serviceTier }),
    ...(state.inferenceGeo === undefined ? {} : { inference_geo: state.inferenceGeo }),
  }
}

function finishReasonFor(state: ClaudeStreamState): FinishReason {
  const reason = state.finishReason ?? ''
  // A refusal is not an answer: reported as a clean stop it ended the turn as
  // if it had succeeded, and reported beside a tool_use it RAN the refused
  // turn's tool calls. It outranks everything below. Same verdict as the
  // reference, which maps refusal and sensitive to an error.
  if (reason === 'refusal' || reason === 'sensitive') {
    return {
      kind: 'error',
      failure: {
        message: state.stopExplanation ?? 'Claude declined to respond (stop_reason: ' + reason + ').',
        code: 'PROVIDER_ERROR',
      },
    }
  }
  // max-tokens outranks tool-calls on purpose: the assembler drops tool calls
  // from a truncated response, and it can only do that if it is told. The
  // vendor documents model_context_window_exceeded as "treat the response as
  // truncated", so it is the same verdict rather than a clean stop.
  // Schema enforcement failed arrives with HTTP 200 and unfinished/partial output (possibly beside an
  // unclosed tool_use). Report an error so partial tool calls never execute and no invalid JSON is accepted.
  if (reason === 'schema_enforcement_failed') {
    return {
      kind: 'error',
      failure: {
        message: state.stopExplanation ?? 'Claude response stopped because schema enforcement failed (stop_reason: schema_enforcement_failed).',
        code: 'PROVIDER_ERROR',
      },
    }
  }
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return { kind: 'max-tokens' }
  if (state.hasToolCall || reason === 'tool_use') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

/** Flush open blocks, emit usage and finish. Idempotent; assertStreamComplete judges completeness separately. */
export function closeStream(state: ClaudeStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  if (state.finishReason === 'schema_enforcement_failed') {
    // Never run or replay an unclosed tool call from a schema-failed response.
    for (const open of state.toolCalls.values()) state.replayBlocks[open.index] = null
    state.toolCalls.clear()
  }
  const out = flushOpenBlocks(state)
  if (state.sawUsage) out.push({ type: 'usage', usage: tokenUsage(state) })
  out.push({
    type: 'finish',
    reason: finishReasonFor(state),
    replayState: {
      response: {
        provider: PROVIDER_ID,
        ...(state.model === undefined ? {} : { model: state.model }),
      },
      // jsonSafeValue also runs on flush, so one bad slot costs a replay entry, not the
      // turn. null means no wire block; Array.from converts holes into real nulls.
      blocks: Array.from(state.replayBlocks, (block) => jsonSafeValue(block) ?? null),
    },
  })
  return out
}

/**
 * A stream without message_stop is severed, not complete; flushing it as a clean
 * stop would report an unfinished answer as successful.
 */
export function assertStreamComplete(state: ClaudeStreamState): void {
  if (!state.sawMessageStop) {
    throw new LlmError('Claude stream ended before its terminal event', 'PROVIDER_ERROR')
  }
}

function applyUsage(state: ClaudeStreamState, usage: Record<string, unknown>, cumulativeOutput: boolean): void {
  state.sawUsage = true
  if (usage.speed === 'standard' || usage.speed === 'fast') state.speed = usage.speed
  const serviceTier = asString(usage.service_tier)
  if (serviceTier !== undefined && serviceTier !== '') state.serviceTier = serviceTier
  const inferenceGeo = asString(usage.inference_geo)
  if (inferenceGeo !== undefined && inferenceGeo !== '') state.inferenceGeo = inferenceGeo
  if (usage.input_tokens !== undefined) state.inputTokens = numberOr(usage.input_tokens, state.inputTokens)
  if (usage.cache_creation_input_tokens !== undefined) {
    state.cacheWriteTokens = numberOr(usage.cache_creation_input_tokens, state.cacheWriteTokens)
  }
  if (usage.cache_read_input_tokens !== undefined) {
    state.cacheReadTokens = numberOr(usage.cache_read_input_tokens, state.cacheReadTokens)
  }
  if (usage.output_tokens !== undefined) {
    // message_delta reports a CUMULATIVE count, so it REPLACES rather than adds.
    // Adding it is the bug that inflates a long answer's output tokens into a
    // quadratic number nothing downstream can untangle.
    state.outputTokens = cumulativeOutput
      ? numberOr(usage.output_tokens, state.outputTokens)
      : state.outputTokens + numberOr(usage.output_tokens, 0)
  }
  // Stated only on the final message_delta when streaming.
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined
  if (details !== undefined && details.thinking_tokens !== undefined) {
    state.reportedReasoningTokens = numberOr(details.thinking_tokens, state.reportedReasoningTokens ?? 0)
  }
}

/**
 * Feed one SSE line into stream state. Unknown events are ignored; an `error` event
 * throws because the reply is over and must not be flushed as a clean stop.
 */
export function processStreamLine(line: string, state: ClaudeStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished || trimmed === '') return []
  // SSE comment (a keep-alive) and the event-name line: neither carries JSON.
  if (trimmed.startsWith(':')) return []
  if (trimmed.startsWith('event:')) return []
  if (!trimmed.startsWith('data:')) return []
  const payload = trimmed.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return []

  const event = safeJsonParse(payload)
  if (!isRecord(event)) return []
  const type = asString(event.type)
  const out: StreamChunk[] = []

  if (type === 'message_start') {
    state.sawMessageStart = true
    const message = isRecord(event.message) ? event.message : undefined
    const usage = message !== undefined && isRecord(message.usage) ? message.usage : undefined
    // message_start states an input-side count and a placeholder output count,
    // so the input side is applied and the output side is not treated as
    // cumulative here.
    if (usage !== undefined) applyUsage(state, usage, false)
    const stop = message === undefined ? undefined : asString(message.stop_reason)
    if (stop !== undefined && stop !== '') state.finishReason = stop
    return out
  }

  if (type === 'content_block_start') {
    const contentIndex = numberOr(event.index, -1)
    const block = isRecord(event.content_block) ? event.content_block : {}
    const blockType = asString(block.type)

    if (blockType === 'tool_use') {
      const index = state.blocks.length
      const id = asString(block.id) ?? 'toolu_' + String(index)
      const name = claudeOriginalToolName(asString(block.name) ?? '', state.toolNames)
      // A start block may already carry a complete (or partial) input object.
      // Seeding from it is what keeps a stream whose input never arrives as
      // fragments from assembling '{}'. An EMPTY object seeds nothing: '{}' plus
      // the fragments would be two concatenated JSON documents.
      const seedInput = isRecord(block.input) && Object.keys(block.input).length > 0 ? JSON.stringify(block.input) : ''
      const wireName = asString(block.name) ?? ''
      const pending: PendingToolCall = { index, id, name, wireName, arguments: seedInput }
      state.toolCalls.set(contentIndex, pending)
      state.blocks.push({ type: 'tool-call', id: toToolCallId(id), name, arguments: seedInput })
      // Reserved until content_block_stop fills it in (see closeToolCall). It
      // must still be a JSON value: DSH rejects the whole finish chunk over one
      // undefined slot. See ClaudeStreamState.replayBlocks.
      state.replayBlocks[index] = null
      out.push({ type: 'block-start', index, blockType: 'tool-call' })
      out.push({ type: 'tool-call-delta', index, id: toToolCallId(id), name, argumentsDelta: seedInput })
      return out
    }

    if (blockType === 'thinking' || blockType === 'redacted_thinking') {
      // Never two thinking blocks on one index, but a repeated start would
      // otherwise double-allocate a DSH block that nothing ever closes.
      out.push(...closeThinkingBlock(state, contentIndex))
      out.push(...openThinkingBlock(state, contentIndex, block, blockType))
      return out
    }

    // Text, and any block type this build does not know, opens a text block:
    // an unknown block's deltas would otherwise be dropped silently, and the
    // delta handler below decides what they actually are.
    out.push(...openTextAt(state, contentIndex).chunks)
    return out
  }

  if (type === 'content_block_delta') {
    const contentIndex = numberOr(event.index, -1)
    const delta = isRecord(event.delta) ? event.delta : {}
    const deltaType = asString(delta.type)

    if (deltaType === 'input_json_delta') {
      const pending = state.toolCalls.get(contentIndex)
      const partial = asString(delta.partial_json) ?? ''
      if (pending !== undefined && partial !== '') {
        // CONCATENATED verbatim; the assembled string is parsed once, at stop.
        pending.arguments += partial
        out.push({
          type: 'tool-call-delta',
          index: pending.index,
          id: toToolCallId(pending.id),
          name: pending.name,
          argumentsDelta: partial,
        })
      }
      return out
    }

    if (deltaType === 'signature_delta') {
      const pending = state.pending.get(contentIndex)
      const signature = asString(delta.signature) ?? ''
      if (pending !== undefined && signature !== '') pending.signature += signature
      return out
    }

    if (deltaType === 'thinking_delta') {
      const pending = state.pending.get(contentIndex)
      const text = sanitizeText(asString(delta.thinking) ?? '')
      if (pending === undefined || pending.kind !== 'thinking' || text === '') return out
      pending.text += text
      out.push({ type: 'reasoning-delta', index: pending.index, text })
      return out
    }

    // text_delta, and anything else shaped like one. A text delta can arrive
    // without its content_block_start (a delta-only proxy), and the block it
    // belongs to is opened lazily here rather than dropped.
    const text = asString(delta.text) ?? ''
    if (text === '') return out
    const opened = openTextAt(state, contentIndex)
    out.push(...opened.chunks)
    opened.block.text += sanitizeText(text)
    state.hasContent = true
    out.push({ type: 'text-delta', index: opened.block.index, text: sanitizeText(text) })
    return out
  }

  if (type === 'content_block_stop') {
    const contentIndex = numberOr(event.index, -1)
    if (state.toolCalls.has(contentIndex)) return closeToolCall(state, contentIndex)
    if (state.pending.has(contentIndex)) return closeThinkingBlock(state, contentIndex)
    return closeTextBlock(state, contentIndex)
  }

  if (type === 'message_delta') {
    const delta = isRecord(event.delta) ? event.delta : undefined
    const stop = delta === undefined ? undefined : asString(delta.stop_reason)
    if (stop !== undefined && stop !== '') state.finishReason = stop
    const details = delta !== undefined && isRecord(delta.stop_details) ? delta.stop_details : undefined
    const explanation = details === undefined ? undefined : asString(details.explanation)
    if (explanation !== undefined && explanation !== '') state.stopExplanation = explanation
    const usage = isRecord(event.usage) ? event.usage : undefined
    // Cumulative output count, and the only place the final input-side numbers
    // are restated.
    if (usage !== undefined) applyUsage(state, usage, true)
    return out
  }

  if (type === 'message_stop') {
    state.sawMessageStop = true
    return closeStream(state)
  }

  if (type === 'error') {
    const error = isRecord(event.error) ? event.error : {}
    const message = asString(error.message) ?? 'unknown error'
    const kind = asString(error.type)
    // Typed PROVIDER_ERROR here because output may already have reached the
    // caller; the adapter, which knows, reclassifies a transient one from this.
    state.streamError = error
    throw new LlmError(
      'Claude stream error' + (kind === undefined ? '' : ' (' + kind + ')') + ': ' + message,
      isContextOverflow(error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR',
    )
  }

  // ping, and every event type a newer beta may add.
  return out
}
