/**
 * DSH projects videos to handle text before adapters run. This collects a video
 * projection for the admission hook; the file card survives and bytes stay in DSH.
 */

import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { VideoAttachmentRef } from './video.ts'

const VIDEO_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpg',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.3gp': 'video/3gpp',
}

export function videoMediaTypeForFileName(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return undefined
  return VIDEO_EXTENSION_TYPES[name.slice(dot).toLowerCase()]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fileOf(block: Record<string, unknown>): FileAttachmentRef | undefined {
  if (block.type !== 'file' || !isRecord(block.attachment)) return undefined
  const attachment = block.attachment
  if (typeof attachment.attachmentId !== 'string'
    || typeof attachment.name !== 'string'
    || typeof attachment.bytes !== 'number') return undefined
  return attachment as unknown as FileAttachmentRef
}

export interface NativeVideoBlock {
  readonly attachment: VideoAttachmentRef
  readonly name: string
}

/**
 * Caller adds these as plugin context, not by editing the user's message. Files
 * already represented by a video block are skipped.
 */
export function collectNativeVideoBlocks(messages: readonly unknown[], maxBytes: number): readonly NativeVideoBlock[] {
  const existing = new Set<string>()
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'video' || !isRecord(block.attachment)) continue
      if (typeof block.attachment.attachmentId === 'string') existing.add(block.attachment.attachmentId)
    }
  }
  const blocks: NativeVideoBlock[] = []
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block)) continue
      const file = fileOf(block)
      if (file === undefined || file.bytes < 0 || file.bytes > maxBytes) continue
      const mediaType = videoMediaTypeForFileName(file.name)
      if (mediaType === undefined || existing.has(file.attachmentId)) continue
      existing.add(file.attachmentId)
      blocks.push({
        name: file.name,
        attachment: {
          attachmentId: file.attachmentId,
          mediaType,
          bytes: file.bytes,
          name: file.name,
          origin: 'dsh-file',
        },
      })
    }
  }
  return blocks
}

export type NativeFileStore = Pick<AttachmentStore, 'readFileStream'>

/** Read bytes without copying them into the plugin's video store. */
export async function readNativeVideoFile(
  files: NativeFileStore,
  ref: VideoAttachmentRef,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; mediaType: string }> {
  if (ref.origin !== 'dsh-file') throw new Error('native video reference has no dsh-file origin')
  if (ref.name === undefined || ref.name === '') throw new Error('native video reference has no filename')
  if (ref.bytes < 0 || ref.bytes > maxBytes) {
    throw new Error('native video is ' + ref.bytes + ' bytes, above the ' + maxBytes + '-byte limit this route reads')
  }
  const file: FileAttachmentRef = {
    attachmentId: ref.attachmentId as FileAttachmentRef['attachmentId'],
    name: ref.name,
    bytes: ref.bytes,
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of files.readFileStream(file, signal)) {
    total += chunk.byteLength
    if (total > maxBytes) throw new Error('native video exceeded the ' + maxBytes + '-byte limit while reading')
    chunks.push(chunk)
  }
  if (total === 0) throw new Error('native video is empty')
  const data = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { data, mediaType: ref.mediaType }
}
