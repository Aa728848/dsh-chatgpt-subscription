/**
 * `video_read`: GPT-6.3 Astra's video understanding for routes whose backend
 * has no hosted video tool. The model asks for a video's metadata, then for
 * time ranges as sampled frames and the soundtrack, the way the Responses
 * API's client-executed `video_read` does; ffmpeg on this host answers.
 * The ChatGPT API line maps the API's own video calls onto this tool.
 */

import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { recallVideo } from './video-ids.ts'
import {
  locateFfmpeg,
  normalizeVideoRead,
  probeVideo,
  readVideoSegment,
  VIDEO_READ_LIMITS,
  VideoReadRefusal,
  type FfmpegTools,
  type VideoMetadata,
} from './video-read.ts'

export const VIDEO_READ_TOOL_NAME = 'video_read'

let available = false
let configuredProviders: ReadonlySet<string> | undefined

/** Whether ffmpeg was found, so routes may offer video to the model. */
export function videoReadAvailable(): boolean {
  return available
}

/** Test and startup seam. */
export function setVideoReadAvailable(value: boolean): void {
  available = value
}

/** Host operator allowlist; an unset list keeps direct adapter tests unchanged. */
export function setVideoReadProviders(providers: readonly string[] | undefined): void {
  configuredProviders = providers === undefined
    ? undefined
    : new Set(providers.map(provider => provider.trim()).filter(provider => provider !== ''))
}

/** Video understanding is offered only on routes the host explicitly allows. */
export function videoReadAvailableFor(provider: string): boolean {
  return available && (configuredProviders === undefined || configuredProviders.has(provider))
}

type VideoStore = Pick<AttachmentStore, 'saveImage' | 'imageLimits'>
  & Partial<Pick<AttachmentStore, 'saveFile' | 'fileHostPath' | 'readFileStream'>>

interface VideoSource {
  readonly path: string
  readonly cleanup?: () => Promise<void>
}

async function resolveVideoSource(video: string, files: VideoStore, signal?: AbortSignal): Promise<VideoSource> {
  const value = video.trim()
  const ref = recallVideo(value)
  if (ref !== undefined) {
    const file = { attachmentId: ref.attachmentId, name: ref.name ?? 'video', bytes: ref.bytes } as FileAttachmentRef
    const hostPath = files.fileHostPath?.(file)
    if (hostPath !== undefined) return { path: hostPath }
    if (files.readFileStream === undefined) {
      throw new HarnessError(`Video ${value} is stored where this host cannot read it.`, 'VIDEO_READ_UNREADABLE')
    }
    // A backend without host files: copy once for this call; ffmpeg needs a seekable file.
    const directory = await mkdtemp(join(tmpdir(), 'dsh-video-source-'))
    const path = join(directory, 'source' + (ref.name?.match(/\.[a-z0-9]+$/i)?.[0] ?? ''))
    const chunks: Uint8Array[] = []
    for await (const chunk of files.readFileStream(file, signal)) chunks.push(chunk)
    await writeFile(path, Buffer.concat(chunks))
    return { path, cleanup: () => rm(directory, { recursive: true, force: true }) }
  }
  if (isAbsolute(value)) {
    const info = await stat(value).catch(() => undefined)
    if (info?.isFile() !== true) throw new HarnessError(`No video file at ${value}.`, 'VIDEO_READ_NOT_FOUND')
    return { path: value }
  }
  throw new HarnessError(
    `Unknown video "${value}". Use the id from a <video ... id="..."> label in this conversation, or an absolute file path.`,
    'VIDEO_READ_NOT_FOUND',
  )
}

interface ReadOutput {
  video: string
  metadata?: VideoMetadata
  start_seconds?: number
  end_seconds?: number
  fps?: number
  frames?: { timestamp_seconds: number; image: ImageAttachmentRef }[]
  audio?: {
    start_seconds: number
    end_seconds: number
    attachment: { attachmentId: string; mediaType: string; bytes: number; name: string }
  }
  note?: string
}

/** The text part the request builders read timestamps and metadata back from. */
export interface VideoReadSummary {
  readonly video: string
  readonly metadata?: VideoMetadata
  readonly start_seconds?: number
  readonly end_seconds?: number
  readonly fps?: number
  readonly frame_timestamps?: readonly number[]
  readonly audio?: { readonly start_seconds: number; readonly end_seconds: number } | null
  readonly note?: string
}

export const VIDEO_READ_SUMMARY_PREFIX = 'video_read result: '

export function parseVideoReadSummary(text: string): VideoReadSummary | undefined {
  if (!text.startsWith(VIDEO_READ_SUMMARY_PREFIX)) return undefined
  try {
    const value = JSON.parse(text.slice(VIDEO_READ_SUMMARY_PREFIX.length)) as unknown
    return typeof value === 'object' && value !== null ? value as VideoReadSummary : undefined
  } catch {
    return undefined
  }
}

function renderOutput(value: ReadOutput): ContentBlock[] {
  const summary: VideoReadSummary = value.metadata !== undefined
    ? { video: value.video, metadata: value.metadata }
    : {
        video: value.video,
        start_seconds: value.start_seconds,
        end_seconds: value.end_seconds,
        fps: value.fps,
        frame_timestamps: (value.frames ?? []).map((frame) => frame.timestamp_seconds),
        audio: value.audio === undefined ? null : { start_seconds: value.audio.start_seconds, end_seconds: value.audio.end_seconds },
        ...(value.note !== undefined ? { note: value.note } : {}),
      }
  return [
    { type: 'text', text: VIDEO_READ_SUMMARY_PREFIX + JSON.stringify(summary) },
    ...(value.frames ?? []).map((frame) => ({ type: 'image', attachment: frame.image }) as ContentBlock),
    ...(value.audio !== undefined
      ? [{ type: 'audio', attachment: { ...value.audio.attachment, origin: 'dsh-file' } } as unknown as ContentBlock]
      : []),
  ]
}

export function createVideoReadTool(files: VideoStore, locate: () => Promise<FfmpegTools | undefined> = locateFfmpeg) {
  return defineTool({
    name: VIDEO_READ_TOOL_NAME,
    description: 'Inspect a video the way the Responses API video_read tool does. First call with metadata_only=true '
      + 'to learn the duration, frame size, frame rate and whether it has sound. Then read a time range: frames are '
      + 'sampled at fps from start_seconds up to (not including) end_seconds and come back as images in time order; '
      + 'add "audio" to modalities to also hear that range. Skim long videos at a low fps, then revisit short ranges '
      + `at a higher fps or with a crop for detail. One call returns at most ${VIDEO_READ_LIMITS.maxFrames} frames and `
      + `${VIDEO_READ_LIMITS.maxAudioSeconds} s of audio.`,
    parameters: {
      video: {
        type: 'string',
        required: true,
        description: 'The id from a <video ... id="..."> label in this conversation, or an absolute path to a local video file.',
      },
      metadata_only: {
        type: 'boolean',
        description: 'Return only duration_seconds, width, height, source_fps and has_audio.',
      },
      start_seconds: { type: 'number', description: 'Start of the range in seconds from the beginning. Default 0.' },
      end_seconds: {
        type: 'number',
        description: `End of the range (exclusive). Default ${VIDEO_READ_LIMITS.defaultSpanSeconds} s after the start, clamped to the video.`,
      },
      modalities: {
        type: 'array',
        items: { type: 'string', enum: ['frames', 'audio'] },
        description: 'What to return for the range. Default ["frames"].',
      },
      fps: { type: 'number', description: `Frames per second to sample, up to ${VIDEO_READ_LIMITS.maxFps}. Default ${VIDEO_READ_LIMITS.defaultFps}.` },
      width: { type: 'integer', description: `Frame width in pixels; default fits ${VIDEO_READ_LIMITS.defaultEdge} px on the long edge.` },
      height: { type: 'integer', description: 'Frame height in pixels.' },
      crop: {
        type: 'object',
        additionalProperties: false,
        description: 'A region of the source frame, in source pixels from the top left, applied before resizing.',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          width: { type: 'integer' },
          height: { type: 'integer' },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          video: { type: 'string', required: true },
        },
      },
      render: (_args, value) => renderOutput(value as unknown as ReadOutput),
    },
    timeoutMs: 5 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({ card: 'generic', kind: 'read', title: 'Read video', rawInput: args }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result.isError ? 'Video read failed' : 'Video read',
      content: result.content,
    }),
    async execute(args, exec) {
      const tools = await locate()
      if (tools === undefined) {
        throw new HarnessError('Reading video needs ffmpeg and ffprobe on this host (or DSH_FFMPEG / DSH_FFPROBE).', 'VIDEO_READ_UNAVAILABLE')
      }
      const source = await resolveVideoSource(args.video, files, exec.signal)
      try {
        const metadata = await probeVideo(tools, source.path, exec.signal).catch((error: unknown) => {
          if (error instanceof VideoReadRefusal) throw new HarnessError(error.message, 'VIDEO_READ_REFUSED')
          throw new HarnessError('The video could not be read.', 'VIDEO_READ_UNREADABLE')
        })
        if (args.metadata_only === true) return { video: args.video, metadata } as never
        let request
        try {
          request = normalizeVideoRead({
            ...(args.start_seconds !== undefined ? { start_seconds: args.start_seconds } : {}),
            ...(args.end_seconds !== undefined ? { end_seconds: args.end_seconds } : {}),
            ...(args.modalities !== undefined ? { modalities: args.modalities } : {}),
            ...(args.fps !== undefined ? { fps: args.fps } : {}),
            ...(args.width !== undefined ? { width: args.width } : {}),
            ...(args.height !== undefined ? { height: args.height } : {}),
            ...(args.crop !== undefined ? { crop: args.crop } : {}),
          }, metadata)
        } catch (error) {
          if (error instanceof VideoReadRefusal) throw new HarnessError(error.message, 'VIDEO_READ_REFUSED')
          throw error
        }
        const read = await readVideoSegment(tools, source.path, request, metadata, exec.signal).catch((error: unknown) => {
          if (error instanceof VideoReadRefusal) throw new HarnessError(error.message, 'VIDEO_READ_REFUSED')
          if (exec.signal?.aborted === true) throw error
          throw new HarnessError('The video range could not be decoded.', 'VIDEO_READ_UNREADABLE')
        })
        const frames: { timestamp_seconds: number; image: ImageAttachmentRef }[] = []
        for (const frame of read.frames) {
          const image = await files.saveImage({
            data: frame.data,
            mediaType: 'image/jpeg',
            name: `video-frame-${frame.timestamp_seconds.toFixed(3)}s.jpg`,
          })
          frames.push({ timestamp_seconds: frame.timestamp_seconds, image })
        }
        const notes: string[] = []
        let audio: ReadOutput['audio']
        if (request.modalities.includes('audio')) {
          if (read.audio === undefined) {
            notes.push(metadata.has_audio ? 'The range has no audible samples.' : 'The video has no soundtrack.')
          } else if (files.saveFile === undefined) {
            notes.push('This DSH cannot store the soundtrack, so no audio is returned.')
          } else {
            const name = `video-audio-${read.audio.start_seconds.toFixed(3)}-${read.audio.end_seconds.toFixed(3)}s.wav`
            const stored = await files.saveFile({ data: read.audio.data, name })
            audio = {
              start_seconds: read.audio.start_seconds,
              end_seconds: read.audio.end_seconds,
              attachment: { attachmentId: stored.attachmentId, mediaType: 'audio/wav', bytes: stored.bytes, name: stored.name },
            }
          }
        }
        return {
          video: args.video,
          start_seconds: request.start_seconds,
          end_seconds: request.end_seconds,
          fps: request.fps,
          frames,
          ...(audio !== undefined ? { audio } : {}),
          ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
        } as never
      } finally {
        await source.cleanup?.()
      }
    },
  })
}
