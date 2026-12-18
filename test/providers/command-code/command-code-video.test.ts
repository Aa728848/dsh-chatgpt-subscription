import { afterEach, describe, expect, it } from 'vitest'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { setVideoReadAvailable, setVideoReadProviders, VIDEO_READ_SUMMARY_PREFIX, VIDEO_READ_TOOL_NAME } from '../../../src/host/common/video-read-tool.ts'
import { projectVideoReadHistory } from '../../../src/host/common/video-read-history.ts'
import { forgetVideos } from '../../../src/host/common/video-ids.ts'
import { buildOpenAIRequest, buildResponsesRequest } from '../../../src/host/providers/command-code/mapper.ts'
import { inputModalitiesFor } from '../../../src/host/providers/command-code/types.ts'
import { CommandCodeAdapter } from '../../../src/host/providers/command-code/adapter.ts'
import { codexModelSupportsVideoRead } from '../../../src/shared/model-catalog.ts'

const videoBlock = { type: 'video', attachment: { attachmentId: 'sha256:video', mediaType: 'video/mp4', bytes: 1234, name: 'clip.mp4', origin: 'dsh-file' } }
const frame = { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/jpeg', bytes: 3, width: 2, height: 2 } }
const audio = { type: 'audio', attachment: { attachmentId: 'aud-1', mediaType: 'audio/wav', bytes: 4, name: 'clip.wav', origin: 'dsh-file' } }

afterEach(() => {
  setVideoReadAvailable(false)
  setVideoReadProviders(undefined)
  forgetVideos()
})

describe('Command Code GPT-6.3 Astra video', () => {
  it('recognizes vendor-prefixed GPT-6.3 Astra ids without inheriting suffixes', () => {
    expect(codexModelSupportsVideoRead('gpt-6.3-astra')).toBe(true)
    expect(codexModelSupportsVideoRead('openai/gpt-6.3-astra')).toBe(true)
    expect(codexModelSupportsVideoRead('gpt-6.3-astra:free')).toBe(false)
  })

  it('declares video only when Command Code is in the host allowlist', () => {
    setVideoReadAvailable(true)
    setVideoReadProviders(['command-code'])
    expect(inputModalitiesFor('gpt-6.3-astra')).toEqual(['text', 'image', 'video'])
    expect(inputModalitiesFor('deepseek/deepseek-v4.1-flash')).toEqual(['text', 'image'])
    setVideoReadProviders([])
    expect(inputModalitiesFor('gpt-6.3-astra')).toEqual(['text', 'image'])
  })

  it('moves video_read frames out of the tool result for both Command Code wires', () => {
    setVideoReadAvailable(true)
    setVideoReadProviders(['command-code'])
    const options = {
      provider: 'command-code', model: 'gpt-6.3-astra', tools: [{ name: VIDEO_READ_TOOL_NAME }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Look at the clip.' }, videoBlock] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: VIDEO_READ_TOOL_NAME, arguments: '{}' }] },
        { role: 'user', source: { kind: 'tool', callId: 'call_1' }, content: [{ type: 'tool-result', toolCallId: 'call_1', content: [
          { type: 'text', text: VIDEO_READ_SUMMARY_PREFIX + '{}' }, frame, audio,
        ] }] },
      ],
    } as unknown as GenerateOptions
    const projected = projectVideoReadHistory(options, true)
    const serialized = JSON.stringify(projected)
    expect(serialized).toContain('<video name=[Video #1]')
    expect(serialized).not.toContain('"type":"video"')
    expect(projected.messages.at(-1)?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'image' }), expect.objectContaining({ type: 'audio' }),
    ]))
    const images = new Map([['img-1', { kind: 'inline' as const, mediaType: 'image/jpeg', data: '/9j/' }]])
    const openai = JSON.stringify(buildOpenAIRequest(projected, images))
    const responses = JSON.stringify(buildResponsesRequest(projected, images))
    expect(openai).toContain('data:image/jpeg;base64,/9j/')
    expect(openai).toContain('"type":"text","text":"[audio omitted')
    expect(responses).toContain('data:image/jpeg;base64,/9j/')
    expect(responses).toContain('audio omitted')
  })
})

describe('Command Code video_read request path', () => {
  it('projects a configured GPT-6.3 Astra video before the Command Code mapper runs', async () => {
    setVideoReadAvailable(true)
    setVideoReadProviders(['command-code'])
    const bodies: Array<Record<string, unknown>> = []
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }) + '\n\n')
    }) as typeof fetch
    const adapter = new CommandCodeAdapter(
      { read: async () => ({ apiKey: 'cmd_key' }) } as never,
      { read: async () => ({ enabled: true, enabledModelIds: ['gpt-6.3-astra'], catalogModels: [], contextWindowOverrides: {}, defaultReasoningEffort: null, zeroDataRetention: false }) } as never,
      undefined,
      { loadCatalog: async () => [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 1_050_000 }], fetchFn, zeroDataRetention: false },
    )
    const options = {
      provider: 'command-code', model: 'gpt-6.3-astra', tools: [{ name: VIDEO_READ_TOOL_NAME }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Look at the clip.' }, videoBlock] }],
    } as unknown as GenerateOptions
    for await (const _chunk of adapter.stream(options as never)) void _chunk
    const serialized = JSON.stringify(bodies[0])
    expect(serialized).toContain('<video name=[Video #1]')
    expect(serialized).not.toContain('"type":"video"')
  })
})
