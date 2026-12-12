import { describe, expect, it, vi } from 'vitest'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../../src/host/common/llm-compat.ts'
import { buildResponsesPayload } from '../../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { parseListing } from '../../../src/host/providers/codex-chatgpt/codex-catalog.ts'
import { listCodexModels, resolveCodexModel } from '../../../src/host/providers/codex-chatgpt/model-catalog.ts'
import { codexModelSupportsAudioInput } from '../../../src/shared/model-catalog.ts'

const WAV = Buffer.from('RIFF$\0\0\0WAVEfmt fake-recording', 'latin1')
const MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00])

function audioBlock(name: string, id: string, mediaType: string, bytes: number): Record<string, unknown> {
  return { type: 'audio', attachment: { attachmentId: id, mediaType, bytes, name, origin: 'dsh-file' } }
}

function audioNotice(...blocks: Record<string, unknown>[]): Record<string, unknown> {
  return { role: 'user', content: blocks, source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice' } }
}

function attachments(files: Record<string, Uint8Array> = { 'sha256:wav': WAV, 'sha256:mp3': MP3 }) {
  return {
    readImage: async () => { throw new Error('unused') },
    readFileStream: vi.fn(async function* (file: { attachmentId: string }) {
      const data = files[file.attachmentId]
      if (data === undefined) throw new Error('missing attachment')
      yield data
    }),
  }
}

function options(model: string, ...extra: Record<string, unknown>[]): GenerateOptions {
  return {
    provider: 'codex-chatgpt',
    model,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'How many beeps are in the attached recording?' }] },
      ...extra,
    ],
  } as unknown as GenerateOptions
}

function userContents(payload: { input: unknown[] }): unknown[][] {
  return payload.input
    .filter((item): item is { role: string; content: unknown[] } => (item as { role?: string }).role === 'user')
    .map(item => item.content)
}

const WAV_URL = 'data:audio/wav;base64,' + WAV.toString('base64')

describe('Codex audio input', () => {
  it('sends a recording the way the official client labels local audio', async () => {
    const store = attachments()
    const payload = await buildResponsesPayload(
      options('gpt-6.3-astra', audioNotice(audioBlock('beeps.wav', 'sha256:wav', 'audio/wav', WAV.byteLength))),
      store,
      {}, null, false, null, 'cache-key',
      { useResponsesLite: true, idNamespace: 'conversation' },
    )
    expect(userContents(payload).at(-1)).toEqual([
      { type: 'input_text', text: '<audio name=[Audio #1] path="beeps.wav">' },
      { type: 'input_audio', audio_url: WAV_URL },
      { type: 'input_text', text: '</audio>' },
    ])
    expect(store.readFileStream).toHaveBeenCalledTimes(1)
  })

  it('numbers several recordings in request order and reads each once', async () => {
    const store = attachments()
    const wav = audioBlock('beeps.wav', 'sha256:wav', 'audio/wav', WAV.byteLength)
    const payload = await buildResponsesPayload(
      options('gpt-6.3-astra',
        audioNotice(wav),
        { role: 'assistant', content: [{ type: 'text', text: 'Four.' }] },
        { role: 'user', content: [{ type: 'text', text: 'And this one?' }] },
        audioNotice(audioBlock('voice "memo".mp3', 'sha256:mp3', 'audio/mpeg', MP3.byteLength), wav)),
      store,
    )
    const labels = userContents(payload).flat()
      .filter((part): part is { type: string; text: string } => (part as { type?: string }).type === 'input_text')
      .map(part => part.text)
      .filter(text => text.startsWith('<audio'))
    expect(labels).toEqual([
      '<audio name=[Audio #1] path="beeps.wav">',
      '<audio name=[Audio #2] path="voice \'memo\'.mp3">',
      '<audio name=[Audio #3] path="beeps.wav">',
    ])
    expect(store.readFileStream).toHaveBeenCalledTimes(2)
  })

  it('states the omission when the selected model cannot hear audio, without reading it', async () => {
    const store = attachments()
    const payload = await buildResponsesPayload(
      options('gpt-6.2-astra', audioNotice(audioBlock('beeps.wav', 'sha256:wav', 'audio/wav', WAV.byteLength))),
      store,
    )
    expect(userContents(payload).at(-1)).toEqual([
      { type: 'input_text', text: '[audio omitted: beeps.wav - the selected model does not accept audio input]' },
    ])
    expect(store.readFileStream).not.toHaveBeenCalled()
  })

  it('states an unreadable recording instead of dropping it', async () => {
    const payload = await buildResponsesPayload(
      options('gpt-6.3-astra', audioNotice(audioBlock('gone.wav', 'sha256:gone', 'audio/wav', 10))),
      attachments(),
    )
    expect(userContents(payload).at(-1)).toEqual([
      { type: 'input_text', text: '[audio unavailable: gone.wav could not be read]' },
    ])
  })

  it('never sends audio that sits in an assistant message', async () => {
    const payload = await buildResponsesPayload(
      options('gpt-6.3-astra', { role: 'assistant', content: [
        { type: 'text', text: 'Noted.' },
        audioBlock('beeps.wav', 'sha256:wav', 'audio/wav', WAV.byteLength),
      ] }),
      attachments(),
    )
    expect(JSON.stringify(payload.input)).not.toContain('input_audio')
  })
})

describe('Codex audio modality', () => {
  it('declares audio for GPT-6.3 Astra only, as the official catalog does', () => {
    expect(codexModelSupportsAudioInput('gpt-6.3-astra')).toBe(true)
    expect(codexModelSupportsAudioInput('gpt-6.2-astra')).toBe(false)
    expect(resolveCodexModel('gpt-6.3-astra').inputModalities).toEqual(['text', 'image', 'audio'])
    expect(listCodexModels().find(model => model.id === 'gpt-6.3-astra')?.inputModalities).toEqual(['text', 'image', 'audio'])
  })

  it('does not let an unknown model inherit audio from the default entry', () => {
    expect(codexModelSupportsAudioInput('gpt-unknown-next')).toBe(false)
    expect(resolveCodexModel('gpt-unknown-next').inputModalities).toEqual(['text', 'image'])
  })

  it('keeps audio from the live listing', () => {
    const [entry] = parseListing({ models: [{ slug: 'gpt-6.3-astra', input_modalities: ['text', 'image', 'audio', 'video'] }] })
    expect(entry?.inputModalities).toEqual(['text', 'image', 'audio'])
  })
})
