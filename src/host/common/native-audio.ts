/**
 * DSH projects composer files to handle text before adapters run. This collects
 * an audio projection for the admission hook; the file card survives, and the
 * bytes stay in DSH's attachment store until a request reads them.
 */

import { isRecord } from './json-utils.ts'
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { audioMediaTypeForFileName, maxInlineAudioFileBytes, type AudioAttachmentRef } from './audio.ts'

function fileOf(block: Record<string, unknown>): FileAttachmentRef | undefined {
  if (block.type !== 'file' || !isRecord(block.attachment)) return undefined
  const attachment = block.attachment
  if (typeof attachment.attachmentId !== 'string'
    || typeof attachment.name !== 'string'
    || typeof attachment.bytes !== 'number') return undefined
  return attachment as unknown as FileAttachmentRef
}

export interface NativeAudioBlock {
  readonly attachment: AudioAttachmentRef
  readonly name: string
}

/** An audio file too large to inline; the model is told instead of hearing it. */
export interface OversizedNativeAudio {
  readonly name: string
  readonly bytes: number
  readonly maxBytes: number
  readonly attachment: AudioAttachmentRef
}

export interface NativeAudioCollection {
  readonly blocks: readonly NativeAudioBlock[]
  readonly oversized: readonly OversizedNativeAudio[]
}

/** Whether any composer file in these messages is a recording this plugin can carry. */
export function messagesHaveAudioFile(messages: readonly unknown[]): boolean {
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block)) continue
      const file = fileOf(block)
      if (file !== undefined && file.bytes > 0 && audioMediaTypeForFileName(file.name) !== undefined) return true
    }
  }
  return false
}

/**
 * Caller adds these as plugin context, not by editing the user's message. Files
 * already represented by an audio block are skipped.
 */
export function collectNativeAudioBlocks(messages: readonly unknown[]): NativeAudioCollection {
  const existing = new Set<string>()
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'audio' || !isRecord(block.attachment)) continue
      if (typeof block.attachment.attachmentId === 'string') existing.add(block.attachment.attachmentId)
    }
  }
  const blocks: NativeAudioBlock[] = []
  const oversized: OversizedNativeAudio[] = []
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block)) continue
      const file = fileOf(block)
      if (file === undefined || file.bytes <= 0) continue
      const mediaType = audioMediaTypeForFileName(file.name)
      if (mediaType === undefined || existing.has(file.attachmentId)) continue
      existing.add(file.attachmentId)
      const maxBytes = maxInlineAudioFileBytes(mediaType)
      const attachment: AudioAttachmentRef = {
        attachmentId: file.attachmentId,
        mediaType,
        bytes: file.bytes,
        name: file.name,
        origin: 'dsh-file',
      }
      if (file.bytes > maxBytes) {
        oversized.push({ name: file.name, bytes: file.bytes, maxBytes, attachment })
        continue
      }
      blocks.push({
        name: file.name,
        attachment,
      })
    }
  }
  return { blocks, oversized }
}

export type NativeFileStore = Pick<AttachmentStore, 'readFileStream'>

/** Read the recording from DSH's store, refusing anything that could not be sent inline. */
export async function readNativeAudioFile(
  files: NativeFileStore,
  ref: AudioAttachmentRef,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; mediaType: string }> {
  if (ref.origin !== 'dsh-file') throw new Error('native audio reference has no dsh-file origin')
  if (ref.name === undefined || ref.name === '') throw new Error('native audio reference has no filename')
  const maxBytes = maxInlineAudioFileBytes(ref.mediaType)
  if (ref.bytes <= 0 || ref.bytes > maxBytes) {
    throw new Error('native audio is ' + ref.bytes + ' bytes, outside the 1-' + maxBytes + ' bytes one inline recording may use')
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
    if (total > maxBytes) throw new Error('native audio exceeded the ' + maxBytes + '-byte inline limit while reading')
    chunks.push(chunk)
  }
  if (total === 0) throw new Error('native audio is empty')
  const data = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { data, mediaType: ref.mediaType }
}
