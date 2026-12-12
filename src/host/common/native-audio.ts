/**
 * DSH projects audio files to handle text before adapters run. This collects an
 * audio projection for the admission hook; the file card survives and bytes stay
 * in DSH.
 */

import { isRecord } from './json-utils.ts'
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { AudioAttachmentRef } from './audio.ts'

const AUDIO_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  // '.webm' is deliberately absent: it is also a video container, and treating
  // one attachment as both audio and video would send the same bytes twice.
  '.ogg': 'audio/ogg',
}

export function audioMediaTypeForFileName(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return undefined
  return AUDIO_EXTENSION_TYPES[name.slice(dot).toLowerCase()]
}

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

/**
 * Caller adds these as plugin context, not by editing the user's message. Files
 * already represented by an audio block are skipped.
 */
export function collectNativeAudioBlocks(messages: readonly unknown[], maxBytes: number): readonly NativeAudioBlock[] {
  const existing = new Set<string>()
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'audio' || !isRecord(block.attachment)) continue
      if (typeof block.attachment.attachmentId === 'string') existing.add(block.attachment.attachmentId)
    }
  }
  const blocks: NativeAudioBlock[] = []
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block)) continue
      const file = fileOf(block)
      if (file === undefined || file.bytes < 0 || file.bytes > maxBytes) continue
      const mediaType = audioMediaTypeForFileName(file.name)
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

export type NativeAudioFileStore = Pick<AttachmentStore, 'readFileStream'>

/** Read bytes without copying them into a plugin store. */
export async function readNativeAudioFile(
  files: NativeAudioFileStore,
  ref: AudioAttachmentRef,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; mediaType: string }> {
  if (ref.origin !== 'dsh-file') throw new Error('native audio reference has no dsh-file origin')
  if (ref.name === undefined || ref.name === '') throw new Error('native audio reference has no filename')
  if (ref.bytes < 0 || ref.bytes > maxBytes) {
    throw new Error('native audio is ' + ref.bytes + ' bytes, above the ' + maxBytes + '-byte limit this route reads')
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
    if (total > maxBytes) throw new Error('native audio exceeded the ' + maxBytes + '-byte limit while reading')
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
