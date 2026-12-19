import { describe, expect, it } from 'vitest'
import { audioDataUrlPrefix } from '../../src/host/common/audio.ts'
import { offloadOldestRequestAudio, omitOldestResponseInputAudio, requestAudioPayloadLengths } from '../../src/host/common/audio-request.ts'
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

  it('does not measure audio that the wire cannot carry', () => {
    const options = {
      messages: [
        { role: 'assistant', content: [clip('assistant', 3)] },
        { role: 'user', content: [{ type: 'audio', data: 'x'.repeat(1024) }, clip('real', 3)] },
      ],
    } as unknown as GenerateOptions

    expect(requestAudioPayloadLengths(options)).toEqual([serializedBytes(3)])
    expect(offloadOldestRequestAudio(options, serializedBytes(3))).toBe(options)
  })

  it('ignores text-only tool-result audio when the user recordings fit', () => {
    const real = clip('real', 3)
    const nested = clip('nested', 3)
    const fitting = {
      messages: [
        { role: 'user', content: [real] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [nested] }] },
      ],
    } as unknown as GenerateOptions
    const budget = { includeToolResultAudio: false }

    expect(requestAudioPayloadLengths(fitting, budget)).toEqual([serializedBytes(3)])
    expect(offloadOldestRequestAudio(fitting, serializedBytes(3), budget)).toBe(fitting)

    const newest = clip('newest', 3)
    const over = {
      messages: [
        ...fitting.messages,
        { role: 'user', content: [newest] },
      ],
    } as unknown as GenerateOptions
    const trimmed = offloadOldestRequestAudio(over, serializedBytes(3), budget)
    expect(requestAudioPayloadLengths(trimmed, budget)).toEqual([serializedBytes(3)])
    expect(trimmed.messages[0]!.content[0]!.type).toBe('text')
    const toolResult = trimmed.messages[1]!.content[0] as { content: unknown[] }
    expect(toolResult.content[0]).toBe(nested)
    expect(trimmed.messages[2]!.content[0]).toBe(newest)
  })

  it('removes the oldest framed wire audio only while a newer recording remains', () => {
    const body = {
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: 'developer' }] },
        { role: 'user', content: [
          { type: 'input_text', text: '<audio name=[Audio #1] path="old.wav">' },
          { type: 'input_audio', audio_url: 'data:audio/wav;base64,b2xk' },
          { type: 'input_text', text: '</audio>' },
          { type: 'input_text', text: 'tail' },
        ] },
        { role: 'user', content: [
          { type: 'input_text', text: '<audio>' },
          { type: 'input_audio', audio_url: 'data:audio/wav;base64,bmV3' },
          { type: 'input_text', text: '</audio>' },
        ] },
      ],
    }

    const reduced = omitOldestResponseInputAudio(body)
    expect(reduced).toBeDefined()
    const first = (reduced!.input as Array<{ content: Array<Record<string, unknown>> }>)[1]!.content
    expect(first).toHaveLength(2)
    expect(first[0]).toMatchObject({ type: 'input_text' })
    expect(String(first[0]!.text)).toContain('combined audio budget')
    expect(first[1]).toEqual({ type: 'input_text', text: 'tail' })
    expect(JSON.stringify(reduced)).toContain('bmV3')
    expect(JSON.stringify(body)).toContain('b2xk')
    expect(reduced!.input).not.toBe(body.input)

    const final = (reduced!.input as Array<{ content: unknown[] }>)[2]!.content
    expect(omitOldestResponseInputAudio({ ...body, input: [{ role: 'user', content: final }] })).toBeUndefined()
    expect(body.input).toHaveLength(3)
  })

  it('bounds deeply nested tool results during measurement and replacement', () => {
    let nested: unknown[] = [{ type: 'tool-result', toolCallId: 'call_0', content: [clip('deep', 3)] }]
    for (let index = 1; index < 20_000; index += 1) {
      nested = [{ type: 'tool-result', toolCallId: 'call_' + index, content: nested }]
    }
    const deepOnly = { messages: [{ role: 'user', content: nested }] } as unknown as GenerateOptions
    expect(requestAudioPayloadLengths(deepOnly)).toEqual([])
    expect(offloadOldestRequestAudio(deepOnly, 1)).toBe(deepOnly)

    const withRootAudio = {
      messages: [{ role: 'user', content: [...nested, clip('root', 3)] }],
    } as unknown as GenerateOptions
    expect(requestAudioPayloadLengths(withRootAudio)).toEqual([serializedBytes(3)])
    const trimmed = offloadOldestRequestAudio(withRootAudio, 1)
    expect(trimmed).not.toBe(withRootAudio)
    expect(trimmed.messages[0]!.content.at(-1)!.type).toBe('text')
  })
})
