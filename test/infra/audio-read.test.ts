import { describe, expect, it } from 'vitest'
import { AUDIO_READ_LIMITS, AudioReadRefusal, normalizeAudioRead } from '../../src/host/common/audio-read.ts'
import { projectAudioReadHistory } from '../../src/host/common/audio-read-history.ts'
import { AUDIO_READ_SUMMARY_PREFIX } from '../../src/host/common/audio-read-tool.ts'

describe('audio_read range normalization', () => {
  it('uses a short default range and clamps the end to the recording', () => {
    expect(normalizeAudioRead({}, 100)).toEqual({ start_seconds: 0, end_seconds: AUDIO_READ_LIMITS.defaultSpanSeconds })
    expect(normalizeAudioRead({ start_seconds: 90, end_seconds: 200 }, 100)).toEqual({ start_seconds: 90, end_seconds: 100 })
  })

  it('refuses invalid or oversized ranges', () => {
    expect(() => normalizeAudioRead({ start_seconds: -1 }, 100)).toThrow(AudioReadRefusal)
    expect(() => normalizeAudioRead({ start_seconds: 100 }, 100)).toThrow(/before the end/)
    expect(() => normalizeAudioRead({ start_seconds: 10, end_seconds: 10 }, 100)).toThrow(/after start_seconds/)
    expect(() => normalizeAudioRead({ start_seconds: 0, end_seconds: AUDIO_READ_LIMITS.maxSeconds + 1 }, 1000)).toThrow(/at most/)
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
