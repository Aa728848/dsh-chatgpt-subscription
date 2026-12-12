import { describe, expect, it } from 'vitest'
import { installNativeAudioAdmission } from '../../../src/host/common/native-audio-admission.ts'

function harness(modalities: readonly string[]) {
  let listener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  installNativeAudioAdmission({
    on(_event: string, value: typeof listener) { listener = value; return () => undefined },
  }, { 'chatgpt-api': 1024 }, async () => ({ inputModalities: modalities }))
  if (listener === undefined) throw new Error('admission hook was not installed')
  return listener
}

const messages = [{
  role: 'user',
  content: [{ type: 'file', attachment: { attachmentId: 'audio-1', name: 'clip.mp3', bytes: 3 } }],
}]

describe('native audio admission', () => {
  it('adds an audio block only when the selected model declares audio', async () => {
    const listener = harness(['text', 'audio'])
    const decision = await listener({
      modelSelection: { provider: 'chatgpt-api', model: 'gpt-6.3-astra' },
      messages,
    }, async () => ({ kind: 'enter', messages }))
    expect(decision).toMatchObject({ kind: 'enter' })
    const added = (decision as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages[1]
    expect(added?.content[0]).toEqual({
      type: 'audio',
      attachment: { attachmentId: 'audio-1', mediaType: 'audio/mpeg', bytes: 3, name: 'clip.mp3', origin: 'dsh-file' },
    })
  })

  it('leaves a text/image model request untouched', async () => {
    const listener = harness(['text', 'image'])
    const decision = await listener({
      modelSelection: { provider: 'chatgpt-api', model: 'gpt-6.2-sol' },
      messages,
    }, async () => ({ kind: 'enter', messages }))
    expect(decision).toEqual({ kind: 'enter', messages })
  })
})
