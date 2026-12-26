/**
 * Merge-extends DSH's modality and content maps once, so video travels through
 * prompt admission, the model picker and delegation rather than a tooltip. A
 * second augmentation would conflict, so every line shares this vocabulary.
 */

import type {} from '@deepseek-ai/dsh-llm/types'

/** Unlisted containers are rejected before base64 expansion. */
export const VIDEO_MEDIA_TYPES: readonly string[] = [
  'video/mp4',
  'video/mpeg',
  'video/mpg',
  'video/quicktime',
  'video/x-msvideo',
  'video/x-flv',
  'video/webm',
  'video/x-ms-wmv',
  'video/3gpp',
]

export function isVideoMediaType(mediaType: string): boolean {
  return VIDEO_MEDIA_TYPES.includes(mediaType.trim().toLowerCase())
}

/**
 * `attachmentId` names either this plugin's store or a DSH FileAttachmentRef;
 * `origin` says which. The field name matches ImageAttachmentRef so one
 * traversal walks both kinds.
 */
export interface VideoAttachmentRef {
  attachmentId: string
  mediaType: string
  bytes: number
  durationMs?: number
  name?: string
  /** Absent means this plugin's store; `dsh-file` means a promoted DSH attachment. */
  origin?: 'dsh-file'
}

export interface VideoBlock {
  type: 'video'
  attachment: VideoAttachmentRef
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface ModelModalityMap {
    video: 'video'
  }

  interface ContentBlockMap {
    video: VideoBlock
  }
}

export function base64LengthOf(bytes: number): number {
  return Math.ceil(bytes / 3) * 4
}

export function videoDataUrl(mediaType: string, base64: string): string {
  return 'data:' + mediaType + ';base64,' + base64
}

export function formatMediaBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB'
}

export type VideoOmissionReason =
  | 'unsupported-model'
  | 'unreadable'
  | 'unsupported-container'
  | 'unsupported-wire'

/**
 * A function because the actionable half differs per line: which models accept
 * video and whether the selected wire has a video part at all.
 */
export type VideoOmissionText = (reason: VideoOmissionReason, label?: string) => string

export function videoBlockLabel(block: { attachment?: { name?: string; attachmentId?: string } }): string | undefined {
  const attachment = block.attachment
  if (attachment === undefined) return undefined
  return attachment.name !== undefined && attachment.name !== '' ? attachment.name : attachment.attachmentId
}
