/**
 * Image resolution, byte budgeting and data-URL handling shared by inline-image
 * routes. The budget belongs to the deployment, and the notable policy is SCALE,
 * not drop.
 */

import { createHash } from 'node:crypto'
import { asString, isRecord } from './json-utils.ts'
import type { ContentBlock, GenerateOptions } from "./llm-compat.ts"
import type { AttachmentStore, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment"

const MAX_TOOL_RESULT_DEPTH = 64

/** Structural, not instanceof: DSH's LlmError is not an Error subclass. */
function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  if (typeof error !== "object" || error === null) return false
  const name = (error as { name?: unknown }).name
  return name === "AbortError"
}
/** The seam supplies verified bytes and a downscaled request version; a rejected version is handled as unreadable. */
export type AttachmentImageReader = Pick<AttachmentStore, 'readImage' | 'readImageRequest'>

/** Older harness generations can omit request-version projection; resolution then falls back to stored bytes. */
export type AttachmentImageSource = Pick<AttachmentStore, 'readImage'> & Partial<Pick<AttachmentStore, 'readImageRequest'>>

export type ResolvedRequestImage =
  | { readonly kind: 'inline'; readonly mediaType: string; readonly data: string }
  | { readonly kind: 'unavailable' }

export type ResolvedRequestImages = ReadonlyMap<string, ResolvedRequestImage>

export const NO_RESOLVED_IMAGES: ResolvedRequestImages = new Map()

/**
 * Kimi rejects bodies over 2 MB; image bytes share that with text, tools and the
 * system prompt, so the bound is the smaller documented limit.
 */
export const MAX_REQUEST_IMAGE_BYTES = 1_500_000

export const MAX_MESSAGE_BODY_BYTES = 2_097_152

/**
 * Video needs a larger ceiling than text+images; raise it only for requests that
 * actually attach video, keeping the tight guard elsewhere.
 */
export const MAX_VIDEO_MESSAGE_BODY_BYTES = 64 * 1024 * 1024

/** Leaves room for JSON, tools and text; oldest clips are dropped first. */
export const MAX_REQUEST_VIDEO_BYTES = 48 * 1024 * 1024

const OMITTED_IMAGE_TEXT =
  '[image omitted to keep the request within its size limit; older images are omitted first. '
  + 'If this image is still needed, read its file again when a path is available; otherwise ask the user to attach it again.]'

const STICKY_OMITTED_IMAGE_TEXT =
  '[image omitted to keep the request within its size limit. '
  + 'The same image will stay omitted in this conversation. If it is needed, use a smaller or cropped copy.]'

export const SUPPORTED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function attachmentOf(block: Record<string, unknown>): ImageAttachmentRef | undefined {
  const attachment = block.attachment
  if (!isRecord(attachment)) return undefined
  return typeof attachment.attachmentId === 'string' ? attachment as unknown as ImageAttachmentRef : undefined
}

export function attachmentLabel(block: Record<string, unknown>): string | undefined {
  const attachment = isRecord(block.attachment) ? block.attachment : undefined
  return asString(attachment?.name) || asString(attachment?.attachmentId)
}

/**
 * Flatten every image block in user content and nested tool results (bounded depth).
 * Protocol mappers use the same view as the byte budget so tool-produced pixels can
 * never be measured as payload yet silently disappear from the wire body.
 */
export function collectRequestImageBlocks(content: unknown, depth = 0): Array<Record<string, unknown>> {
  if (!Array.isArray(content) || depth >= MAX_TOOL_RESULT_DEPTH) return []
  const out: Array<Record<string, unknown>> = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') out.push(block)
    else if (block.type === 'tool-result') out.push(...collectRequestImageBlocks(block.content, depth + 1))
  }
  return out
}

function collectImageRefs(content: unknown, refs: Map<string, ImageAttachmentRef>, depth = 0): void {
  if (!Array.isArray(content) || depth >= MAX_TOOL_RESULT_DEPTH) return
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') {
      const attachment = attachmentOf(block)
      if (attachment) refs.set(attachment.attachmentId, attachment)
      continue
    }
    // Tool results nest content; stopping at the top made tool-produced images
    // unresolvable before they reached the wire.
    if (block.type === 'tool-result') collectImageRefs(block.content, refs, depth + 1)
  }
}

function base64Length(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0
  return Math.ceil(bytes / 3) * 4
}

/**
 * Measure what is SENT, not what is stored: oversized images are downscaled to a
 * request version, so stored bytes over-count and would drop an image that fits.
 * Without a resolved map, stored size is the fallback.
 */
function rawInlineDataOf(block: Record<string, unknown>): string | undefined {
  let data = asString(block.data) || asString(block.base64)
  const source = isRecord(block.source) ? block.source : undefined
  if (!data && source) data = asString(source.data) || asString(source.base64)
  return data
}

/** Zero-copy start offset of base64 payload in a `data:<mime>[;param]*;base64,<payload>` URL, or 0 for raw base64. */
function dataUrlBase64Offset(data: string): number {
  if (!data.startsWith('data:')) return 0
  const comma = data.indexOf(',', 5)
  if (comma < 13) return 0
  const header = data.slice(5, comma)
  const lower = header.toLowerCase()
  if (!lower.endsWith(';base64')) return 0
  const mimeEnd = lower.indexOf(';')
  return mimeEnd > 0 ? comma + 1 : 0
}

const INLINE_HASH_CACHE = new WeakMap<object, { readonly raw: string; readonly key: string }>()

function inlinePayloadLengthOf(block: Record<string, unknown>): number | undefined {
  const data = rawInlineDataOf(block)
  if (data === undefined || data === '') return undefined
  const len = data.length - dataUrlBase64Offset(data)
  return len === 0 ? undefined : len
}

function requestImagePayloadLength(
  block: Record<string, unknown>,
  images?: ResolvedRequestImages,
): number | undefined {
  const inlineLen = inlinePayloadLengthOf(block)
  if (inlineLen !== undefined) return inlineLen

  const attachment = attachmentOf(block)
  if (!attachment) return undefined
  if (images === undefined) return base64Length(attachment.bytes)
  const resolved = images.get(attachment.attachmentId)
  // An `unavailable` image becomes text, so it carries no image payload to count.
  return resolved?.kind === 'inline' ? resolved.data.length : undefined
}

/** Recurse into tool results: a read_image result or screenshot reaches the wire. */
function collectRequestImagePayloads(
  content: unknown,
  images: ResolvedRequestImages | undefined,
  lengths: number[],
  depth = 0,
): void {
  if (!Array.isArray(content) || depth >= MAX_TOOL_RESULT_DEPTH) return
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') {
      const bytes = requestImagePayloadLength(block, images)
      if (bytes !== undefined) lengths.push(bytes)
      continue
    }
    if (block.type === 'tool-result') collectRequestImagePayloads(block.content, images, lengths, depth + 1)
  }
}

/** Base64 payload per occurrence, in request order, so index N is the Nth oldest. */
export function requestImagePayloadLengths(
  options: GenerateOptions,
  images?: ResolvedRequestImages,
): number[] {
  const lengths: number[] = []
  for (const message of options.messages) collectRequestImagePayloads(message.content, images, lengths)
  return lengths
}

export function imagesToOffloadCount(lengths: readonly number[], maxBytes: number): number {
  const excess = lengths.reduce((sum, bytes) => sum + bytes, 0) - maxBytes
  if (excess <= 0) return 0
  let freed = 0
  let omitted = 0
  for (const bytes of lengths) {
    if (freed >= excess) break
    freed += bytes
    omitted += 1
  }
  return omitted
}

/**
 * Replace the oldest occurrences, recursing into tool results. The same
 * resolution must be used as the measurement; `unavailable` images free no bytes,
 * so counting them would shift every later index and under-drop.
 */
export function replaceOldestRequestImages(
  options: GenerateOptions,
  count: number,
  images?: ResolvedRequestImages,
): GenerateOptions {
  if (count <= 0) return options
  const remaining = { count }
  const replaceIn = (content: unknown, depth = 0): { content: unknown; replaced: boolean } => {
    if (!Array.isArray(content) || remaining.count === 0 || depth >= MAX_TOOL_RESULT_DEPTH) return { content, replaced: false }
    let replaced = false
    const next = content.map((block) => {
      if (remaining.count === 0 || !isRecord(block)) return block
      if (block.type === 'image') {
        if (requestImagePayloadLength(block, images) === undefined) return block
        remaining.count -= 1
        replaced = true
        return { type: 'text', text: OMITTED_IMAGE_TEXT } as ContentBlock
      }
      if (block.type === 'tool-result' && Array.isArray(block.content)) {
        const inner = replaceIn(block.content, depth + 1)
        if (!inner.replaced) return block
        replaced = true
        return { ...block, content: inner.content }
      }
      return block
    })
    return { content: next, replaced }
  }

  let changed = false
  const messages = options.messages.map((message) => {
    const result = replaceIn(message.content)
    if (!result.replaced) return message
    changed = true
    return { ...message, content: result.content } as typeof message
  })
  return changed ? { ...options, messages } : options
}

/**
 * Screen on the long edge, not encoded size: dimensions are stable across turns,
 * so the same image gets the same target and the cached prefix survives.
 */
export const REQUEST_IMAGE_MAX_EDGE = 1024

/**
 * 256 KiB raw (~350 KiB base64) lets four images fit the shared 1.5 MB budget.
 * A per-image ceiling keeps the transform identical in later turns.
 */
const REQUEST_IMAGE_VERSION_MAX_BYTES = 256 * 1024

/** Target shape accepted across harness generations: new fields plus older `maxBytes`/`maxPixels`. */
export interface CompatImageRequestTarget {
  width: number
  height: number
  maxImageBytes: number
  imageTargetBytes: number
  maxBytes: number
  maxPixels?: number
}

/** Optional model-side caps applied on top of the long-edge target. */
export interface ImageTargetLimit {
  /** Maximum pixel area (width * height) of the derived request version. */
  readonly maxPixels?: number
  /** Square patch size used with `maxPatches`; both are ignored unless both are positive integers. */
  readonly patchSize?: number
  readonly maxPatches?: number
}

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function targetFitsLimit(width: number, height: number, limit: ImageTargetLimit): boolean {
  const maxPixels = positiveInteger(limit.maxPixels)
  if (maxPixels !== undefined && width * height > maxPixels) return false
  const patchSize = positiveInteger(limit.patchSize)
  const maxPatches = positiveInteger(limit.maxPatches)
  if (patchSize !== undefined && maxPatches !== undefined) {
    if (Math.ceil(width / patchSize) * Math.ceil(height / patchSize) > maxPatches) return false
  }
  return true
}

/** Largest aspect-preserving integer size inside the edge and the optional model-side caps. */
function limitedTargetSize(width: number, height: number, edge: number, limit: ImageTargetLimit): { width: number; height: number } {
  const safeEdge = Math.max(1, Math.floor(edge))
  const at = (scale: number): { width: number; height: number } => ({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  })
  const fits = (scale: number): boolean => {
    const size = at(scale)
    return Math.max(size.width, size.height) <= safeEdge && targetFitsLimit(size.width, size.height, limit)
  }
  if (fits(1)) return { width, height }
  let low = 0
  let high = 1
  for (let step = 0; step < 48; step += 1) {
    const mid = (low + high) / 2
    if (fits(mid)) low = mid
    else high = mid
  }
  return at(low)
}

/** Undefined when the image fits; no dimensions means send as stored. */
export function requestImageTarget(
  ref: ImageAttachmentRef,
  edge: number = REQUEST_IMAGE_MAX_EDGE,
  limit?: ImageTargetLimit,
): (CompatImageRequestTarget & { maxPixels: number }) | undefined {
  const { width, height } = ref
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined
  if (!Number.isFinite(edge) || edge < 1) return undefined
  const safeEdge = Math.floor(edge)
  const byteLimits = {
    maxBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
    maxImageBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
    imageTargetBytes: REQUEST_IMAGE_VERSION_MAX_BYTES,
  }
  if (limit !== undefined) {
    const size = limitedTargetSize(width, height, safeEdge, limit)
    if (size.width >= width && size.height >= height) return undefined
    return { width: size.width, height: size.height, maxPixels: size.width * size.height, ...byteLimits }
  }
  if (Math.max(width, height) <= safeEdge) return undefined
  const maxPixels = Math.max(1, Math.floor(safeEdge * safeEdge * (Math.min(width, height) / Math.max(width, height))))
  return width >= height
    ? { width: safeEdge, height: Math.max(1, Math.round(safeEdge * height / width)), maxPixels, ...byteLimits }
    : { width: Math.max(1, Math.round(safeEdge * width / height)), height: safeEdge, maxPixels, ...byteLimits }
}

/** Byte-bounded target for one image that cannot fit the request by itself. */
export function requestImageByteTarget(
  ref: ImageAttachmentRef,
  budgetBytes: number,
  edge: number = REQUEST_IMAGE_MAX_EDGE,
  limit?: ImageTargetLimit,
): (CompatImageRequestTarget & { maxPixels: number }) | undefined {
  const { width, height } = ref
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined
  if (!Number.isFinite(edge) || edge < 1 || !Number.isFinite(budgetBytes) || budgetBytes <= 0) return undefined
  const safeEdge = Math.floor(edge)
  const size = limit === undefined
    ? (() => {
        const scale = Math.min(1, safeEdge / Math.max(width, height))
        return {
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
        }
      })()
    : limitedTargetSize(width, height, safeEdge, limit)
  // Raw bytes whose base64 payload takes about half the request budget.
  const bytes = Math.max(1, Math.floor(budgetBytes * 3 / 8))
  if (!Number.isSafeInteger(bytes)) return undefined
  return {
    width: size.width,
    height: size.height,
    maxPixels: size.width * size.height,
    maxBytes: bytes,
    maxImageBytes: bytes,
    imageTargetBytes: bytes,
  }
}

/** Preserve the dimension policy; add byte reduction only when one stored image cannot fit alone. */
export function requestImageTargetWithinBudget(
  ref: ImageAttachmentRef,
  budgetBytes: number,
  edge: number = REQUEST_IMAGE_MAX_EDGE,
  limit?: ImageTargetLimit,
): CompatImageRequestTarget | undefined {
  const dimensions = requestImageTarget(ref, edge, limit)
  if (dimensions !== undefined) return dimensions
  return base64Length(ref.bytes) <= budgetBytes ? undefined : requestImageByteTarget(ref, budgetBytes, edge, limit)
}

export function requestImageTargetOrOriginal(
  ref: ImageAttachmentRef,
  edge: number = REQUEST_IMAGE_MAX_EDGE,
  budgetBytes?: number,
  limit?: ImageTargetLimit,
): CompatImageRequestTarget {
  const target = budgetBytes === undefined
    ? requestImageTarget(ref, edge, limit)
    : requestImageTargetWithinBudget(ref, budgetBytes, edge, limit)
  return target ?? {
    width: ref.width,
    height: ref.height,
    maxBytes: ref.bytes,
    maxImageBytes: ref.bytes,
    imageTargetBytes: ref.bytes,
  }
}

/**
 * Drop oldest images past `maxBytes`, leaving history untouched. The budget is a
 * parameter because it belongs to the gateway; the default preserves Kimi sites.
 */
export function offloadOldestRequestImages(
  options: GenerateOptions,
  maxBytes: number = MAX_REQUEST_IMAGE_BYTES,
  images?: ResolvedRequestImages,
): GenerateOptions {
  const lengths = requestImagePayloadLengths(options, images)
  // The replacement must use the same resolution, or index N stops naming the Nth
  // measured occurrence.
  return replaceOldestRequestImages(options, imagesToOffloadCount(lengths, maxBytes), images)
}

/**
 * Stable identity by attachment id or payload bytes, so the same picture is
 * remembered across turns. Unavailable images have no identity: they are text.
 */
export function requestImageKey(
  block: Record<string, unknown>,
  images?: ResolvedRequestImages,
): string | undefined {
  if (requestImagePayloadLength(block, images) === undefined) return undefined
  const attachment = attachmentOf(block)
  if (attachment !== undefined) return `attachment:${attachment.attachmentId}`
  const raw = rawInlineDataOf(block)
  if (raw === undefined || raw === '') return undefined
  const cached = INLINE_HASH_CACHE.get(block)
  if (cached !== undefined && cached.raw === raw) return cached.key
  const offset = dataUrlBase64Offset(raw)
  if (offset >= raw.length) return undefined
  const data = offset === 0 ? raw : raw.slice(offset)
  const key = `inline:${createHash('sha256').update(data).digest('hex')}`
  INLINE_HASH_CACHE.set(block, { raw, key })
  return key
}

interface ImageOccurrence {
  readonly key: string
  readonly bytes: number
}

/** Same traversal as `collectRequestImagePayloads`, tool results included. */
function collectImageOccurrences(
  options: GenerateOptions,
  images?: ResolvedRequestImages,
  maxImageBytes = Number.POSITIVE_INFINITY,
): ImageOccurrence[] {
  const occurrences: ImageOccurrence[] = []
  const walk = (content: unknown, depth = 0): void => {
    if (!Array.isArray(content) || depth >= MAX_TOOL_RESULT_DEPTH) return
    for (const block of content) {
      if (!isRecord(block)) continue
      if (block.type === 'image') {
        const bytes = requestImagePayloadLength(block, images)
        if (bytes === undefined || bytes > maxImageBytes) continue
        const key = requestImageKey(block, images)
        if (key !== undefined) occurrences.push({ key, bytes })
        continue
      }
      if (block.type === 'tool-result') walk(block.content, depth + 1)
    }
  }
  for (const message of options.messages) walk(message.content)
  return occurrences
}

/** Hosted references still supply identity but put no inline bytes on the wire. */
export function requestInlineImageBytes(
  options: GenerateOptions,
  images?: ResolvedRequestImages,
  inlineExcludedKeys?: ReadonlySet<string>,
): number {
  let total = 0
  for (const occurrence of collectImageOccurrences(options, images)) {
    if (inlineExcludedKeys?.has(occurrence.key)) continue
    total += occurrence.bytes
  }
  return total
}

/** The difference between two snapshots names images a body-fit pass dropped. */
export function collectRemainingImageKeys(
  options: GenerateOptions,
  images?: ResolvedRequestImages,
): string[] {
  const keys: string[] = []
  const seen = new Set<string>()
  for (const occurrence of collectImageOccurrences(options, images)) {
    if (seen.has(occurrence.key)) continue
    seen.add(occurrence.key)
    keys.push(occurrence.key)
  }
  return keys
}

/** Replace by identity, not position, so a sticky drop stays dropped everywhere. */
function replaceDroppedRequestImages(
  options: GenerateOptions,
  droppedKeys: ReadonlySet<string>,
  images?: ResolvedRequestImages,
): { options: GenerateOptions; count: number } {
  if (droppedKeys.size === 0) return { options, count: 0 }
  let count = 0
  const replaceIn = (content: unknown, depth = 0): { content: unknown; replaced: boolean } => {
    if (!Array.isArray(content) || depth >= MAX_TOOL_RESULT_DEPTH) return { content, replaced: false }
    let replaced = false
    const next = content.map((block) => {
      if (!isRecord(block)) return block
      if (block.type === 'image') {
        const key = requestImageKey(block, images)
        if (key === undefined || !droppedKeys.has(key)) return block
        replaced = true
        count += 1
        return { type: 'text', text: STICKY_OMITTED_IMAGE_TEXT } as ContentBlock
      }
      if (block.type === 'tool-result' && Array.isArray(block.content)) {
        const inner = replaceIn(block.content, depth + 1)
        if (!inner.replaced) return block
        replaced = true
        return { ...block, content: inner.content }
      }
      return block
    })
    return { content: next, replaced }
  }

  let changed = false
  const messages = options.messages.map((message) => {
    const result = replaceIn(message.content)
    if (!result.replaced) return message
    changed = true
    return { ...message, content: result.content } as typeof message
  })
  return { options: changed ? { ...options, messages } : options, count }
}

/** Identities travel out so the caller can keep a dropped picture dropped. */
export interface StickyImageOffloadResult {
  readonly options: GenerateOptions
  readonly remainingBytes: number
  readonly droppedCount: number
  readonly newlyDroppedKeys: string[]
  readonly allDroppedKeys: Set<string>
}

/** High-water/low-water sticky budget; trims oldest first until under `lowBytes`. */
export function offloadRequestImagesWithStickyBudget(
  options: GenerateOptions,
  maxBytes: number = MAX_REQUEST_IMAGE_BYTES,
  lowBytes: number = Math.min(maxBytes, Math.max(0, Math.floor(maxBytes / 2))),
  images?: ResolvedRequestImages,
  priorDroppedKeys?: ReadonlySet<string>,
  inlineExcludedKeys?: ReadonlySet<string>,
  maxImageBytes = Number.POSITIVE_INFINITY,
): StickyImageOffloadResult {
  const effectiveLow = Math.min(maxBytes, lowBytes)
  const allDroppedKeys = new Set<string>(priorDroppedKeys ?? [])
  // Earlier drops carry no bytes; hosted refs stay as zero-byte entries to
  // preserve the order of surrounding inline images.
  const pending = new Map<string, number>()
  let newestInlineKey: string | undefined
  for (const occurrence of collectImageOccurrences(options, images, maxImageBytes)) {
    if (allDroppedKeys.has(occurrence.key)) continue
    const bytes = inlineExcludedKeys?.has(occurrence.key) ? 0 : occurrence.bytes
    pending.set(occurrence.key, (pending.get(occurrence.key) ?? 0) + bytes)
    // Occurrence order, not map order: a reused identity first seen early can
    // still be the newest picture on the wire.
    if (bytes > 0) newestInlineKey = occurrence.key
  }
  let total = 0
  for (const bytes of pending.values()) total += bytes

  const newlyDroppedKeys: string[] = []
  if (total > maxBytes) {
    const newestInlineBytes = newestInlineKey === undefined ? 0 : pending.get(newestInlineKey) ?? 0
    const keepNewest = newestInlineKey !== undefined && newestInlineBytes <= maxBytes
    // Oldest first, only as many as the low mark asks for; the gap keeps retention stable.
    for (const [key, bytes] of pending) {
      if (total <= effectiveLow) break
      if (bytes === 0) continue
      // The low mark is a trim target, not licence to erase the newest picture: one
      // image can exceed the low mark yet fit the high one. A reused identity can
      // also be both old and newest, so protect its key and drop older keys first.
      if (keepNewest && key === newestInlineKey) continue
      allDroppedKeys.add(key)
      newlyDroppedKeys.push(key)
      total -= bytes
    }
  }

  const replaced = replaceDroppedRequestImages(options, allDroppedKeys, images)
  return {
    options: replaced.options,
    remainingBytes: total,
    droppedCount: replaced.count,
    newlyDroppedKeys,
    allDroppedKeys,
  }
}

/** Defined from the payload count, not a second traversal: tool-result images can drift between the two. */
export function requestHasSendableImage(options: GenerateOptions, images?: ResolvedRequestImages): boolean {
  return requestImagePayloadLengths(options, images).length > 0
}

/**
 * Resolve durable image blocks; unreadable ones stay unavailable. Oversized
 * images use a downscaled request version while stored history is untouched.
 * SCALE, not drop: a stable image count preserves the prompt-cache prefix. With
 * `budgetBytes`, an image that alone exceeds that budget also gets a byte target;
 * images that only exceed it collectively keep the ordinary oldest-first policy.
 */
export async function resolveRequestImages(
  options: GenerateOptions,
  attachments: AttachmentImageSource | undefined,
  signal?: AbortSignal,
  edge: number = REQUEST_IMAGE_MAX_EDGE,
  budgetBytes?: number,
  limit?: ImageTargetLimit,
): Promise<ResolvedRequestImages> {
  const refs = new Map<string, ImageAttachmentRef>()
  for (const message of options.messages) collectImageRefs(message.content, refs)
  if (refs.size === 0) return NO_RESOLVED_IMAGES

  const resolved = new Map<string, ResolvedRequestImage>()
  await Promise.all([...refs].map(async ([attachmentId, ref]) => {
    if (!attachments) {
      resolved.set(attachmentId, { kind: 'unavailable' })
      return
    }
    try {
      const dimensions = requestImageTarget(ref, edge, limit)
      const target = budgetBytes === undefined
        ? dimensions
        : requestImageTargetWithinBudget(ref, budgetBytes, edge, limit)
      if (target !== undefined && attachments.readImageRequest !== undefined) {
        try {
          const version = await attachments.readImageRequest(ref, target, signal)
          // Validate against the same effective ceiling used for the target; over it means
          // the store ignored the request.
          if (Math.max(version.width, version.height) <= Math.max(target.width, target.height)) {
            resolved.set(attachmentId, { kind: 'inline', mediaType: version.mediaType, data: Buffer.from(version.data).toString('base64') })
            return
          }
          if (dimensions !== undefined || budgetBytes === undefined) {
            resolved.set(attachmentId, { kind: 'unavailable' })
            return
          }
        } catch (error) {
          if (dimensions !== undefined || budgetBytes === undefined || isAbort(error, signal)) throw error
          // A byte-only projection is an optimisation. Fall back to the original so the
          // ordinary budget pass can still omit it visibly instead of calling it unreadable.
        }
      }
      const stored = await attachments.readImage(ref, signal)
      resolved.set(attachmentId, {
        kind: 'inline',
        mediaType: stored.ref.mediaType,
        data: Buffer.from(stored.data).toString('base64'),
      })
    } catch (error) {
      if (isAbort(error, signal)) throw error
      resolved.set(attachmentId, { kind: 'unavailable' })
    }
  }))
  return resolved
}

export function unavailableImageText(block: Record<string, unknown>): string {
  const label = attachmentLabel(block)
  const subject = label ? `${label} could not be read` : 'the image could not be read'
  return `[image unavailable: ${subject}; ask the user to attach it again if the image is needed]`
}

export interface InlineImage {
  mediaType: string
  data: string
}

export function imageBlockToInline(block: Record<string, unknown>, images: ResolvedRequestImages): InlineImage | undefined {
  let data = asString(block.data) || asString(block.base64)
  const source = isRecord(block.source) ? block.source : undefined
  if (!data && source) data = asString(source.data) || asString(source.base64)
  let mediaType =
    asString(block.mimeType)
    || asString(block.mediaType)
    || (source ? asString(source.mimeType) || asString(source.mediaType) : undefined)
    || 'image/png'

  if (data !== undefined) {
    const offset = dataUrlBase64Offset(data)
    if (offset > 0) {
      const mimeEnd = data.indexOf(';', 5)
      const parsedMime = mimeEnd > 5 && mimeEnd < offset ? data.slice(5, mimeEnd) : ''
      if (parsedMime !== '') mediaType = parsedMime
      data = data.slice(offset)
    }
  }
  if (data) return { mediaType, data }

  const attachment = attachmentOf(block)
  const resolved = attachment ? images.get(attachment.attachmentId) : undefined
  return resolved?.kind === 'inline' ? { mediaType: resolved.mediaType, data: resolved.data } : undefined
}
