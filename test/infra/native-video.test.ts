import { describe, expect, it, vi } from 'vitest'
import {
  collectNativeVideoBlocks,
  readNativeVideoFile,
  videoMediaTypeForFileName,
} from '../../src/host/common/native-video.ts'
import { installNativeVideoAdmission } from '../../src/host/common/native-video-admission.ts'
import type { VideoAttachmentRef } from '../../src/host/common/video.ts'

const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])

function fileMessage(name = 'clip.mp4', bytes = MP4.byteLength): Record<string, unknown> {
  return {
    role: 'user',
    content: [{
      type: 'file',
      attachment: { attachmentId: 'sha256:' + 'a'.repeat(64), name, bytes },
    }],
  }
}

function videoBlock(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const content = message.content
  if (!Array.isArray(content)) return undefined
  return content.find(block => (block as { type?: string }).type === 'video') as Record<string, unknown> | undefined
}

describe('native video projection', () => {
  it('collects one video block from the file block without editing the user message', () => {
    const original = fileMessage()
    const blocks = collectNativeVideoBlocks([original], 1024)

    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({
      name: 'clip.mp4',
      attachment: {
        attachmentId: 'sha256:' + 'a'.repeat(64),
        mediaType: 'video/mp4',
        bytes: MP4.byteLength,
        name: 'clip.mp4',
        origin: 'dsh-file',
      },
    })
    expect(original).toEqual(fileMessage())
  })

  it('is idempotent once the same file already has a video block', () => {
    const withVideo = { ...fileMessage(), content: [
      ...(fileMessage().content as unknown[]),
      { type: 'video', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64) } },
    ] }
    expect(collectNativeVideoBlocks([withVideo], 1024)).toEqual([])
  })

  it('leaves non-video and oversized files alone', () => {
    const pdf = fileMessage('notes.pdf')
    const oversized = fileMessage('large.mp4', 2048)
    expect(collectNativeVideoBlocks([pdf, oversized], 1024)).toEqual([])
  })

  it('maps the containers the two video routes share', () => {
    expect(videoMediaTypeForFileName('a.MP4')).toBe('video/mp4')
    expect(videoMediaTypeForFileName('a.webm')).toBe('video/webm')
    expect(videoMediaTypeForFileName('a.txt')).toBeUndefined()
  })
})

describe('native video admission', () => {
  function context(
    info: { inputModalities?: readonly string[] } = { inputModalities: ['text', 'video'] },
    limits: Record<string, number> = { 'kimi-code': 1024 },
  ) {
    let listener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const ctx = {
      on: vi.fn((_event: string, value: typeof listener) => {
        listener = value
        return () => undefined
      }),
    }
    installNativeVideoAdmission(ctx, limits, async () => info)
    return { ctx, listener: listener! }
  }

  it('adds a video block for a video-capable route', async () => {
    const { listener } = context()
    const message = fileMessage()
    const decision = await listener({
      modelSelection: { provider: 'kimi-code', model: 'k3' },
      messages: [message],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [message] })) as { messages: Record<string, unknown>[] }

    expect(decision.messages).toHaveLength(2)
    expect(decision.messages[0]).toEqual(message)
    expect(videoBlock(decision.messages[1]!)).toBeDefined()
    expect(decision.messages[1]?.source).toMatchObject({ form: 'notice' })
  })

  it('does not widen a route outside the limit table', async () => {
    const { listener } = context()
    const message = fileMessage()
    const decision = await listener({
      modelSelection: { provider: 'other-provider', model: 'model' },
      messages: [message],
    }, async () => ({ kind: 'enter', messages: [message] }))
    expect(decision).toEqual({ kind: 'enter', messages: [message] })
  })

  it('widens MiniMax through its own limit entry', async () => {
    const { listener } = context({ inputModalities: ['text', 'video'] }, { 'minimax-code': 1024 })
    const message = fileMessage()
    const decision = await listener({
      modelSelection: { provider: 'minimax-code', model: 'MiniMax-M3' },
      messages: [message],
    }, async () => ({ kind: 'enter', messages: [message] })) as { messages: Record<string, unknown>[] }
    expect(videoBlock(decision.messages.at(-1)!)).toBeDefined()
  })

  it('does not widen when the selected model has no video modality', async () => {
    const { listener } = context({ inputModalities: ['text', 'image'] })
    const message = fileMessage()
    const decision = await listener({
      modelSelection: { provider: 'kimi-code', model: 'k3-256k' },
      messages: [message],
    }, async () => ({ kind: 'enter', messages: [message] }))
    expect(decision).toEqual({ kind: 'enter', messages: [message] })
  })

  it('preserves a rejected step', async () => {
    const { listener } = context()
    const message = fileMessage()
    await expect(listener({
      modelSelection: { provider: 'kimi-code', model: 'k3' },
      messages: [message],
    }, async () => ({ kind: 'reject' }))).resolves.toEqual({ kind: 'reject' })
  })
})

describe('native video reader', () => {
  function ref(overrides: Partial<VideoAttachmentRef> = {}): VideoAttachmentRef {
    return {
      attachmentId: 'sha256:' + 'b'.repeat(64),
      mediaType: 'video/mp4',
      bytes: MP4.byteLength,
      name: 'clip.mp4',
      origin: 'dsh-file',
      ...overrides,
    }
  }

  function store(chunks: Uint8Array[] = [MP4]) {
    return {
      async *readFileStream() {
        for (const chunk of chunks) yield chunk
      },
    }
  }

  it('reads the harness-stored bytes and preserves the media type', async () => {
    const value = await readNativeVideoFile(store(), ref(), 1024)
    expect(value.data).toEqual(MP4)
    expect(value.mediaType).toBe('video/mp4')
  })

  it('refuses an oversized native file before reading it', async () => {
    await expect(readNativeVideoFile(store(), ref({ bytes: 2048 }), 1024))
      .rejects.toThrow(/above the 1024-byte limit/)
  })

  it('refuses a reference that did not come from a DSH file attachment', async () => {
    await expect(readNativeVideoFile(store(), ref({ origin: undefined }), 1024))
      .rejects.toThrow(/no dsh-file origin/)
  })
})
