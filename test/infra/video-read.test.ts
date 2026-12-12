import { mkdtemp, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  locateFfmpeg,
  normalizeVideoRead,
  probeVideo,
  readVideoSegment,
  VIDEO_READ_LIMITS,
  VideoReadRefusal,
  type FfmpegTools,
  type VideoMetadata,
} from '../../src/host/common/video-read.ts'
import { createVideoReadTool, parseVideoReadSummary, VIDEO_READ_SUMMARY_PREFIX } from '../../src/host/common/video-read-tool.ts'
import { forgetVideos, rememberVideo, videoIdFor } from '../../src/host/common/video-ids.ts'

const METADATA: VideoMetadata = { duration_seconds: 12, width: 1920, height: 1080, source_fps: 30, has_audio: true }

describe('video read requests', () => {
  it('fills the defaults and clamps the range to the video', () => {
    expect(normalizeVideoRead({}, METADATA)).toEqual({ start_seconds: 0, end_seconds: 10, modalities: ['frames'], fps: 1 })
    expect(normalizeVideoRead({ start_seconds: 8, end_seconds: 30, modalities: ['frames', 'audio'], fps: 2 }, METADATA))
      .toMatchObject({ start_seconds: 8, end_seconds: 12, modalities: ['frames', 'audio'], fps: 2 })
  })

  it('refuses a read it cannot answer in one call, with the reason', () => {
    expect(() => normalizeVideoRead({ start_seconds: 12 }, METADATA)).toThrow(VideoReadRefusal)
    expect(() => normalizeVideoRead({ start_seconds: 0, end_seconds: 12, fps: 8 }, METADATA)).toThrow(/96 frames; one read returns at most 64/)
    expect(() => normalizeVideoRead({ fps: VIDEO_READ_LIMITS.maxFps + 1 }, METADATA)).toThrow(/fps may be at most/)
    expect(() => normalizeVideoRead({ modalities: ['smell'] }, METADATA)).toThrow(/modalities/)
  })

  it('keeps a crop inside the source frame', () => {
    expect(normalizeVideoRead({ crop: { x: 100, y: 50, width: 400, height: 300 } }, METADATA).crop)
      .toEqual({ x: 100, y: 50, width: 400, height: 300 })
    expect(normalizeVideoRead({ crop: { x: 1800, y: 0, width: 400, height: 300 } }, METADATA).crop)
      .toEqual({ x: 1800, y: 0, width: 120, height: 300 })
  })

  it('reads its summary back from the tool text', () => {
    const summary = { video: 'video-abc', start_seconds: 1, end_seconds: 3, fps: 2, frame_timestamps: [1, 1.5, 2, 2.5], audio: null }
    expect(parseVideoReadSummary(VIDEO_READ_SUMMARY_PREFIX + JSON.stringify(summary))).toEqual(summary)
    expect(parseVideoReadSummary('something else')).toBeUndefined()
  })

  it('gives conversation videos short stable ids', () => {
    forgetVideos()
    const ref = { attachmentId: 'sha256:' + 'ab'.repeat(32), mediaType: 'video/mp4', bytes: 10, name: 'clip.mp4', origin: 'dsh-file' as const }
    expect(rememberVideo(ref)).toBe(videoIdFor(ref.attachmentId))
    expect(videoIdFor(ref.attachmentId)).toBe('video-abababababababab')
  })
})

/** ffmpeg is optional on CI hosts; these run wherever it is installed. */
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0

describe.skipIf(!hasFfmpeg)('video reads with the host ffmpeg', () => {
  let directory = ''
  let clip = ''
  let tools: FfmpegTools

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dsh-video-read-test-'))
    clip = join(directory, 'clip.mp4')
    // Four seconds of a test pattern at 320x240/25 fps with a 440 Hz tone.
    const made = spawnSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip,
    ])
    if (made.status !== 0) throw new Error(made.stderr.toString())
    tools = (await locateFfmpeg())!
  })

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('states the metadata a video_metadata_call asks for', async () => {
    const metadata = await probeVideo(tools, clip)
    expect(metadata).toMatchObject({ width: 320, height: 240, source_fps: 25, has_audio: true })
    expect(metadata.duration_seconds).toBeGreaterThan(3.9)
    expect(metadata.duration_seconds).toBeLessThan(4.2)
  })

  it('samples frames at the asked rate before the end and cuts the soundtrack', async () => {
    const metadata = await probeVideo(tools, clip)
    const read = await readVideoSegment(tools, clip, normalizeVideoRead({
      start_seconds: 1, end_seconds: 3, fps: 2, modalities: ['frames', 'audio'],
    }, metadata), metadata)
    expect(read.frames.map(frame => frame.timestamp_seconds)).toEqual([1, 1.5, 2, 2.5])
    for (const frame of read.frames) expect([...frame.data.slice(0, 2)]).toEqual([0xff, 0xd8])
    expect(read.audio?.start_seconds).toBe(1)
    // Two seconds of 24 kHz mono PCM16 plus the 44-byte header.
    expect(read.audio!.data.byteLength).toBeGreaterThan(90_000)
    expect(Buffer.from(read.audio!.data.slice(0, 4)).toString('latin1')).toBe('RIFF')
  })

  it('answers through the tool with stored frames and the soundtrack', async () => {
    forgetVideos()
    const saved: unknown[] = []
    const files = {
      imageLimits: { mediaTypes: ['image/jpeg', 'image/png'] },
      saveImage: vi.fn(async (input: { data: Uint8Array; mediaType: string; name?: string }) => {
        saved.push(input.name)
        return { attachmentId: 'img-' + saved.length, mediaType: input.mediaType, bytes: input.data.byteLength, width: 320, height: 240 }
      }),
      saveFile: vi.fn(async (input: { data: Uint8Array; name?: string }) => ({ attachmentId: 'file-1', name: input.name ?? 'a.wav', bytes: input.data.byteLength })),
      fileHostPath: vi.fn(() => clip),
    }
    const id = rememberVideo({ attachmentId: 'sha256:' + 'cd'.repeat(32), mediaType: 'video/mp4', bytes: 1, name: 'clip.mp4', origin: 'dsh-file' })
    const tool = createVideoReadTool(files as never) as unknown as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>
      output: { render(args: unknown, value: unknown): Array<Record<string, unknown>> }
    }
    const metadata = await tool.execute({ video: id, metadata_only: true }, {})
    expect(metadata.metadata).toMatchObject({ width: 320, height: 240, has_audio: true })

    const value = await tool.execute({ video: id, start_seconds: 0, end_seconds: 2, fps: 1, modalities: ['frames', 'audio'] }, {})
    const blocks = tool.output.render({}, value)
    expect(blocks.map(block => block.type)).toEqual(['text', 'image', 'image', 'audio'])
    expect(parseVideoReadSummary(String(blocks[0]!.text))).toMatchObject({ frame_timestamps: [0, 1], audio: { start_seconds: 0, end_seconds: 2 } })
    expect(blocks[3]).toMatchObject({ type: 'audio', attachment: { attachmentId: 'file-1', mediaType: 'audio/wav', origin: 'dsh-file' } })
  })
})
