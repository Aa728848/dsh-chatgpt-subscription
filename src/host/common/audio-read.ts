/** Audio metadata and range slicing for the on-demand `audio_read` tool. */

import { mkdtemp, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { MAX_AUDIO_SECONDS, audioMediaTypeForFileName, maxInlineAudioFileBytes, type AudioAttachmentRef } from './audio.ts'
import { recallAudio } from './audio-ids.ts'
import { locateFfmpeg, runMediaCommand, type FfmpegTools } from './video-read.ts'
import { rememberAudioMetadata } from './audio-metadata.ts'

export const AUDIO_READ_LIMITS = {
  defaultSpanSeconds: 30,
  maxSeconds: MAX_AUDIO_SECONDS,
  timeoutMs: 120_000,
  probeTimeoutMs: 30_000,
  probeMaxBytes: 4 * 1024 * 1024,
  commandMaxBytes: 1024 * 1024,
  metadataPrefetchMs: 1_500,
} as const

export class AudioReadRefusal extends Error {}

export interface AudioMetadata {
  duration_seconds: number
  codec: string | null
  sample_rate: number | null
  channels: number | null
  format: string | null
}

export interface AudioReadRequest {
  start_seconds: number
  end_seconds: number
}

export type AudioReadStore = Partial<Pick<AttachmentStore, 'fileHostPath' | 'readFileStream'>>

export interface ResolvedAudioSource {
  path: string
  extension: string
  mediaType: string
  cleanup?: () => Promise<void>
}

async function cleanupFiles(paths: readonly string[], directory: string): Promise<void> {
  for (const path of paths) await unlink(path).catch(() => undefined)
  await rmdir(directory).catch(() => undefined)
}

export async function resolveAudioAttachment(ref: AudioAttachmentRef, files: AudioReadStore, signal?: AbortSignal): Promise<ResolvedAudioSource> {
  const name = ref.name ?? 'audio'
  const mediaType = audioMediaTypeForFileName(name)
  if (mediaType === undefined) throw new AudioReadRefusal('The recording has an unsupported audio container.')
  const extension = extname(name).toLowerCase()
  const file = { attachmentId: ref.attachmentId, name, bytes: ref.bytes } as FileAttachmentRef
  const hostPath = files.fileHostPath?.(file)
  if (hostPath !== undefined) return { path: hostPath, extension, mediaType }
  if (files.readFileStream === undefined) throw new AudioReadRefusal('The recording is stored where this host cannot read it.')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-audio-source-'))
  const path = join(directory, 'source' + extension)
  try {
    const chunks: Uint8Array[] = []
    let total = 0
    for await (const chunk of files.readFileStream(file, signal)) {
      total += chunk.byteLength
      chunks.push(chunk)
    }
    if (total === 0) throw new AudioReadRefusal('The recording is empty.')
    await writeFile(path, Buffer.concat(chunks))
    return { path, extension, mediaType, cleanup: () => cleanupFiles([path], directory) }
  } catch (error) {
    await cleanupFiles([path], directory)
    throw error
  }
}

export async function resolveAudioSource(audio: string, files: AudioReadStore, signal?: AbortSignal): Promise<ResolvedAudioSource> {
  const value = audio.trim()
  const ref = recallAudio(value)
  if (ref !== undefined) return resolveAudioAttachment(ref, files, signal)
  if (isAbsolute(value)) {
    const info = await stat(value).catch(() => undefined)
    if (info?.isFile() !== true) throw new AudioReadRefusal(`No audio file at ${value}.`)
    const mediaType = audioMediaTypeForFileName(value)
    if (mediaType === undefined) throw new AudioReadRefusal('The file has an unsupported audio container.')
    return { path: value, extension: extname(value).toLowerCase(), mediaType }
  }
  throw new AudioReadRefusal(`Unknown audio "${value}". Use the id from an <audio ... id="..."> label, or an absolute file path.`)
}

/** Best-effort metadata probe for labels; a slow or unavailable probe must not block the turn. */
export async function prefetchAudioMetadata(
  ref: AudioAttachmentRef,
  files: AudioReadStore,
  parentSignal?: AbortSignal,
  timeoutMs: number = AUDIO_READ_LIMITS.metadataPrefetchMs,
): Promise<AudioMetadata | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const abortFromParent = (): void => controller.abort()
  if (parentSignal?.aborted === true) controller.abort()
  else if (typeof parentSignal?.addEventListener === 'function') parentSignal.addEventListener('abort', abortFromParent, { once: true })
  let source: ResolvedAudioSource | undefined
  try {
    const tools = await locateFfmpeg()
    if (tools === undefined || controller.signal.aborted) return undefined
    source = await resolveAudioAttachment(ref, files, controller.signal)
    const metadata = await probeAudio(tools, source.path, controller.signal)
    rememberAudioMetadata(ref.attachmentId, metadata)
    return metadata
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    if (typeof parentSignal?.removeEventListener === 'function') parentSignal.removeEventListener('abort', abortFromParent)
    await source?.cleanup?.()
  }
}

function finitePositive(value: unknown): number | undefined {
  const number = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : undefined
  return number !== undefined && Number.isFinite(number) && number > 0 ? number : undefined
}

export async function probeAudio(tools: FfmpegTools, path: string, signal?: AbortSignal): Promise<AudioMetadata> {
  const output = await runMediaCommand(tools.ffprobe, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path,
  ], { signal, timeoutMs: AUDIO_READ_LIMITS.probeTimeoutMs, maxBytes: AUDIO_READ_LIMITS.probeMaxBytes })
  const parsed = JSON.parse(output.toString('utf8')) as {
    streams?: Array<Record<string, unknown>>
    format?: Record<string, unknown>
  }
  const stream = (parsed.streams ?? []).find(item => item.codec_type === 'audio')
  if (stream === undefined) throw new AudioReadRefusal('The file has no audio stream.')
  const duration = finitePositive(parsed.format?.duration) ?? finitePositive(stream.duration)
  if (duration === undefined) throw new AudioReadRefusal('The audio does not state its duration.')
  return {
    duration_seconds: Math.round(duration * 1000) / 1000,
    codec: typeof stream.codec_name === 'string' ? stream.codec_name : null,
    sample_rate: finitePositive(stream.sample_rate) ?? null,
    channels: finitePositive(stream.channels) ?? null,
    format: typeof parsed.format?.format_name === 'string' ? parsed.format.format_name : null,
  }
}

export function normalizeAudioRead(raw: { start_seconds?: number; end_seconds?: number }, duration: number): AudioReadRequest {
  const requestedStart = raw.start_seconds ?? 0
  if (!Number.isFinite(requestedStart) || requestedStart < 0) throw new AudioReadRefusal('start_seconds must be a non-negative number.')
  if (requestedStart >= duration) throw new AudioReadRefusal('start_seconds must be before the end of the recording.')
  const requestedEnd = raw.end_seconds ?? Math.min(duration, requestedStart + AUDIO_READ_LIMITS.defaultSpanSeconds)
  if (!Number.isFinite(requestedEnd)) throw new AudioReadRefusal('end_seconds must be a number.')
  const end = Math.min(duration, requestedEnd)
  if (end <= requestedStart) throw new AudioReadRefusal('end_seconds must be after start_seconds.')
  if (end - requestedStart > AUDIO_READ_LIMITS.maxSeconds) {
    throw new AudioReadRefusal(`One read returns at most ${AUDIO_READ_LIMITS.maxSeconds} s of audio; ask for a shorter range.`)
  }
  return { start_seconds: Math.round(requestedStart * 1000) / 1000, end_seconds: Math.round(end * 1000) / 1000 }
}

export async function readAudioSegment(
  tools: FfmpegTools,
  source: ResolvedAudioSource,
  request: AudioReadRequest,
  signal?: AbortSignal,
): Promise<{ data: Buffer; name: string; mediaType: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-audio-slice-'))
  const name = `audio-read-${request.start_seconds.toFixed(3)}-${request.end_seconds.toFixed(3)}${source.extension}`
  const output = join(directory, name)
  try {
    await runMediaCommand(tools.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-ss', String(request.start_seconds), '-i', source.path,
      '-t', String(request.end_seconds - request.start_seconds), '-vn', '-c:a', 'copy', '-y', output,
    ], { signal, timeoutMs: AUDIO_READ_LIMITS.timeoutMs, maxBytes: AUDIO_READ_LIMITS.commandMaxBytes })
    const data = await readFile(output)
    if (data.byteLength === 0) throw new AudioReadRefusal('The audio range is empty.')
    if (data.byteLength > maxInlineAudioFileBytes(source.mediaType)) {
      throw new AudioReadRefusal('That range is too large to return in one read; ask for a shorter range.')
    }
    return { data, name, mediaType: source.mediaType }
  } finally {
    await cleanupFiles([output], directory)
  }
}
