import { afterEach, describe, expect, it } from 'vitest'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { Sub2ApiAdapter } from '../../../src/host/providers/sub2api/adapter.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import type { Sub2ApiSettingsStore } from '../../../src/host/providers/sub2api/token-store.ts'
import { buildSub2ApiResponsesRequest } from '../../../src/host/providers/sub2api/mapper-responses.ts'
import { projectSub2ApiVideoHistory } from '../../../src/host/providers/sub2api/media.ts'
import { setVideoReadAvailable, VIDEO_READ_SUMMARY_PREFIX, VIDEO_READ_TOOL_NAME } from '../../../src/host/common/video-read-tool.ts'
import { forgetVideos } from '../../../src/host/common/video-ids.ts'
import { credentials, jsonResponse, memoryBackend, modelEntry, settings } from './helpers.ts'

const videoBlock = { type: 'video', attachment: { attachmentId: 'sha256:video', mediaType: 'video/mp4', bytes: 1234, name: 'clip.mp4', origin: 'dsh-file' } }
const frame = { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/jpeg', bytes: 3, width: 2, height: 2 } }
const audio = { type: 'audio', attachment: { attachmentId: 'aud-1', mediaType: 'audio/wav', bytes: 4, name: 'clip.wav', origin: 'dsh-file' } }

function catalog(entries: Sub2ApiModelEntry[]): Sub2ApiCatalogManager {
  return {
    restore: async () => entries, refresh: async () => entries, warm: async () => entries,
    snapshot: () => ({ entries, fetchedAt: 1, scope: 'acc_1' }),
    startRefresh: () => undefined, startWarm: () => undefined,
    dto: () => ({ state: 'ready', fetchedAt: 1, error: null, count: entries.length }),
  } as unknown as Sub2ApiCatalogManager
}

function store(value: ReturnType<typeof settings>): Sub2ApiSettingsStore {
  return { read: async () => value } as unknown as Sub2ApiSettingsStore
}

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

afterEach(() => {
  setVideoReadAvailable(false)
  forgetVideos()
})

describe('Sub2API video understanding', () => {
  const entries = [
    modelEntry({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', protocol: 'responses', supportsAudio: true, supportsImages: true }),
    modelEntry({ id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', vendor: 'openai', protocol: 'responses', supportsImages: true }),
  ]

  async function adapter(protocol: 'auto' | 'responses' | 'chat' = 'responses', videoRead = false, fetchFn?: typeof fetch) {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    const account = await pool.addAccount({ ...credentials(), protocol }, 'Gateway')
    const config = settings({ accountVideoRead: videoRead ? { [account.id]: true } : {} })
    return new Sub2ApiAdapter(pool, store(config), catalog(entries), { accountPool: pool, ...(fetchFn === undefined ? {} : { fetchFn }) })
  }

  it('declares video only for an opted-in account and exact GPT-6.3 Astra', async () => {
    setVideoReadAvailable(true)
    const enabled = await adapter('responses', true)
    expect((await enabled.resolveModel('sub2api', 'gpt-6.3-astra')).inputModalities).toEqual(['text', 'image', 'audio', 'video'])
    expect((await enabled.resolveModel('sub2api', 'gpt-6.2-astra')).inputModalities).toEqual(['text', 'image'])
    expect((await enabled.listModels('sub2api')).find(model => model.id === 'gpt-6.3-astra')?.inputModalities).toContain('video')
    const disabled = await adapter('responses', false)
    expect((await disabled.resolveModel('sub2api', 'gpt-6.3-astra')).inputModalities).not.toContain('video')
  })

  it('injects video_read only for an account that enabled it', async () => {
    setVideoReadAvailable(true)
    async function toolsFor(videoRead: boolean): Promise<string> {
      let body = ''
      const service = await adapter('responses', videoRead, async (_url, init) => {
        body = String(init?.body ?? '')
        return jsonResponse({ error: { message: 'stop after capture' } }, 400)
      })
      const options = { provider: 'sub2api', model: 'gpt-6.3-astra', tools: [{ name: VIDEO_READ_TOOL_NAME }], messages: [{ role: 'user', content: [{ type: 'text', text: 'Look.' }] }] } as unknown as GenerateOptions
      await expect(collect(service.stream(options as never))).rejects.toThrow()
      return body
    }
    expect(await toolsFor(false)).not.toContain('video_read')
    expect(await toolsFor(true)).toContain('video_read')
  })

  it('declares native audio only on the Responses wire', async () => {
    const service = await adapter('chat')
    expect((await service.resolveModel('sub2api', 'gpt-6.3-astra')).inputModalities).not.toContain('audio')
  })

  it('turns a video block into a label and moves frames and sound to user content', () => {
    const options = {
      provider: 'sub2api', model: 'gpt-6.3-astra', tools: [{ name: VIDEO_READ_TOOL_NAME }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Look at the clip.' }, videoBlock] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: VIDEO_READ_TOOL_NAME, arguments: '{}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [
          { type: 'text', text: VIDEO_READ_SUMMARY_PREFIX + '{}' }, frame, audio,
        ] }] },
      ],
    } as unknown as GenerateOptions
    const projected = projectSub2ApiVideoHistory(options, true)
    const serialized = JSON.stringify(projected.messages)
    expect(serialized).toContain('<video name=[Video #1]')
    expect(serialized).not.toContain('"type":"video"')
    const media = projected.messages.at(-1)!
    expect(media.role).toBe('user')
    expect(media.content).toContainEqual(frame)
    expect(media.content).toContainEqual(audio)
    const tool = projected.messages[2]!.content[0] as { content: unknown[] }
    expect(tool.content).toHaveLength(1)
  })

  it('sends frames and sound in a Responses request', () => {
    const body = buildSub2ApiResponsesRequest(
      { provider: 'sub2api', model: 'gpt-6.3-astra', messages: [{ role: 'user', content: [frame, audio] }] } as never,
      new Map([['img-1', { kind: 'inline' as const, mediaType: 'image/jpeg', data: '/9j/' }]]),
      modelEntry({ id: 'gpt-6.3-astra', vendor: 'openai', protocol: 'responses', supportsAudio: true }),
      settings(), undefined, undefined,
      new Map([['aud-1', { kind: 'inline' as const, url: 'data:audio/wav;base64,UklGRg==' }]]),
    ) as { input: Array<{ content?: unknown[] }> }
    expect(body.input.at(-1)?.content).toContainEqual({ type: 'input_image', image_url: 'data:image/jpeg;base64,/9j/' })
    expect(body.input.at(-1)?.content).toContainEqual({ type: 'input_audio', audio_url: 'data:audio/wav;base64,UklGRg==' })
  })

  it('rejects attached audio when the protocol is pinned to Chat before sending', async () => {
    let requests = 0
    const fetchFn: typeof fetch = async () => { requests += 1; throw new Error('unexpected request') }
    const service = await adapter('chat', false, fetchFn)
    const options = { provider: 'sub2api', model: 'gpt-6.3-astra', messages: [{ role: 'user', content: [audio] }] } as unknown as GenerateOptions
    await expect(collect(service.stream(options as never))).rejects.toThrow(/Responses protocol/)
    expect(requests).toBe(0)
  })
})