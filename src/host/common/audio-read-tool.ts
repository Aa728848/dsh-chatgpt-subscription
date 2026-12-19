/** `audio_read`: on-demand, time-ranged audio inspection for audio-capable models. */

import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  AudioReadRefusal,
  normalizeAudioRead,
  probeAudio,
  readAudioSegment,
  resolveAudioSource,
  type AudioMetadata,
  type AudioReadRequest,
  type AudioReadStore,
  type ResolvedAudioSource,
} from './audio-read.ts'
import { locateFfmpeg } from './video-read.ts'
import { recallAudio } from './audio-ids.ts'
import { recallAudioMetadata, rememberAudioDuration, rememberAudioMetadata } from './audio-metadata.ts'

export const AUDIO_READ_TOOL_NAME = 'audio_read'
export const AUDIO_READ_SUMMARY_PREFIX = 'audio_read result: '

export interface AudioReadSummary {
  readonly audio: string
  readonly metadata?: AudioMetadata
  readonly start_seconds?: number
  readonly end_seconds?: number
  readonly note?: string
}

export function parseAudioReadSummary(text: string): AudioReadSummary | undefined {
  if (!text.startsWith(AUDIO_READ_SUMMARY_PREFIX)) return undefined
  try {
    const value = JSON.parse(text.slice(AUDIO_READ_SUMMARY_PREFIX.length)) as unknown
    return typeof value === 'object' && value !== null ? value as AudioReadSummary : undefined
  } catch {
    return undefined
  }
}

export function gateAudioReadTool<T extends { tools?: { name: string }[] }>(options: T, enabled: boolean): T {
  if (enabled || options.tools === undefined) return options
  const filtered = options.tools.filter(tool => tool.name !== AUDIO_READ_TOOL_NAME)
  return filtered.length === options.tools.length ? options : { ...options, tools: filtered }
}

interface AudioReadOutput {
  audio: string
  metadata?: AudioMetadata
  start_seconds?: number
  end_seconds?: number
  audioAttachment?: { attachmentId: string; mediaType: string; bytes: number; name: string }
  note?: string
}

function renderOutput(value: AudioReadOutput): ContentBlock[] {
  const summary: AudioReadSummary = {
    audio: value.audio,
    ...(value.metadata === undefined ? {} : { metadata: value.metadata }),
    ...(value.start_seconds === undefined ? {} : { start_seconds: value.start_seconds }),
    ...(value.end_seconds === undefined ? {} : { end_seconds: value.end_seconds }),
    ...(value.note === undefined ? {} : { note: value.note }),
  }
  return [
    { type: 'text', text: AUDIO_READ_SUMMARY_PREFIX + JSON.stringify(summary) },
    ...(value.audioAttachment === undefined
      ? []
      : [{ type: 'audio', attachment: { ...value.audioAttachment, origin: 'dsh-file' } } as unknown as ContentBlock]),
  ]
}

type AudioStore = Pick<AttachmentStore, 'saveFile'> & AudioReadStore

function refuse(error: unknown, signal?: AbortSignal): never {
  if (signedAborted(signal)) throw error
  if (error instanceof AudioReadRefusal) throw new HarnessError(error.message, 'AUDIO_READ_REFUSED')
  throw new HarnessError('The audio could not be read.', 'AUDIO_READ_UNREADABLE')
}

function signedAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

export function createAudioReadTool(files: AudioStore) {
  return defineTool({
    name: AUDIO_READ_TOOL_NAME,
    description: 'Inspect an audio recording without sending the whole file. The <audio> label usually states the duration; '
      + 'call metadata_only=true first only if the duration is missing. Request only the time ranges you need: one call '
      + 'returns at most 20 minutes (1200 s) of audio; use shorter ranges for '
      + 'large or long recordings. Audio is attached only after this tool returns a segment.',
    parameters: {
      audio: {
        type: 'string',
        required: true,
        description: 'The id from an <audio ... id="..."> label in this conversation, or an absolute path to a local audio file.',
      },
      metadata_only: {
        type: 'boolean',
        description: 'Return duration, codec, sample rate and channel count without attaching audio.',
      },
      start_seconds: { type: 'number', description: 'Start of the range in seconds from the beginning. Default 0.' },
      end_seconds: { type: 'number', description: 'End of the range (exclusive). Default 30 s after the start, clamped to the recording.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: { audio: { type: 'string', required: true } },
      },
      render: (_args, value) => renderOutput(value as unknown as AudioReadOutput),
    },
    timeoutMs: 5 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({ card: 'generic', kind: 'read', title: 'Read audio', rawInput: args }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result.isError ? 'Audio read failed' : 'Audio read',
      content: result.content,
    }),
    async execute(args, exec) {
      const tools = await locateFfmpeg()
      if (tools === undefined) throw new HarnessError('Reading audio needs ffmpeg and ffprobe on this host (or DSH_FFMPEG / DSH_FFPROBE).', 'AUDIO_READ_UNAVAILABLE')
      let source: ResolvedAudioSource
      try {
        source = await resolveAudioSource(args.audio, files, exec.signal)
      } catch (error) {
        refuse(error, exec.signal)
      }
      try {
        let metadata: AudioMetadata
        try {
          const ref = recallAudio(args.audio)
          const cached = ref === undefined ? undefined : recallAudioMetadata(ref.attachmentId)
          metadata = cached ?? await probeAudio(tools, source.path, exec.signal)
          if (ref !== undefined && cached === undefined) rememberAudioMetadata(ref.attachmentId, metadata)
        } catch (error) {
          refuse(error, exec.signal)
        }
        if (args.metadata_only === true) return { audio: args.audio, metadata } as never
        let request: AudioReadRequest
        try {
          request = normalizeAudioRead(args, metadata.duration_seconds)
          const slice = await readAudioSegment(tools, source, request, exec.signal)
          const stored = await files.saveFile({ data: slice.data, name: slice.name })
          rememberAudioDuration(stored.attachmentId, request.end_seconds - request.start_seconds)
          return {
            audio: args.audio,
            metadata,
            start_seconds: request.start_seconds,
            end_seconds: request.end_seconds,
            audioAttachment: { attachmentId: stored.attachmentId, mediaType: slice.mediaType, bytes: stored.bytes, name: stored.name },
          } as never
        } catch (error) {
          refuse(error, exec.signal)
        }
      } finally {
        await source.cleanup?.()
      }
    },
  })
}
