/**
 * Request-side video traversal and base64 encoding, shared by every accepting
 * line; providers contribute only omission wording and their byte budget.
 */

import type { ContentBlock, GenerateOptions } from './llm-compat.ts'
import {
  base64LengthOf,
  isVideoMediaType,
  videoBlockLabel,
  type VideoAttachmentRef,
  type VideoOmissionText,
} from './video.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
function videoAttachmentOf(block: Record<string, unknown>): VideoAttachmentRef | undefined {
  const attachment = block.attachment
  if (!isRecord(attachment)) return undefined
  if (typeof attachment.attachmentId !== 'string') return undefined
  return attachment as unknown as VideoAttachmentRef
}

function collectVideoRefs(content: unknown, refs: Map<string, VideoAttachmentRef>): void {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'video') continue
    const attachment = videoAttachmentOf(block)
    if (attachment) refs.set(attachment.attachmentId, attachment)
  }
}
function requestVideoBytes(block: Record<string, unknown>): number | undefined {
  const inline = asString(block.data) || asString(block.base64)
  if (inline) return inline.length
  const attachment = videoAttachmentOf(block)
  return attachment === undefined ? undefined : base64LengthOf(attachment.bytes)
}

function collectRequestVideoBytes(content: unknown, lengths: number[]): void {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'video') continue
    const bytes = requestVideoBytes(block)
    if (bytes !== undefined) lengths.push(bytes)
  }
}

/** Mirrors the image shape so both media kinds share one path. */
export type ResolvedRequestVideo =
  | { readonly kind: 'inline'; readonly mediaType: string; readonly data: string }
  | { readonly kind: 'unavailable' }

export type ResolvedRequestVideos = ReadonlyMap<string, ResolvedRequestVideo>

const NO_RESOLVED_VIDEOS: ResolvedRequestVideos = new Map()

/**
 * Bytes live behind this plugin's store or a DSH attachment, hence an injected
 * reader. Absent makes videos `unavailable`, which is safer than silently sending
 * a request with no video.
 */
export type AttachmentVideoReader = {
  readVideo(ref: VideoAttachmentRef, signal?: AbortSignal): Promise<{ data: Uint8Array; mediaType: string }>
}

/** An unreadable clip becomes `unavailable`, not a disappearing block. */
export async function resolveRequestVideos(
  options: GenerateOptions,
  attachments: AttachmentVideoReader | undefined,
  signal?: AbortSignal,
): Promise<ResolvedRequestVideos> {
  const refs = new Map<string, VideoAttachmentRef>()
  for (const message of options.messages) collectVideoRefs(message.content, refs)
  if (refs.size === 0) return NO_RESOLVED_VIDEOS

  const resolved = new Map<string, ResolvedRequestVideo>()
  await Promise.all([...refs].map(async ([attachmentId, ref]) => {
    if (!attachments) {
      resolved.set(attachmentId, { kind: 'unavailable' })
      return
    }
    try {
      const stored = await attachments.readVideo(ref, signal)
      resolved.set(attachmentId, {
        kind: 'inline',
        mediaType: stored.mediaType,
        data: Buffer.from(stored.data).toString('base64'),
      })
    } catch (error) {
      // Cancellation is not a read failure: a placeholder would answer a turn the
      // caller deliberately stopped.
      if (isAbortLike(error, signal)) throw error
      resolved.set(attachmentId, { kind: 'unavailable' })
    }
  }))
  return resolved
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  if (typeof error !== 'object' || error === null) return false
  return (error as { name?: unknown }).name === 'AbortError'
}

export function requestHasVideo(options: GenerateOptions): boolean {
  return options.messages.some((message) => Array.isArray(message.content)
    && message.content.some((block) => isRecord(block) && block.type === 'video'))
}

function omittedVideoText(omit: VideoOmissionText, block: Record<string, unknown>): string {
  return omit('unreadable', videoBlockLabel(block as { attachment?: { name?: string; attachmentId?: string } }))
}

function omittedSizeText(): string {
  return '[video omitted to keep the request within its size limit; older videos are omitted first. '
    + 'If this clip is still needed, attach a shorter excerpt or ask the user to describe it.]'
}

/**
 * Drop the oldest videos past the base64 budget, replacing them with placeholders;
 * durable history is untouched. Images have their own budget and offload pass.
 */
export function offloadOldestRequestVideos(
  options: GenerateOptions,
  maxBytes: number,
): GenerateOptions {
  const lengths: number[] = []
  for (const message of options.messages) collectRequestVideoBytes(message.content, lengths)
  const excess = lengths.reduce((sum, bytes) => sum + bytes, 0) - maxBytes
  if (excess <= 0) return options

  let omitted = 0
  let freed = 0
  for (const bytes of lengths) {
    if (freed >= excess) break
    freed += bytes
    omitted += 1
  }

  const remaining = { count: omitted }
  const messages = options.messages.map((message) => {
    if (remaining.count === 0 || !Array.isArray(message.content)) return message
    let replaced = false
    const content = message.content.map((block) => {
      if (remaining.count === 0 || !isRecord(block) || block.type !== 'video') return block
      if (requestVideoBytes(block) === undefined) return block
      remaining.count -= 1
      replaced = true
      return { type: 'text', text: omittedSizeText() } as ContentBlock
    })
    return replaced ? { ...message, content } : message
  })
  return { ...options, messages }
}

export type ResolvedVideoBlock =
  | { readonly inline: { readonly mediaType: string; readonly data: string } }
  | { readonly omission: string }

/** Resolve one video for the wire, or explain why it cannot be sent. */
export function videoBlockToInline(
  block: Record<string, unknown>,
  videos: ResolvedRequestVideos,
  videoAccepted: boolean,
  omit: VideoOmissionText,
): ResolvedVideoBlock {
  const label = videoBlockLabel(block as { attachment?: { name?: string; attachmentId?: string } })
  if (!videoAccepted) return { omission: omit('unsupported-model', label) }

  let data = asString(block.data) || asString(block.base64)
  let mediaType = asString(block.mediaType) || asString(block.mimeType)
  if (data?.startsWith('data:')) {
    const matched = data.match(/^data:([^;,]+);base64,(.*)$/s)
    if (matched) {
      mediaType = matched[1] || mediaType
      data = matched[2] || ''
    }
  }
  if (!data || mediaType === undefined || mediaType === '') {
    const attachment = videoAttachmentOf(block)
    const resolved = attachment ? videos.get(attachment.attachmentId) : undefined
    if (resolved?.kind !== 'inline') return { omission: omittedVideoText(omit, block) }
    return isVideoMediaType(resolved.mediaType)
      ? { inline: { mediaType: resolved.mediaType, data: resolved.data } }
      : { omission: omit('unsupported-container', label) }
  }
  return isVideoMediaType(mediaType)
    ? { inline: { mediaType, data } }
    : { omission: omit('unsupported-container', label) }
}
