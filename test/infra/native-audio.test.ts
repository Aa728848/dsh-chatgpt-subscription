import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  audioDataUrlPrefix,
  audioMediaTypeForFileName,
  MAX_INLINE_AUDIO_URL_BYTES,
  maxInlineAudioFileBytes,
  type AudioAttachmentRef,
} from '../../src/host/common/audio.ts'
import { collectNativeAudioBlocks, readNativeAudioFile } from '../../src/host/common/native-audio.ts'
import { installNativeAudioAdmission, type NativeAudioAdmissionDependencies } from '../../src/host/common/native-audio-admission.ts'
import { forgetAudios, recallAudio } from '../../src/host/common/audio-ids.ts'
import { forgetAudioMetadata, recallAudioDuration } from '../../src/host/common/audio-metadata.ts'

const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])
const ID = 'sha256:' + 'c'.repeat(64)

function fileMessage(name = 'beeps.wav', bytes = WAV.byteLength, attachmentId = ID): Record<string, unknown> {
  return {
    role: 'user',
    content: [{ type: 'file', attachment: { attachmentId, name, bytes } }],
  }
}

function blocksOf(message: Record<string, unknown> | undefined, type: string): Record<string, unknown>[] {
  const content = message?.content
  if (!Array.isArray(content)) return []
  return content.filter(block => (block as { type?: string }).type === type) as Record<string, unknown>[]
}

describe('native audio projection', () => {
  it('maps the containers the Responses API accepts and nothing else', () => {
    expect(audioMediaTypeForFileName('a.WAV')).toBe('audio/wav')
    expect(audioMediaTypeForFileName('a.mp3')).toBe('audio/mpeg')
    expect(audioMediaTypeForFileName('a.m4a')).toBe('audio/mp4')
    expect(audioMediaTypeForFileName('a.webm')).toBe('audio/webm')
    expect(audioMediaTypeForFileName('a.ogg')).toBe('audio/ogg')
    // Raw PCM needs a sample rate that a file name cannot state.
    expect(audioMediaTypeForFileName('a.pcm')).toBeUndefined()
    expect(audioMediaTypeForFileName('a.txt')).toBeUndefined()
  })

  it('sizes the per-file limit so the whole data URL fits 50 MiB', () => {
    for (const mediaType of ['audio/wav', 'audio/mpeg', 'audio/mp4']) {
      const max = maxInlineAudioFileBytes(mediaType)
      const urlBytes = (bytes: number) => audioDataUrlPrefix(mediaType).length + Math.ceil(bytes / 3) * 4
      expect(urlBytes(max)).toBeLessThanOrEqual(MAX_INLINE_AUDIO_URL_BYTES)
      expect(urlBytes(max + 3)).toBeGreaterThan(MAX_INLINE_AUDIO_URL_BYTES)
    }
  })

  it('collects one audio block from the file block without editing the user message', () => {
    const original = fileMessage()
    const { blocks, oversized } = collectNativeAudioBlocks([original])
    expect(oversized).toEqual([])
    expect(blocks).toEqual([{
      name: 'beeps.wav',
      attachment: { attachmentId: ID, mediaType: 'audio/wav', bytes: WAV.byteLength, name: 'beeps.wav', origin: 'dsh-file' },
    }])
    expect(original).toEqual(fileMessage())
  })

  it('skips files that already have an audio block, and files that are not audio', () => {
    const withAudio = { ...fileMessage(), content: [
      ...(fileMessage().content as unknown[]),
      { type: 'audio', attachment: { attachmentId: ID } },
    ] }
    expect(collectNativeAudioBlocks([withAudio, fileMessage('notes.pdf', 10, 'sha256:' + 'd'.repeat(64))]))
      .toEqual({ blocks: [], oversized: [] })
  })

  it('reports a recording too large to inline instead of widening it', () => {
    const max = maxInlineAudioFileBytes('audio/mpeg')
    const { blocks, oversized } = collectNativeAudioBlocks([fileMessage('call.mp3', max + 1)])
    expect(blocks).toEqual([])
    expect(oversized).toEqual([{
      name: 'call.mp3', bytes: max + 1, maxBytes: max,
      attachment: { attachmentId: ID, mediaType: 'audio/mpeg', bytes: max + 1, name: 'call.mp3', origin: 'dsh-file' },
    }])
  })
})

describe('native audio admission', () => {
  afterEach(() => { forgetAudios(); forgetAudioMetadata() })
  function context(
    info: { inputModalities?: readonly string[] } = { inputModalities: ['text', 'image', 'audio'] },
    dependencies?: NativeAudioAdmissionDependencies,
  ) {
    let listener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const resolve = vi.fn(async () => info)
    const ctx = {
      on: vi.fn((_event: string, value: typeof listener) => {
        listener = value
        return () => undefined
      }),
    }
    installNativeAudioAdmission(ctx, ['codex-chatgpt', 'chatgpt-api', 'sub2api'], resolve, dependencies)
    return { listener: listener!, resolve }
  }

  async function admit(listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>, provider: string, message: Record<string, unknown>) {
    return await listener({
      modelSelection: { provider, model: 'gpt-6.3-astra' },
      messages: [message],
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [message] })) as { kind: string; messages: Record<string, unknown>[] }
  }

  it('adds a tool label without attaching an audio block for a route whose model declares audio', async () => {
    const { listener } = context()
    const message = fileMessage()
    const decision = await admit(listener, 'codex-chatgpt', message)
    expect(decision.messages).toHaveLength(2)
    expect(decision.messages[0]).toEqual(message)
    expect(blocksOf(decision.messages[1], 'audio')).toEqual([])
    const text = String(blocksOf(decision.messages[1], 'text')[0]?.text ?? '')
    expect(text).toContain('<audio id="audio-')
    expect(text).toContain('audio_read')
    const id = text.match(/id="([^"]+)"/)?.[1]
    expect(id !== undefined ? recallAudio(id)?.attachmentId : undefined).toBe(ID)
    expect(decision.messages[1]?.source).toMatchObject({ form: 'notice', summary: 'Audio is available through audio_read.' })
  })

  it('serves the ChatGPT API line through the same table', async () => {
    const { listener } = context()
    const decision = await admit(listener, 'chatgpt-api', fileMessage())
    expect(blocksOf(decision.messages.at(-1), 'audio')).toHaveLength(0)
    expect(blocksOf(decision.messages.at(-1), 'text')[0]?.text).toContain('audio_read')
  })

  it('leaves the step alone for a model without audio input', async () => {
    const { listener } = context({ inputModalities: ['text', 'image'] })
    const message = fileMessage()
    expect(await admit(listener, 'codex-chatgpt', message)).toEqual({ kind: 'enter', messages: [message] })
  })

  it('does not ask a route outside the table, nor any route without an audio file', async () => {
    const { listener, resolve } = context()
    const message = fileMessage()
    expect(await admit(listener, 'kimi-code', message)).toEqual({ kind: 'enter', messages: [message] })
    const pdf = fileMessage('notes.pdf')
    expect(await admit(listener, 'codex-chatgpt', pdf)).toEqual({ kind: 'enter', messages: [pdf] })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('labels an oversized recording so the model can request a shorter slice', async () => {
    const { listener } = context()
    const max = maxInlineAudioFileBytes('audio/wav')
    const decision = await admit(listener, 'codex-chatgpt', fileMessage('long.wav', max + 1))
    expect(blocksOf(decision.messages.at(-1), 'audio')).toEqual([])
    const text = blocksOf(decision.messages.at(-1), 'text')[0]?.text
    expect(text).toContain('audio_read')
    expect(text).toContain('long.wav')
  })

  it('puts prefetched duration in the label so metadata_only is not mandatory', async () => {
    const probe = vi.fn(async () => ({
      duration_seconds: 12.5, codec: 'pcm_s16le', sample_rate: 44100, channels: 1, format: 'wav',
    }))
    const { listener } = context(undefined, { probe })
    const decision = await admit(listener, 'sub2api', fileMessage())
    const text = String(blocksOf(decision.messages.at(-1), 'text')[0]?.text ?? '')
    expect(text).toContain('duration_seconds="12.5"')
    expect(text).not.toContain('metadata_only=true first')
    expect(probe).toHaveBeenCalledTimes(1)
    expect(recallAudioDuration(ID)).toBe(12.5)
  })

  it('does not repeat a label already present in the conversation', async () => {
    const { listener } = context()
    const message = fileMessage()
    const first = await admit(listener, 'sub2api', message)
    const second = await listener({
      modelSelection: { provider: 'sub2api', model: 'gpt-6.3-astra' },
      messages: first.messages,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: first.messages })) as { messages: unknown[] }
    expect(second.messages).toHaveLength(first.messages.length)
  })

  it('preserves a rejected step', async () => {
    const { listener } = context()
    const message = fileMessage()
    await expect(listener({
      modelSelection: { provider: 'codex-chatgpt', model: 'gpt-6.3-astra' },
      messages: [message],
    }, async () => ({ kind: 'reject' }))).resolves.toEqual({ kind: 'reject' })
  })
})

describe('native audio reader', () => {
  function ref(overrides: Partial<AudioAttachmentRef> = {}): AudioAttachmentRef {
    return { attachmentId: ID, mediaType: 'audio/wav', bytes: WAV.byteLength, name: 'beeps.wav', origin: 'dsh-file', ...overrides }
  }

  function store(chunks: Uint8Array[] = [WAV]) {
    return {
      async *readFileStream() {
        for (const chunk of chunks) yield chunk
      },
    }
  }

  it('reads the harness-stored bytes and keeps the media type', async () => {
    const value = await readNativeAudioFile(store([WAV.slice(0, 5), WAV.slice(5)]), ref())
    expect(value).toEqual({ data: WAV, mediaType: 'audio/wav' })
  })

  it('refuses a file that could not be sent inline, before reading it', async () => {
    const read = vi.fn()
    await expect(readNativeAudioFile({ readFileStream: read } as never, ref({ bytes: maxInlineAudioFileBytes('audio/wav') + 1 })))
      .rejects.toThrow(/inline recording may use/)
    expect(read).not.toHaveBeenCalled()
  })

  it('refuses a reference that did not come from a DSH file attachment', async () => {
    await expect(readNativeAudioFile(store(), ref({ origin: undefined }))).rejects.toThrow(/no dsh-file origin/)
  })
})
