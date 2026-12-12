import { afterEach, describe, expect, it } from 'vitest'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { NO_RESOLVED_IMAGES } from '../../../src/host/common/request-images.ts'
import { buildResponsesPayload } from '../../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { parseResponsesStream } from '../../../src/host/providers/codex-chatgpt/responses-client.ts'
import { resolveCodexModel } from '../../../src/host/providers/codex-chatgpt/model-catalog.ts'
import { buildChatGptApiRequest } from '../../../src/host/providers/chatgpt-api/mapper.ts'
import { chatGptApiFallbackEntries } from '../../../src/host/providers/chatgpt-api/model-catalog.ts'
import { defaultChatGptApiSettings } from '../../../src/host/providers/chatgpt-api/token-store.ts'
import { setVideoReadAvailable, VIDEO_READ_SUMMARY_PREFIX, VIDEO_READ_TOOL_NAME } from '../../../src/host/common/video-read-tool.ts'
import { forgetVideos, recallVideo, videoIdFor } from '../../../src/host/common/video-ids.ts'

const VIDEO_ID = 'sha256:' + 'ef'.repeat(32)
const SHORT_ID = videoIdFor(VIDEO_ID)
const videoBlock = { type: 'video', attachment: { attachmentId: VIDEO_ID, mediaType: 'video/mp4', bytes: 1234, name: 'rally.mp4', origin: 'dsh-file' } }
const videoTool = { name: VIDEO_READ_TOOL_NAME, description: 'read video', parameters: { type: 'object', properties: {} } }

function codexOptions(overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    provider: 'codex-chatgpt',
    model: 'gpt-6.3-astra',
    tools: [videoTool],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Where does each shot land?' }] },
      { role: 'user', content: [videoBlock] },
    ],
    ...overrides,
  } as unknown as GenerateOptions
}

function texts(payload: { input: unknown[] }): string[] {
  return payload.input.flatMap(item => Array.isArray((item as { content?: unknown }).content)
    ? ((item as { content: Array<{ type?: string; text?: string }> }).content).filter(part => part.type === 'input_text').map(part => part.text ?? '')
    : [])
}

afterEach(() => {
  setVideoReadAvailable(false)
  forgetVideos()
})

describe('GPT-6.3 Astra video on the Codex subscription', () => {
  it('declares video only once the local reader is available', () => {
    expect(resolveCodexModel('gpt-6.3-astra').inputModalities).toEqual(['text', 'image', 'audio'])
    setVideoReadAvailable(true)
    expect(resolveCodexModel('gpt-6.3-astra').inputModalities).toEqual(['text', 'image', 'audio', 'video'])
    expect(resolveCodexModel('gpt-6.2-astra').inputModalities).toEqual(['text', 'image'])
  })

  it('labels the video with the id video_read takes, never inlining it', async () => {
    setVideoReadAvailable(true)
    const payload = await buildResponsesPayload(codexOptions(), {} as never)
    const label = texts(payload).find(text => text.startsWith('<video '))
    expect(label).toContain(`<video name=[Video #1] id="${SHORT_ID}" file="rally.mp4">`)
    expect(label).toContain(`video="${SHORT_ID}" and metadata_only=true`)
    expect(recallVideo(SHORT_ID)?.attachmentId).toBe(VIDEO_ID)
    expect(JSON.stringify(payload.input)).not.toContain('input_video')
  })

  it('states the omission when the reader is not offered', async () => {
    setVideoReadAvailable(true)
    const payload = await buildResponsesPayload(codexOptions({ tools: [] }), {} as never)
    expect(texts(payload)).toContain('[video omitted: rally.mp4 - the selected model cannot inspect video on this route]')
  })

  it('sends a video read soundtrack beside its frames', async () => {
    const audio = { type: 'audio', attachment: { attachmentId: 'sha256:aud', mediaType: 'audio/wav', bytes: 4, name: 'video-audio.wav', origin: 'dsh-file' } }
    const options = codexOptions({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Listen to the rally.' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: VIDEO_READ_TOOL_NAME, arguments: '{}' }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [
          { type: 'text', text: VIDEO_READ_SUMMARY_PREFIX + '{}' },
          audio,
        ] }] },
      ],
    })
    const payload = await buildResponsesPayload(options, {
      readImage: async () => { throw new Error('unused') },
      async *readFileStream() { yield new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
    } as never)
    const user = payload.input.filter(item => (item as { role?: string }).role === 'user').at(-1) as { content: unknown[] }
    expect(user.content).toEqual([
      { type: 'input_text', text: '<audio>' },
      { type: 'input_audio', audio_url: 'data:audio/wav;base64,UklGRg==' },
      { type: 'input_text', text: '</audio>' },
    ])
  })
})

describe('GPT-6.3 Astra video on the ChatGPT API', () => {
  const entry = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.3-astra')!
  const settings = defaultChatGptApiSettings()

  function apiOptions(messages: unknown[]): GenerateOptions {
    return { provider: 'chatgpt-api', model: 'gpt-6.3-astra', tools: [videoTool], messages } as unknown as GenerateOptions
  }

  it('references the video and offers the client-executed video_read tool', () => {
    const body = buildChatGptApiRequest(apiOptions([
      { role: 'user', content: [{ type: 'text', text: 'Where does each shot land?' }, videoBlock] },
    ]), NO_RESOLVED_IMAGES, { entry, settings, videoRead: true }) as { input: Array<{ content?: unknown[] }>; tools?: unknown[] }
    expect(body.input.at(-1)?.content).toContainEqual({ type: 'input_video_reference', execution: 'client', video_id: SHORT_ID })
    expect(body.tools).toEqual([{ type: 'video_read', execution: 'client' }])
  })

  it('answers the replayed video calls with their own output items', () => {
    const frame = { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/jpeg', bytes: 3, width: 4, height: 3 } }
    const images = new Map([['img-1', { kind: 'inline' as const, mediaType: 'image/jpeg', data: '/9j/' }]])
    const read = { type: 'video_read_call', id: 'vrc_1', call_id: 'call_read', execution: 'client', status: 'completed', video_id: SHORT_ID, start_seconds: 1, end_seconds: 1.5, modalities: ['frames'], frames: { fps: 2, size: { width: 4, height: 3 } }, compression: 0.05 }
    const meta = { type: 'video_metadata_call', id: 'vmc_1', call_id: 'call_meta', execution: 'client', video_id: SHORT_ID }
    const replay = (item: Record<string, unknown>) => ({
      role: 'assistant',
      content: [],
      source: { kind: 'model', provider: 'chatgpt-api', model: 'gpt-6.3-astra', replayState: { response: { provider: 'chatgpt-api', model: 'gpt-6.3-astra', outputItems: [item] } } },
    })
    const body = buildChatGptApiRequest(apiOptions([
      { role: 'user', content: [{ type: 'text', text: 'Where does each shot land?' }, videoBlock] },
      replay(meta),
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_meta', content: [
        { type: 'text', text: VIDEO_READ_SUMMARY_PREFIX + JSON.stringify({ video: SHORT_ID, metadata: { duration_seconds: 12, width: 1920, height: 1080, source_fps: 30, has_audio: true } }) },
      ] }] },
      replay(read),
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_read', content: [
        { type: 'text', text: VIDEO_READ_SUMMARY_PREFIX + JSON.stringify({ video: SHORT_ID, start_seconds: 1, end_seconds: 1.5, fps: 2, frame_timestamps: [1], audio: null }) },
        frame,
      ] }] },
    ]), images, { entry, settings, videoRead: true }) as { input: Array<Record<string, unknown>> }
    // The raw calls are replayed as returned, compression included.
    expect(body.input).toContainEqual(read)
    expect(body.input).toContainEqual({
      type: 'video_metadata_call_output', execution: 'client', call_id: 'call_meta',
      output: { duration_seconds: 12, width: 1920, height: 1080, source_fps: 30, has_audio: true },
    })
    expect(body.input).toContainEqual({
      type: 'video_read_call_output', call_id: 'call_read', execution: 'client', status: 'completed',
      output: { frames: [{ timestamp_seconds: 1, image_url: 'data:image/jpeg;base64,/9j/' }] },
    })
    expect(JSON.stringify(body.input)).not.toContain('function_call_output')
  })

  it('turns a client video call in the stream into a video_read tool call', async () => {
    const item = { type: 'video_read_call', id: 'vrc_1', call_id: 'call_read', execution: 'client', status: 'completed', video_id: SHORT_ID, start_seconds: 1, end_seconds: 3, modalities: ['frames', 'audio'], frames: { fps: 2, size: { width: 768, height: 432 } }, compression: 0.05 }
    const events = [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { output: [item], usage: { input_tokens: 1, output_tokens: 1 } } },
    ]
    const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of parseResponsesStream(new Response(body))) chunks.push(chunk as unknown as Record<string, unknown>)
    const call = chunks.find(chunk => chunk.type === 'block-end') as { block: { name: string; id: string; arguments: string } }
    expect(call.block.name).toBe(VIDEO_READ_TOOL_NAME)
    expect(String(call.block.id)).toBe('call_read')
    expect(JSON.parse(call.block.arguments)).toEqual({ video: SHORT_ID, start_seconds: 1, end_seconds: 3, modalities: ['frames', 'audio'], fps: 2, width: 768, height: 432 })
    const finish = chunks.find(chunk => chunk.type === 'finish') as { reason: { kind: string }; replayState: { response: { outputItems: unknown[] } } }
    expect(finish.reason.kind).toBe('tool-calls')
    // No synthetic function_call is replayed for a video call.
    expect(finish.replayState.response.outputItems).toEqual([item])
  })
})
