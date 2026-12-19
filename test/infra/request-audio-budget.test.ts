import { describe, expect, it } from 'vitest'
import { audioDataUrlPrefix } from '../../src/host/common/audio.ts'
import { offloadOldestRequestAudio, requestAudioPayloadLengths } from '../../src/host/common/audio-request.ts'
import type { GenerateOptions } from '../../src/host/common/llm-compat.ts'

function clip(id: string, bytes: number): Record<string, unknown> {
  return { type: 'audio', attachment: { attachmentId: id, mediaType: 'audio/wav', bytes, name: id + '.wav', origin: 'dsh-file' } }
}

function serializedBytes(bytes: number): number {
  return audioDataUrlPrefix('audio/wav').length + Math.ceil(bytes / 3) * 4
}

describe('request audio budget', () => {
  it('measures serialized data URLs across user messages and tool results', () => {
    const options = {
      messages: [
        { role: 'user', content: [clip('one', 3)] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [clip('two', 3)] }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ignored' }] },
      ],
    } as unknown as GenerateOptions

    expect(requestAudioPayloadLengths(options)).toEqual([serializedBytes(3), serializedBytes(3)])
  })

  it('omits the oldest audio occurrences, recursively, until the whole request fits', () => {
    const options = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'first' }, clip('one', 3)] },
        { role: 'user', content: [
          { type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'before' }, clip('two', 3)] },
          { type: 'text', text: 'after' },
        ] },
        { role: 'user', content: [clip('three', 3)] },
      ],
    } as unknown as GenerateOptions

    const trimmed = offloadOldestRequestAudio(options, serializedBytes(3))
    expect(requestAudioPayloadLengths(trimmed)).toEqual([serializedBytes(3)])
    expect(JSON.stringify(trimmed.messages)).toContain('[audio omitted to keep the request within its size budget')
    expect((trimmed.messages[0]!.content[1] as { type: string }).type).toBe('text')
    const nested = trimmed.messages[1]!.content[0] as { content: Array<{ type: string }> }
    expect(nested.content[1]!.type).toBe('text')
    expect((trimmed.messages[2]!.content[0] as { type: string }).type).toBe('audio')
    expect(requestAudioPayloadLengths(options)).toHaveLength(3)
  })

  it('leaves requests already within budget unchanged', () => {
    const options = {
      messages: [{ role: 'user', content: [clip('one', 3)] }],
    } as unknown as GenerateOptions

    expect(offloadOldestRequestAudio(options, serializedBytes(3))).toBe(options)
  })
})
