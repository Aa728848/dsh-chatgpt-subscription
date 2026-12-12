/**
 * Merge-extends DSH's modality and content maps so audio can travel through
 * prompt admission and model information without becoming a tooltip-only feature.
 */

/** Unlisted containers are rejected before any base64 expansion. */
export const AUDIO_MEDIA_TYPES: readonly string[] = [
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
]

export function isAudioMediaType(mediaType: string): boolean {
  return AUDIO_MEDIA_TYPES.includes(mediaType.trim().toLowerCase())
}

/**
 * `attachmentId` names either this plugin's store or a DSH FileAttachmentRef;
 * `origin` says which. The field name matches ImageAttachmentRef so one
 * traversal walks both kinds.
 */
export interface AudioAttachmentRef {
  attachmentId: string
  mediaType: string
  bytes: number
  durationMs?: number
  name?: string
  /** Absent means this plugin's store; `dsh-file` means a promoted DSH attachment. */
  origin?: 'dsh-file'
}

export interface AudioBlock {
  type: 'audio'
  attachment: AudioAttachmentRef
}

declare module '@deepseek-ai/dsh-llm' {
  interface ModelModalityMap {
    audio: 'audio'
  }

  interface ContentBlockMap {
    audio: AudioBlock
  }
}

export function audioBlockLabel(block: { attachment?: { name?: string; attachmentId?: string } }): string | undefined {
  const attachment = block.attachment
  if (attachment === undefined) return undefined
  return attachment.name !== undefined && attachment.name !== '' ? attachment.name : attachment.attachmentId
}
