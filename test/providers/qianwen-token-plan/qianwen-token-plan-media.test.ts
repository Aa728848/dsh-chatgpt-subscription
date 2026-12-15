import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { createQianwenImageTool } from '../../../src/host/providers/qianwen-token-plan/image-tool.ts'
import { createQianwenVideoTool } from '../../../src/host/providers/qianwen-token-plan/video-tool.ts'
import { defaultQianwenSettings, type QianwenCredentialStore, type QianwenCredentials, type QianwenSettings, type QianwenSettingsStore } from '../../../src/host/providers/qianwen-token-plan/token-store.ts'
import { QIANWEN_IMAGE_GENERATION_URL, QIANWEN_TASKS_URL, QIANWEN_VIDEO_SYNTHESIS_URL } from '../../../src/host/providers/qianwen-token-plan/types.ts'
import { QIANWEN_IMAGE_TOOL_NAME, QIANWEN_VIDEO_TOOL_NAME } from '../../../src/shared/qianwen-token-plan-contracts.ts'

vi.mock('../../../src/host/infra/network/fetch-address-policy.ts', () => ({
  lookupHostAddresses: vi.fn(async () => ['93.184.216.34']),
  assertPublicFetchTarget: vi.fn(),
}))

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const API_KEY = 'sk-sp-media-test'
type Executable = {
  name: string
  execute: (args: any, exec: any) => Promise<any>
  output: { render?: (args: unknown, value: unknown) => ContentBlock[]; presentationMeta?: (args: unknown, value: unknown) => unknown }
}
let workspace = ''
beforeEach(async () => { workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-media-work-')) })
afterEach(async () => {
  const directory = path.join(workspace, 'qianwen-videos')
  for (const name of await fs.readdir(directory).catch(() => [] as string[])) await fs.unlink(path.join(directory, name)).catch(() => undefined)
  await fs.rmdir(directory).catch(() => undefined)
  await fs.rmdir(workspace).catch(() => undefined)
})
function attachments() {
  const saveImage = vi.fn(async (input: { data: Uint8Array; mediaType: string; name?: string }): Promise<ImageAttachmentRef> => ({
    attachmentId: 'image-' + saveImage.mock.calls.length as ImageAttachmentRef['attachmentId'],
    mediaType: input.mediaType as ImageAttachmentRef['mediaType'], bytes: input.data.length, width: 1, height: 1, name: input.name,
  }))
  return {
    imageLimits: { maxImageBytes: 1_000_000, maxMessageImageBytes: 1_000_000, mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    saveImage,
  } as unknown as AttachmentStore
}
function mediaStores(settings: QianwenSettings = defaultQianwenSettings(), credentials: QianwenCredentials | null = { apiKey: API_KEY, authenticatedAt: 1 }) {
  return {
    store: { read: async () => credentials } as unknown as QianwenCredentialStore,
    settingsStore: { read: async () => settings } as unknown as QianwenSettingsStore,
  }
}
async function setup(handler: (url: string, init?: RequestInit) => Promise<Response>, settings?: QianwenSettings, credentials?: QianwenCredentials | null) {
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => handler(String(input), init)) as unknown as typeof fetch
  return { stores: mediaStores(settings, credentials), fetchFn }
}
const imageExec = () => ({ signal: new AbortController().signal, deferContext: vi.fn(), parent: {}, callId: 'call-image' })
const videoExec = () => ({ signal: new AbortController().signal, agent: { session: { header: { cwd: workspace } } }, callId: 'call-video' })

describe('Qwen Token Plan image tool', () => {
  it('uses the plan-native endpoint and saves the returned image as an attachment', async () => {
    const { stores, fetchFn } = await setup(async url => {
      if (url === QIANWEN_IMAGE_GENERATION_URL) return Response.json({
        output: { choices: [{ message: { content: [{ image: 'https://example.com/result.png' }] } }] },
        usage: { image_count: 1, width: 1, height: 1 },
      })
      if (url === 'https://example.com/result.png') return new Response(PNG, { headers: { 'content-type': 'image/png' } })
      throw new Error('unexpected URL ' + url)
    })
    const tool = createQianwenImageTool(attachments(), stores, { fetchFn }) as unknown as Executable
    const exec = imageExec()
    const value = await tool.execute({ prompt: '  a red square  ', model: 'wan2.7-image-pro', size: '1280*1280' }, exec)
    expect(tool.name).toBe(QIANWEN_IMAGE_TOOL_NAME)
    expect(value).toMatchObject({ prompt: 'a red square', model: 'wan2.7-image-pro', images: [{ mediaType: 'image/png', width: 1, height: 1, name: 'qwen-generated.png' }] })
    const calls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls
    expect(String(calls[0]?.[0])).toBe(QIANWEN_IMAGE_GENERATION_URL)
    const init = calls[0]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + API_KEY)
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'wan2.7-image-pro',
      input: { messages: [{ role: 'user', content: [{ text: 'a red square' }] }] },
      parameters: { size: '1280*1280' },
    })
    expect(String(calls[1]?.[0])).toBe('https://example.com/result.png')
    expect(exec.deferContext).toHaveBeenCalledTimes(1)
    expect(tool.output.render?.({}, value).some(block => block.type === 'image')).toBe(true)
  })

  it('defaults to qwen-image-3.0-pro and omits optional parameters', async () => {
    const { stores, fetchFn } = await setup(async url => {
      if (url === QIANWEN_IMAGE_GENERATION_URL) return Response.json({ output: { choices: [{ message: { content: [{ image: 'https://example.com/default.png' }] } }] } })
      return new Response(PNG, { headers: { 'content-type': 'image/png' } })
    })
    const tool = createQianwenImageTool(attachments(), stores, { fetchFn }) as unknown as Executable
    const value = await tool.execute({ prompt: 'a cat' }, imageExec())
    expect(value.model).toBe('qwen-image-3.0-pro')
    const init = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'qwen-image-3.0-pro',
      input: { messages: [{ role: 'user', content: [{ text: 'a cat' }] }] },
    })
  })

  it('uses the configured default image model when the call omits model, while an explicit model still wins', async () => {
    const { stores, fetchFn } = await setup(async url => {
      if (url === QIANWEN_IMAGE_GENERATION_URL) return Response.json({ output: { choices: [{ message: { content: [{ image: 'https://example.com/default.png' }] } }] } })
      return new Response(PNG, { headers: { 'content-type': 'image/png' } })
    }, { ...defaultQianwenSettings(), imageTools: true, imageModel: 'wan2.7-image-pro' })
    const tool = createQianwenImageTool(attachments(), stores, { fetchFn }) as unknown as Executable
    expect((await tool.execute({ prompt: 'configured default' }, imageExec())).model).toBe('wan2.7-image-pro')
    expect((await tool.execute({ prompt: 'explicit override', model: 'qwen-image-2.0' }, imageExec())).model).toBe('qwen-image-2.0')
    const submitted = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([url]) => String(url) === QIANWEN_IMAGE_GENERATION_URL)
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)).model)
    expect(submitted).toEqual(['wan2.7-image-pro', 'qwen-image-2.0'])
  })

  it('rejects before spending a request when the line is disabled or the response has no image', async () => {
    const disabled = await setup(async () => { throw new Error('must not fetch') }, { ...defaultQianwenSettings(), enabled: false })
    const disabledTool = createQianwenImageTool(attachments(), disabled.stores, { fetchFn: disabled.fetchFn }) as unknown as Executable
    await expect(disabledTool.execute({ prompt: 'x' }, imageExec())).rejects.toThrow(/disabled/)
    expect(disabled.fetchFn).not.toHaveBeenCalled()
    const empty = await setup(async () => Response.json({ output: { choices: [] } }))
    const emptyTool = createQianwenImageTool(attachments(), empty.stores, { fetchFn: empty.fetchFn }) as unknown as Executable
    await expect(emptyTool.execute({ prompt: 'x' }, imageExec())).rejects.toThrow(/no image URL/)
  })

  it('redacts the plan key from upstream HTTP errors', async () => {
    const { stores, fetchFn } = await setup(async () => new Response('rejected ' + API_KEY, { status: 401 }))
    const tool = createQianwenImageTool(attachments(), stores, { fetchFn }) as unknown as Executable
    const error = await tool.execute({ prompt: 'x' }, imageExec()).catch((caught: unknown) => caught as Error)
    expect(error.message).toContain('[REDACTED]')
    expect(error.message).not.toContain(API_KEY)
  })
})

describe('Qwen Token Plan video tool', () => {
  it('submits once, polls the native task, downloads and stores the video in the workspace', async () => {
    const urls: string[] = []
    const videoBytes = Buffer.from('video-bytes')
    const { stores, fetchFn } = await setup(async (url, init) => {
      urls.push(url)
      if (url === QIANWEN_VIDEO_SYNTHESIS_URL) {
        expect(new Headers(init?.headers).get('x-dashscope-async')).toBe('enable')
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + API_KEY)
        expect(JSON.parse(String(init?.body))).toEqual({
          model: 'happyhorse-1.1-t2v',
          input: { prompt: 'a cat on a balcony' },
          parameters: { resolution: '720P', ratio: '16:9', duration: 5 },
        })
        return Response.json({ output: { task_id: 'task-video', task_status: 'PENDING' } })
      }
      if (url === QIANWEN_TASKS_URL + '/task-video') return Response.json({ output: { task_id: 'task-video', task_status: 'SUCCEEDED', video_url: 'https://example.com/result.mp4' } })
      if (url === 'https://example.com/result.mp4') return new Response(videoBytes, { headers: { 'content-type': 'video/mp4' } })
      throw new Error('unexpected URL ' + url)
    })
    const tool = createQianwenVideoTool({ get: () => undefined } as unknown as Context, stores, { fetchFn, pollIntervalMs: 1, now: () => 1_700_000_000_000 }) as unknown as Executable
    const value = await tool.execute({ prompt: 'a cat on a balcony', resolution: '720p', ratio: '16:9', durationSeconds: 5 }, videoExec())
    expect(tool.name).toBe(QIANWEN_VIDEO_TOOL_NAME)
    expect(value).toMatchObject({ videoPath: /^qianwen-videos\/qwen-.*\.mp4$/, mediaType: 'video/mp4', bytes: videoBytes.length, model: 'happyhorse-1.1-t2v', taskId: 'task-video', durationSeconds: 5 })
    expect(await fs.readFile(path.join(workspace, value.videoPath), 'utf8')).toBe('video-bytes')
    expect(tool.output.presentationMeta?.({}, value)).toMatchObject({ videoPath: value.videoPath, mediaType: 'video/mp4', taskId: 'task-video' })
    expect(urls).toEqual([QIANWEN_VIDEO_SYNTHESIS_URL, QIANWEN_TASKS_URL + '/task-video', 'https://example.com/result.mp4'])
  })

  it('passes HappyWan media and documented parameters without inventing defaults', async () => {
    let submitted: unknown
    const { stores, fetchFn } = await setup(async (url, init) => {
      if (url === QIANWEN_VIDEO_SYNTHESIS_URL) {
        submitted = JSON.parse(String(init?.body))
        return Response.json({ output: { task_id: 'task-happy', task_status: 'SUCCEEDED', video_url: 'https://example.com/happy.mp4' } })
      }
      if (url === 'https://example.com/happy.mp4') return new Response(Buffer.from('happy'), { headers: { 'content-type': 'video/mp4' } })
      throw new Error('unexpected URL ' + url)
    })
    const tool = createQianwenVideoTool({ get: () => undefined } as unknown as Context, stores, { fetchFn, now: () => 1_700_000_000_000 }) as unknown as Executable
    const media = [
      { type: 'reference_image', url: 'https://example.com/ref.png' },
      { type: 'reference_video', url: 'https://example.com/ref.mp4' },
    ]
    const value = await tool.execute({
      prompt: 'use the references', model: 'happywan', media, resolution: '480p', ratio: 'adaptive',
      durationSeconds: -1, audio: false, referenceTaskType: 'reference',
    }, videoExec())
    expect(submitted).toEqual({
      model: 'happywan',
      input: { prompt: 'use the references', media },
      parameters: { resolution: '480P', ratio: 'adaptive', duration: -1, audio: false, reference_task_type: 'reference' },
    })
    expect(value).toMatchObject({ model: 'happywan', taskId: 'task-happy', durationSeconds: -1, mediaType: 'video/mp4' })
  })

  it('uses the configured default video model when model is omitted, while an explicit model still wins', async () => {
    const configured = await setup(async url => {
      if (url === QIANWEN_VIDEO_SYNTHESIS_URL) return Response.json({ output: { video_url: 'https://example.com/configured.mp4' } })
      if (url === 'https://example.com/configured.mp4') return new Response(Buffer.from('configured'), { headers: { 'content-type': 'video/mp4' } })
      throw new Error('unexpected URL ' + url)
    }, { ...defaultQianwenSettings(), videoModel: 'wan3.0-video' })
    const configuredTool = createQianwenVideoTool({ get: () => undefined } as unknown as Context, configured.stores, { fetchFn: configured.fetchFn, now: () => 1_000 }) as unknown as Executable
    const configuredValue = await configuredTool.execute({ prompt: 'configured default' }, videoExec())
    expect(configuredValue.model).toBe('wan3.0-video')
    expect(JSON.parse(String((configured.fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.body))).toMatchObject({ model: 'wan3.0-video', input: { prompt: 'configured default' } })

    let overrideBody: unknown
    const override = await setup(async (url, init) => {
      if (url === QIANWEN_VIDEO_SYNTHESIS_URL) {
        overrideBody = JSON.parse(String(init?.body))
        return Response.json({ output: { video_url: 'https://example.com/override.mp4' } })
      }
      if (url === 'https://example.com/override.mp4') return new Response(Buffer.from('override'), { headers: { 'content-type': 'video/mp4' } })
      throw new Error('unexpected URL ' + url)
    }, { ...defaultQianwenSettings(), videoModel: 'happywan' })
    const overrideTool = createQianwenVideoTool({ get: () => undefined } as unknown as Context, override.stores, { fetchFn: override.fetchFn, now: () => 2_000 }) as unknown as Executable
    const overrideValue = await overrideTool.execute({ prompt: 'explicit override', model: 'happyhorse-1.1-t2v' }, videoExec())
    expect(overrideValue.model).toBe('happyhorse-1.1-t2v')
    expect(overrideBody).toMatchObject({ model: 'happyhorse-1.1-t2v' })
  })

  it('selects the image-to-video model for a lone first frame and rejects incompatible media before fetching', async () => {
    let submitted: any
    const { stores, fetchFn } = await setup(async (url, init) => {
      if (url === QIANWEN_VIDEO_SYNTHESIS_URL) {
        submitted = JSON.parse(String(init?.body))
        return Response.json({ output: { video_url: 'https://example.com/direct.mp4' } })
      }
      if (url === 'https://example.com/direct.mp4') return new Response(Buffer.from('direct'), { headers: { 'content-type': 'video/mp4' } })
      throw new Error('unexpected URL ' + url)
    })
    const tool = createQianwenVideoTool({ get: () => undefined } as unknown as Context, stores, { fetchFn }) as unknown as Executable
    const media = [{ type: 'first_frame', url: 'https://example.com/frame.png' }]
    const value = await tool.execute({ prompt: 'animate this', media }, videoExec())
    expect(submitted).toEqual({ model: 'happyhorse-1.1-i2v', input: { prompt: 'animate this', media } })
    expect(value).toMatchObject({ model: 'happyhorse-1.1-i2v', taskId: 'direct' })
    const rejected = vi.fn() as unknown as typeof fetch
    const validationTool = createQianwenVideoTool({ get: () => undefined } as unknown as Context, stores, { fetchFn: rejected }) as unknown as Executable
    await expect(validationTool.execute({ prompt: 'x', model: 'happyhorse-1.1-t2v', media }, videoExec())).rejects.toThrow(/text only/)
    await expect(validationTool.execute({ prompt: 'x', model: 'happyhorse-1.1-i2v' }, videoExec())).rejects.toThrow(/first_frame/)
    const mixed = [{ type: 'first_frame', url: 'https://example.com/frame.png' }, { type: 'reference_image', url: 'https://example.com/ref.png' }]
    await expect(validationTool.execute({ prompt: 'x', model: 'happywan', media: mixed }, videoExec())).rejects.toThrow(/cannot mix/)
    expect(rejected).not.toHaveBeenCalled()
  })

  it('fails a terminal task without resubmitting and redacts secrets in the task message', async () => {
    const { stores, fetchFn } = await setup(async url => {
      if (url === QIANWEN_VIDEO_SYNTHESIS_URL) return Response.json({ output: { task_id: 'task-fail', task_status: 'PENDING' } })
      if (url === QIANWEN_TASKS_URL + '/task-fail') return Response.json({ output: { task_status: 'FAILED', code: 'InvalidParameter', message: 'upstream refused ' + API_KEY } })
      throw new Error('unexpected URL ' + url)
    })
    const tool = createQianwenVideoTool({ get: () => undefined } as unknown as Context, stores, { fetchFn, pollIntervalMs: 1 }) as unknown as Executable
    const error = await tool.execute({ prompt: 'x' }, videoExec()).catch((caught: unknown) => caught as Error)
    expect(error.message).toContain('upstream refused')
    expect(error.message).toContain('[REDACTED]')
    expect(error.message).not.toContain(API_KEY)
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[0]))).toEqual([QIANWEN_VIDEO_SYNTHESIS_URL, QIANWEN_TASKS_URL + '/task-fail'])
  })

  it('reports a local polling timeout without resubmitting or waiting on wall time', async () => {
    const { stores, fetchFn } = await setup(async url => {
      if (url === QIANWEN_VIDEO_SYNTHESIS_URL) return Response.json({ output: { task_id: 'task-slow', task_status: 'PENDING' } })
      return Response.json({ output: { task_id: 'task-slow', task_status: 'RUNNING' } })
    })
    const tool = createQianwenVideoTool({ get: () => undefined } as unknown as Context, stores, { fetchFn, pollIntervalMs: 1, generationBudgetMs: 0, now: () => 1_000 }) as unknown as Executable
    await expect(tool.execute({ prompt: 'x' }, videoExec())).rejects.toThrow(/did not finish before the local deadline/)
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[0]))).toEqual([QIANWEN_VIDEO_SYNTHESIS_URL, QIANWEN_TASKS_URL + '/task-slow'])
  })
})
