/**
 * Resolve native audio/video blocks for one ChatGPT API request.
 *
 * Audio is small enough to travel inline as a data URL. Video has no inline
 * reference in the Responses API, so its bytes go through the Files API and the
 * mapper receives the returned file id.
 */

import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { audioMediaTypeForFileName, readNativeAudioFile } from '../../common/native-audio.ts'
import { isAudioMediaType, type AudioAttachmentRef } from '../../common/audio.ts'
import { videoMediaTypeForFileName, readNativeVideoFile } from '../../common/native-video.ts'
import { isVideoMediaType, type VideoAttachmentRef } from '../../common/video.ts'
import { LlmError, type GenerateOptions } from '../../common/llm-compat.ts'
import { isRecord } from '../../common/json-utils.ts'
import { chatGptApiSafeDetail } from './types.ts'
import { chatGptApiUrl } from '../../../shared/chatgpt-api-contracts.ts'

export const MAX_GPT_AUDIO_FILE_BYTES = 36 * 1024 * 1024
export const MAX_GPT_VIDEO_FILE_BYTES = 64 * 1024 * 1024

export type AttachmentMediaReader = Pick<AttachmentStore, 'readFileStream'>

export type ResolvedAudio =
  | { readonly kind: 'inline'; readonly mediaType: string; readonly dataUrl: string }
  | { readonly kind: 'unavailable'; readonly reason: string }

export type ResolvedVideo =
  | { readonly kind: 'file'; readonly fileId: string }
  | { readonly kind: 'unavailable'; readonly reason: string }

export interface ResolvedRequestMedia {
  readonly audio: ReadonlyMap<string, ResolvedAudio>
  readonly video: ReadonlyMap<string, ResolvedVideo>
}

export const NO_RESOLVED_MEDIA: ResolvedRequestMedia = { audio: new Map(), video: new Map() }

export interface MediaCredentials {
  readonly baseUrl: string
  readonly apiKey: string
}

interface StoredRefs {
  readonly audio: Map<string, AudioAttachmentRef>
  readonly video: Map<string, VideoAttachmentRef>
}

function collectRefs(content: unknown, refs: StoredRefs, depth = 0): void {
  if (!Array.isArray(content) || depth >= 64) return
  for (const block of content) {
    if (!isRecord(block) || !isRecord(block.attachment)) continue
    const attachment = block.attachment
    if (typeof attachment.attachmentId !== 'string' || typeof attachment.bytes !== 'number') continue
    if (block.type === 'audio') {
      refs.audio.set(attachment.attachmentId, attachment as unknown as AudioAttachmentRef)
      continue
    }
    if (block.type === 'video') {
      refs.video.set(attachment.attachmentId, attachment as unknown as VideoAttachmentRef)
      continue
    }
    if (block.type === 'tool-result') collectRefs(block.content, refs, depth + 1)
  }
}

function collectRequestRefs(options: GenerateOptions): StoredRefs {
  const refs: StoredRefs = { audio: new Map(), video: new Map() }
  for (const message of options.messages) collectRefs(message.content, refs)
  return refs
}

function mediaTypeOfAudio(ref: AudioAttachmentRef): string | undefined {
  const declared = ref.mediaType.trim().toLowerCase()
  if (isAudioMediaType(declared)) return declared
  return ref.name === undefined ? undefined : audioMediaTypeForFileName(ref.name)
}

function mediaTypeOfVideo(ref: VideoAttachmentRef): string | undefined {
  const declared = ref.mediaType.trim().toLowerCase()
  if (isVideoMediaType(declared)) return declared
  return ref.name === undefined ? undefined : videoMediaTypeForFileName(ref.name)
}

function uploadFileName(ref: { name?: string; mediaType: string }, fallback: string): string {
  const name = ref.name?.trim()
  if (name !== undefined && name !== '') return name
  const slash = fallback.lastIndexOf('/')
  return slash < 0 ? fallback : fallback.slice(slash + 1)
}

/** Upload one file with `purpose=user_data` and return its OpenAI file id. */
export async function uploadOpenAiFile(params: {
  readonly baseUrl: string
  readonly apiKey: string
  readonly fetchFn: typeof fetch
  readonly bytes: Uint8Array
  readonly mediaType: string
  readonly fileName: string
  readonly signal?: AbortSignal
}): Promise<string> {
  const form = new FormData()
  form.append('purpose', 'user_data')
  form.append('file', new Blob([params.bytes], { type: params.mediaType }), params.fileName)
  const response = await params.fetchFn(chatGptApiUrl(params.baseUrl, '/v1/files'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + params.apiKey },
    body: form,
    signal: params.signal,
  }).catch((error: unknown) => {
    if (params.signal?.aborted === true) throw new LlmError('ChatGPT API media upload was aborted.', 'ABORTED')
    throw new LlmError('ChatGPT API media upload failed: ' + chatGptApiSafeDetail(error, params.apiKey), 'MEDIA_UPLOAD_FAILED')
  })
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    throw new LlmError(
      'ChatGPT API media upload failed (' + response.status + '): ' + chatGptApiSafeDetail(text, params.apiKey),
      'MEDIA_UPLOAD_FAILED',
    )
  }
  let payload: unknown
  try { payload = JSON.parse(text) } catch { payload = undefined }
  const id = isRecord(payload) && typeof payload.id === 'string' ? payload.id.trim() : ''
  if (id === '') throw new LlmError('ChatGPT API media upload returned no file id.', 'MEDIA_UPLOAD_FAILED')
  return id
}

function audioDataUrl(mediaType: string, bytes: Uint8Array): string {
  return 'data:' + mediaType + ';base64,' + Buffer.from(bytes).toString('base64')
}

/**
 * Read and project the media blocks this model accepts. Unreadable or oversized
 * clips become explicit placeholders; a failed upload is an error because silently
 * dropping the user's video would misrepresent the request.
 */
export async function resolveRequestMedia(
  options: GenerateOptions,
  attachments: AttachmentMediaReader | undefined,
  supported: { readonly audio: boolean; readonly video: boolean },
  credentials: MediaCredentials,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<ResolvedRequestMedia> {
  const refs = collectRequestRefs(options)
  if ((!supported.audio || refs.audio.size === 0) && (!supported.video || refs.video.size === 0)) return NO_RESOLVED_MEDIA

  const audio = new Map<string, ResolvedAudio>()
  const video = new Map<string, ResolvedVideo>()
  const readFileStream = attachments?.readFileStream.bind(attachments)

  if (supported.audio) {
    for (const [id, ref] of refs.audio) {
      signal?.throwIfAborted()
      const mediaType = mediaTypeOfAudio(ref)
      if (mediaType === undefined) {
        audio.set(id, { kind: 'unavailable', reason: 'unsupported audio format' })
        continue
      }
      if (ref.origin !== 'dsh-file' || readFileStream === undefined) {
        audio.set(id, { kind: 'unavailable', reason: 'audio attachment is not readable' })
        continue
      }
      try {
        const read = await readNativeAudioFile({ readFileStream }, { ...ref, mediaType }, MAX_GPT_AUDIO_FILE_BYTES, signal)
        audio.set(id, { kind: 'inline', mediaType, dataUrl: audioDataUrl(mediaType, read.data) })
      } catch {
        audio.set(id, { kind: 'unavailable', reason: 'audio attachment could not be read or exceeds the inline limit' })
      }
    }
  }

  if (supported.video) {
    for (const [id, ref] of refs.video) {
      signal?.throwIfAborted()
      const mediaType = mediaTypeOfVideo(ref)
      if (mediaType === undefined) {
        video.set(id, { kind: 'unavailable', reason: 'unsupported video format' })
        continue
      }
      if (ref.origin !== 'dsh-file' || readFileStream === undefined) {
        video.set(id, { kind: 'unavailable', reason: 'video attachment is not readable' })
        continue
      }
      let bytes: Uint8Array
      try {
        bytes = (await readNativeVideoFile({ readFileStream }, { ...ref, mediaType }, MAX_GPT_VIDEO_FILE_BYTES, signal)).data
      } catch {
        video.set(id, { kind: 'unavailable', reason: 'video attachment could not be read or exceeds the upload limit' })
        continue
      }
      const fileId = await uploadOpenAiFile({
        baseUrl: credentials.baseUrl,
        apiKey: credentials.apiKey,
        fetchFn,
        bytes,
        mediaType,
        fileName: uploadFileName(ref, 'video' + (mediaType === 'video/mp4' ? '.mp4' : '')),
        ...(signal === undefined ? {} : { signal }),
      })
      video.set(id, { kind: 'file', fileId })
    }
  }

  return { audio, video }
}
