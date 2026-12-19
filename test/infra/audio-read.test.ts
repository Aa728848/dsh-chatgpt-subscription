import { afterEach, describe, expect, it } from 'vitest'
import { AUDIO_READ_LIMITS, AudioReadRefusal, normalizeAudioRead } from '../../src/host/common/audio-read.ts'
import { projectAudioReadHistory } from '../../src/host/common/audio-read-history.ts'
import { AUDIO_READ_SUMMARY_PREFIX } from '../../src/host/common/audio-read-tool.ts'
import { offloadOldestRequestAudioByDuration } from '../../src/host/common/audio-request.ts'
import { forgetAudioMetadata, recallAudioDuration, rememberAudioDuration } from '../../src/host/common/audio-metadata.ts'

describe('audio_read range normalization', () => {
  it('uses a short default range and clamps the end to the recording', () => {
    expect(normalizeAudioRead({}, 100)).toEqual({ start_seconds: 0, end_seconds: AUDIO_READ_LIMITS.defaultSpanSeconds })
    expect(normalizeAudioRead({ start_seconds: 90, end_seconds: 200 }, 100)).toEqual({ start_seconds: 90, end_seconds: 100 })
  })

  it('refuses invalid or oversized ranges', () => {
    expect(AUDIO_READ_LIMITS.maxSeconds).toBe(1200)
    expect(() => normalizeAudioRead({ start_seconds: -1 }, 100)).toThrow(AudioReadRefusal)
    expect(() => normalizeAudioRead({ start_seconds: 100 }, 100)).toThrow(/before the end/)
    expect(() => normalizeAudioRead({ start_seconds: 10, end_seconds: 10 }, 100)).toThrow(/after start_seconds/)
    expect(() => normalizeAudioRead({ start_seconds: 0, end_seconds: AUDIO_READ_LIMITS.maxSeconds + 1 }, 2000)).toThrow(/at most/)
  })
})

describe('combined request audio budget', () => {
  afterEach(() => forgetAudioMetadata())

  const audio = (id: string) => ({
    type: 'audio',
    attachment: { attachmentId: id, mediaType: 'audio/mp4', bytes: 4, name: id + '.m4a', origin: 'dsh-file' },
  })

  it('omits the oldest recordings by duration and keeps the newest', () => {
    rememberAudioDuration('old-a', 600)
    rememberAudioDuration('new-b', 600)
    rememberAudioDuration('newest-c', 600)
    const options = { messages: ['old-a', 'new-b', 'newest-c'].map(id => ({ role: 'user', content: [audio(id)] })) }
    const budgeted = offloadOldestRequestAudioByDuration(options as never, 1398)
    expect(JSON.stringify(budgeted.messages[0])).toContain('combined audio budget')
    expect(JSON.stringify(budgeted.messages[1])).toContain('new-b')
    expect(JSON.stringify(budgeted.messages[2])).toContain('newest-c')
  })

  it('keeps projected audio_read spans available to the wire-only duration budget', () => {
    const segment = (id: string) => ({
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: 'call-' + id, content: [
        { type: 'text', text: AUDIO_READ_SUMMARY_PREFIX + JSON.stringify({ audio: 'source', start_seconds: 0, end_seconds: 600 }) },
        audio(id),
      ] }],
    })
    const projected = projectAudioReadHistory({ messages: [segment('first'), segment('second')] } as never)
    expect(recallAudioDuration('first')).toBe(600)
    expect(recallAudioDuration('second')).toBe(600)

    const budgeted = offloadOldestRequestAudioByDuration(projected, 1000, { includeToolResultAudio: false })
    const wire = JSON.stringify(budgeted.messages)
    expect(wire).toContain('combined audio budget')
    expect(wire).toContain('"attachmentId":"second"')
    expect(wire).not.toContain('"attachmentId":"first"')
  })

  it('reads the duration of a tool-returned segment from its summary', () => {
    const segment = (id: string) => ({
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: 'call-' + id, content: [
        { type: 'text', text: AUDIO_READ_SUMMARY_PREFIX + JSON.stringify({ audio: 'source', start_seconds: 0, end_seconds: 600 }) },
        audio(id),
      ] }],
    })
    const options = { messages: [segment('first'), segment('second')] }
    const budgeted = offloadOldestRequestAudioByDuration(options as never, 1000)
    expect(JSON.stringify(budgeted.messages[0])).toContain('combined audio budget')
    expect(JSON.stringify(budgeted.messages[1])).toContain('second')
  })

  it('keeps a single oversized recording for the server to validate', () => {
    rememberAudioDuration('very-long', 1811)
    const options = { messages: [{ role: 'user', content: [audio('very-long')] }] }
    expect(offloadOldestRequestAudioByDuration(options as never, 1398)).toBe(options)
  })
})

describe('audio_read history projection', () => {
  it('moves returned audio from a tool result into a following user message', () => {
    const audio = { type: 'audio', attachment: { attachmentId: 'aud-read', mediaType: 'audio/wav', bytes: 4, name: 'read.wav', origin: 'dsh-file' } }
    const options = {
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'audio_read', arguments: '{}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [
          { type: 'text', text: AUDIO_READ_SUMMARY_PREFIX + '{"audio":"clip"}' },
          audio,
        ] }] },
        { role: 'assistant', content: [{ type: 'text', text: 'next' }] },
      ],
    }

    const projected = projectAudioReadHistory(options as never)
    const result = projected.messages[1]!.content[0] as { content: unknown[] }
    expect(result.content).toHaveLength(1)
    expect(projected.messages).toHaveLength(4)
    expect(projected.messages[2]).toMatchObject({ role: 'user', content: expect.arrayContaining([audio]) })
    expect(JSON.stringify(projected.messages[2])).toContain('audio_read')
    expect(JSON.stringify(options.messages)).toContain('aud-read')
  })
})
