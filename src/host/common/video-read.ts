/**
 * Local video reads for GPT-6.3 Astra's video understanding. The Responses API's
 * client-executed `video_read` asks the client for a video's metadata or for a
 * time range as sampled frames and a soundtrack clip; this module answers both
 * with the host's ffmpeg/ffprobe, so the original file never leaves the machine.
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type VideoModality = 'frames' | 'audio'

/** What the Responses API asks a `video_metadata_call` to return. */
export interface VideoMetadata {
  readonly duration_seconds: number
  readonly width: number
  readonly height: number
  readonly source_fps: number
  readonly has_audio: boolean
}

export interface VideoCrop {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface VideoReadRequest {
  readonly start_seconds: number
  readonly end_seconds: number
  readonly modalities: readonly VideoModality[]
  readonly fps: number
  readonly width?: number
  readonly height?: number
  readonly crop?: VideoCrop
}

export interface VideoReadResult {
  /** JPEG frames in strictly increasing source time. */
  readonly frames: readonly { readonly timestamp_seconds: number; readonly data: Uint8Array }[]
  /** Mono 24 kHz PCM16 WAV starting at `start_seconds`; absent for a silent source. */
  readonly audio?: { readonly start_seconds: number; readonly end_seconds: number; readonly data: Uint8Array }
}

/**
 * Bounds one read so a single call cannot flood the request: the official
 * guidance is to answer an oversized read with a short explanation instead.
 */
export const VIDEO_READ_LIMITS = {
  maxFrames: 64,
  maxFps: 8,
  defaultFps: 1,
  defaultEdge: 768,
  maxEdge: 2048,
  maxAudioSeconds: 300,
  defaultSpanSeconds: 10,
  timeoutMs: 120_000,
  maxOutputBytes: 96 * 1024 * 1024,
} as const

export interface FfmpegTools {
  readonly ffmpeg: string
  readonly ffprobe: string
}

/** Raised for a read the model can fix (range, rate, size); the text goes back to it. */
export class VideoReadRefusal extends Error {}

let located: Promise<FfmpegTools | undefined> | undefined

/** Find ffmpeg and ffprobe once per process; `DSH_FFMPEG` / `DSH_FFPROBE` override the PATH lookup. */
export function locateFfmpeg(env: NodeJS.ProcessEnv = process.env): Promise<FfmpegTools | undefined> {
  located ??= (async () => {
    const tools = { ffmpeg: env.DSH_FFMPEG || 'ffmpeg', ffprobe: env.DSH_FFPROBE || 'ffprobe' }
    try {
      await run(tools.ffmpeg, ['-hide_banner', '-version'], { timeoutMs: 10_000, maxBytes: 1024 * 1024 })
      await run(tools.ffprobe, ['-hide_banner', '-version'], { timeoutMs: 10_000, maxBytes: 1024 * 1024 })
      return tools
    } catch {
      return undefined
    }
  })()
  return located
}

/** Test seam: forget the cached lookup. */
export function resetFfmpegLookup(): void {
  located = undefined
}

export interface RunOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs: number
  readonly maxBytes: number
}

function run(command: string, args: readonly string[], options: RunOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) {
      reject(options.signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const chunks: Buffer[] = []
    let size = 0
    let stderr = ''
    let settled = false
    const finish = (error: unknown, value?: Buffer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (error !== undefined) reject(error)
      else resolve(value!)
    }
    const onAbort = (): void => {
      child.kill('SIGKILL')
      finish(options.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error(`${command} did not finish within ${options.timeoutMs} ms`))
    }, options.timeoutMs)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > options.maxBytes) {
        child.kill('SIGKILL')
        finish(new VideoReadRefusal('The read produced more data than one call may return; ask for a shorter range, a lower fps or smaller frames.'))
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000)
    })
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      if (code === 0) finish(undefined, Buffer.concat(chunks))
      else finish(new Error(`${command} exited with ${code}: ${stderr.trim().split('\n').at(-1) ?? ''}`))
    })
  })
}

export function runMediaCommand(command: string, args: readonly string[], options: RunOptions): Promise<Buffer> {
  return run(command, args, options)
}

function parseRate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const [numerator, denominator] = value.split('/').map(Number)
  if (numerator === undefined || !Number.isFinite(numerator)) return undefined
  const rate = denominator === undefined ? numerator : numerator / denominator
  return Number.isFinite(rate) && rate > 0 ? rate : undefined
}

function finiteNumber(value: unknown): number | undefined {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined
}

export async function probeVideo(tools: FfmpegTools, path: string, signal?: AbortSignal): Promise<VideoMetadata> {
  const output = await run(tools.ffprobe, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path,
  ], { signal, timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024 })
  const parsed = JSON.parse(output.toString('utf8')) as {
    streams?: Array<Record<string, unknown>>
    format?: Record<string, unknown>
  }
  const streams = parsed.streams ?? []
  // Cover art in an audio file is a video stream too; it is not a video.
  const video = streams.find((stream) => stream.codec_type === 'video'
    && (stream.disposition as Record<string, unknown> | undefined)?.attached_pic !== 1)
  if (video === undefined) throw new VideoReadRefusal('The file has no video stream.')
  const duration = finiteNumber(parsed.format?.duration) ?? finiteNumber(video.duration)
  if (duration === undefined) throw new VideoReadRefusal('The video does not state its duration.')
  return {
    duration_seconds: Math.round(duration * 1000) / 1000,
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    source_fps: Math.round((parseRate(video.avg_frame_rate) ?? parseRate(video.r_frame_rate) ?? 0) * 1000) / 1000,
    has_audio: streams.some((stream) => stream.codec_type === 'audio'),
  }
}

function positiveInteger(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded > 0 ? Math.min(rounded, max) : undefined
}

/**
 * Fill defaults and clamp to the source. A read that is too large is refused with
 * the reason, as the official client guidance asks, rather than silently trimmed.
 */
export function normalizeVideoRead(
  raw: {
    start_seconds?: number
    end_seconds?: number
    modalities?: readonly string[]
    fps?: number
    width?: number
    height?: number
    crop?: Partial<VideoCrop>
  },
  metadata: VideoMetadata,
): VideoReadRequest {
  const start = Math.max(0, Number.isFinite(raw.start_seconds) ? raw.start_seconds! : 0)
  if (start >= metadata.duration_seconds) {
    throw new VideoReadRefusal(`start_seconds ${start} is at or past the end of the video (${metadata.duration_seconds} s).`)
  }
  const requestedEnd = Number.isFinite(raw.end_seconds) ? raw.end_seconds! : start + VIDEO_READ_LIMITS.defaultSpanSeconds
  const end = Math.min(metadata.duration_seconds, requestedEnd)
  if (!(end > start)) throw new VideoReadRefusal('end_seconds must be greater than start_seconds.')
  const modalities = (raw.modalities ?? ['frames']).filter((value): value is VideoModality => value === 'frames' || value === 'audio')
  if (modalities.length === 0) throw new VideoReadRefusal('modalities must name frames, audio or both.')
  const fps = raw.fps !== undefined && Number.isFinite(raw.fps) && raw.fps > 0 ? raw.fps : VIDEO_READ_LIMITS.defaultFps
  if (fps > VIDEO_READ_LIMITS.maxFps) throw new VideoReadRefusal(`fps may be at most ${VIDEO_READ_LIMITS.maxFps}.`)
  if (modalities.includes('frames')) {
    const frames = Math.ceil((end - start) * fps - 1e-9)
    if (frames > VIDEO_READ_LIMITS.maxFrames) {
      throw new VideoReadRefusal(`That range at ${fps} fps is ${frames} frames; one read returns at most ${VIDEO_READ_LIMITS.maxFrames}. Ask for a shorter range or a lower fps.`)
    }
  }
  if (modalities.includes('audio') && end - start > VIDEO_READ_LIMITS.maxAudioSeconds) {
    throw new VideoReadRefusal(`One read returns at most ${VIDEO_READ_LIMITS.maxAudioSeconds} s of audio; ask for a shorter range.`)
  }
  const width = positiveInteger(raw.width, VIDEO_READ_LIMITS.maxEdge)
  const height = positiveInteger(raw.height, VIDEO_READ_LIMITS.maxEdge)
  let crop: VideoCrop | undefined
  if (raw.crop !== undefined) {
    const x = Math.max(0, Math.round(raw.crop.x ?? 0))
    const y = Math.max(0, Math.round(raw.crop.y ?? 0))
    const cropWidth = positiveInteger(raw.crop.width, metadata.width - x)
    const cropHeight = positiveInteger(raw.crop.height, metadata.height - y)
    if (cropWidth === undefined || cropHeight === undefined) throw new VideoReadRefusal('crop must lie inside the source frame.')
    crop = { x, y, width: cropWidth, height: cropHeight }
  }
  return {
    start_seconds: start,
    end_seconds: end,
    modalities,
    fps,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(crop !== undefined ? { crop } : {}),
  }
}

function seconds(value: number): string {
  return value.toFixed(3)
}

function scaleFilter(request: VideoReadRequest): string {
  if (request.width !== undefined && request.height !== undefined) return `scale=${request.width}:${request.height}`
  if (request.width !== undefined) return `scale=${request.width}:-2`
  if (request.height !== undefined) return `scale=-2:${request.height}`
  const edge = VIDEO_READ_LIMITS.defaultEdge
  return `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`
}

/** Sample frames at `fps` from `start_seconds` (before `end_seconds`) and cut the soundtrack for the same range. */
export async function readVideoSegment(
  tools: FfmpegTools,
  path: string,
  request: VideoReadRequest,
  metadata: VideoMetadata,
  signal?: AbortSignal,
): Promise<VideoReadResult> {
  const span = request.end_seconds - request.start_seconds
  const frames: { timestamp_seconds: number; data: Uint8Array }[] = []
  if (request.modalities.includes('frames')) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-video-read-'))
    try {
      const filters = [
        ...(request.crop !== undefined ? [`crop=${request.crop.width}:${request.crop.height}:${request.crop.x}:${request.crop.y}`] : []),
        `fps=${request.fps}`,
        scaleFilter(request),
      ]
      await run(tools.ffmpeg, [
        '-v', 'error', '-nostdin',
        '-ss', seconds(request.start_seconds), '-t', seconds(span), '-i', path,
        '-an', '-vf', filters.join(','),
        '-frames:v', String(VIDEO_READ_LIMITS.maxFrames),
        '-q:v', '4',
        join(directory, 'frame-%05d.jpg'),
      ], { signal, timeoutMs: VIDEO_READ_LIMITS.timeoutMs, maxBytes: 1024 * 1024 })
      const names = (await readdir(directory)).filter((name) => name.endsWith('.jpg')).sort()
      let total = 0
      for (const [index, name] of names.entries()) {
        const timestamp = Math.round((request.start_seconds + index / request.fps) * 1000) / 1000
        if (timestamp >= request.end_seconds) break
        const data = await readFile(join(directory, name))
        total += data.byteLength
        if (total > VIDEO_READ_LIMITS.maxOutputBytes) {
          throw new VideoReadRefusal('The frames are larger than one call may return; ask for a shorter range, a lower fps or smaller frames.')
        }
        frames.push({ timestamp_seconds: timestamp, data: new Uint8Array(data) })
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
  let audio: VideoReadResult['audio']
  if (request.modalities.includes('audio') && metadata.has_audio) {
    const data = await run(tools.ffmpeg, [
      '-v', 'error', '-nostdin',
      '-ss', seconds(request.start_seconds), '-t', seconds(span), '-i', path,
      '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1',
    ], { signal, timeoutMs: VIDEO_READ_LIMITS.timeoutMs, maxBytes: VIDEO_READ_LIMITS.maxOutputBytes })
    // 12.5 ms of 24 kHz PCM16 is 600 bytes past the 44-byte header; shorter clips are refused upstream.
    if (data.byteLength > 44 + 600) {
      audio = { start_seconds: request.start_seconds, end_seconds: request.end_seconds, data: new Uint8Array(data) }
    }
  }
  return { frames, ...(audio !== undefined ? { audio } : {}) }
}
