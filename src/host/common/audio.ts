/**
 * Audio input vocabulary. Merge-extends DSH's modality and content maps so an
 * `audio` block travels through the transcript the way the plugin's `video`
 * block does; each line that has an audio wire maps the block itself.
 */

/**
 * Containers the Responses API accepts as inline audio, by file extension, as
 * listed in OpenAI's audio-understanding guide. Raw PCM is left out: it needs a
 * sample rate that a file name cannot state.
 */
const AUDIO_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
}

export const AUDIO_MEDIA_TYPES: readonly string[] = [...new Set(Object.values(AUDIO_EXTENSION_TYPES))]

export function audioMediaTypeForFileName(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return undefined
  return AUDIO_EXTENSION_TYPES[name.slice(dot).toLowerCase()]
}

export function isAudioMediaType(mediaType: string): boolean {
  return AUDIO_MEDIA_TYPES.includes(mediaType.trim().toLowerCase())
}

/** A DSH FileAttachmentRef promoted to audio; `origin` matches VideoAttachmentRef. */
export interface AudioAttachmentRef {
  attachmentId: string
  mediaType: string
  bytes: number
  name?: string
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

/** One inline recording: the whole data URL, prefix and base64 included, may be 50 MiB. */
export const MAX_INLINE_AUDIO_URL_BYTES = 50 * 1024 * 1024

export function audioDataUrlPrefix(mediaType: string): string {
  return 'data:' + mediaType + ';base64,'
}

/** The largest file whose data URL still fits {@link MAX_INLINE_AUDIO_URL_BYTES}. */
export function maxInlineAudioFileBytes(mediaType: string): number {
  return Math.floor((MAX_INLINE_AUDIO_URL_BYTES - audioDataUrlPrefix(mediaType).length) / 4) * 3
}

export function audioBlockLabel(block: { attachment?: { name?: string; attachmentId?: string } }): string {
  const attachment = block.attachment
  if (attachment === undefined) return 'audio'
  if (attachment.name !== undefined && attachment.name !== '') return attachment.name
  return attachment.attachmentId ?? 'audio'
}
