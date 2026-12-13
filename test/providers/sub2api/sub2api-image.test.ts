import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { createSub2ApiImageTool } from '../../../src/host/providers/sub2api/image-tool.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import {
  defaultSub2ApiSettings,
  parseSub2ApiSettings,
  type Sub2ApiSettings,
  type Sub2ApiSettingsStore,
} from '../../../src/host/providers/sub2api/token-store.ts'
import { SUB2API_IMAGES_PATH, SUB2API_IMAGE_EDITS_PATH } from '../../../src/host/providers/sub2api/types.ts'
import { sub2ApiUrl } from '../../../src/shared/sub2api-contracts.ts'
import { BASE_URL, memoryBackend, settings as testSettings } from './helpers.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
interface ImageValue {
  prompt: string
  model: string
  images: Array<{ attachmentId: string; mediaType: string; bytes: number; width: number; height: number }>
}
interface Executable {
  execute(args: Record<string, unknown>, exec: { signal: AbortSignal; deferContext: ReturnType<typeof vi.fn>; callId: string }): Promise<ImageValue>
  output: { render?: (args: Record<string, unknown>, value: unknown) => ContentBlock[] }
}
function attachments(): AttachmentStore {
  const saveImage = vi.fn(async (input: { data: Uint8Array; mediaType: string; name: string }) => ({
    attachmentId: 'att_sub2api', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1, name: input.name,
  }))
  return {
    imageLimits: { maxImageBytes: 1_000_000, maxMessageImageBytes: 1_000_000, mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    saveImage,
  } as unknown as AttachmentStore
}
const imageExec = () => ({ signal: new AbortController().signal, deferContext: vi.fn(), callId: 'call-sub2api-image' })

async function stores(
  generation: (url: string, init?: RequestInit) => Promise<Response>,
  settingsValue: Sub2ApiSettings = testSettings({ imageModel: 'image-one' }),
  baseUrl = BASE_URL,
) {
  const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
  await pool.saveAccount({ baseUrl, apiKey: 'sk-media-test', protocol: 'auto' })
  const settingsStore = { read: async () => settingsValue } as unknown as Sub2ApiSettingsStore
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => generation(String(input), init)) as unknown as typeof fetch
  return { stores: { pool, settingsStore }, fetchFn }
}

describe('Sub2API image settings', () => {
  it('persists a custom model id without requiring catalog media metadata', () => {
    expect(parseSub2ApiSettings({ ...defaultSub2ApiSettings(), imageModel: ' custom-image-route ' }).imageModel).toBe('custom-image-route')
  })
})

describe('Sub2API image tool', () => {
  it('generates base64 images through the active deployment and renders attachments', async () => {
    const generation = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ data: [{ b64_json: PNG.toString('base64') }] }))
    const { stores: media, fetchFn } = await stores(generation)
    const tool = createSub2ApiImageTool(attachments(), media, { fetchFn }) as unknown as Executable
    const value = await tool.execute({ prompt: 'a square', n: 1 }, imageExec())
    expect(value).toMatchObject({ model: 'image-one', images: [{ mediaType: 'image/png', width: 1, height: 1 }] })
    const call = generation.mock.calls[0]!
    expect(call[0]).toBe(sub2ApiUrl(BASE_URL, SUB2API_IMAGES_PATH))
    expect(JSON.parse(String(call[1]?.body))).toMatchObject({ model: 'image-one', prompt: 'a square', n: 1 })
    expect(call[1]?.headers).toMatchObject({ authorization: 'Bearer sk-media-test' })
    expect(tool.output.render?.({}, value).some(block => block.type === 'image')).toBe(true)
  })

  it('uses multipart edits on the same prefixed deployment with verified references', async () => {
    const reference = path.join(os.tmpdir(), 'sub2api-reference-' + process.pid + '-' + Date.now() + '.png')
    await fs.writeFile(reference, PNG)
    try {
      const baseUrl = 'https://sub2api.example.com/gateway'
      const generation = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ data: [{ b64_json: PNG.toString('base64') }] }))
      const { stores: media, fetchFn } = await stores(generation, testSettings(), baseUrl)
      const tool = createSub2ApiImageTool(attachments(), media, { fetchFn }) as unknown as Executable
      await tool.execute({ prompt: 'edit', model: 'image-two', referenceImagePaths: [reference] }, imageExec())
      const call = generation.mock.calls[0]!
      expect(call[0]).toBe(sub2ApiUrl(baseUrl, SUB2API_IMAGE_EDITS_PATH))
      expect(call[1]?.body).toBeInstanceOf(FormData)
      expect((call[1]?.body as FormData).get('model')).toBe('image-two')
      expect(call[1]?.headers).toMatchObject({ authorization: 'Bearer sk-media-test' })
      expect(call[1]?.headers).not.toHaveProperty('content-type')
    } finally {
      await fs.unlink(reference).catch(() => undefined)
    }
  })

  it('requires an explicit model when no default is configured', async () => {
    const generation = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ data: [] }))
    const { stores: media, fetchFn } = await stores(generation, testSettings())
    const tool = createSub2ApiImageTool(attachments(), media, { fetchFn }) as unknown as Executable
    await expect(tool.execute({ prompt: 'x' }, imageExec())).rejects.toThrow(/Choose a default/)
    expect(generation).not.toHaveBeenCalled()
  })

  it('rejects reserved options before spending a generation request', async () => {
    const generation = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ data: [] }))
    const { stores: media, fetchFn } = await stores(generation)
    const tool = createSub2ApiImageTool(attachments(), media, { fetchFn }) as unknown as Executable
    await expect(tool.execute({ prompt: 'x', options: { model: 'image-two' } }, imageExec())).rejects.toThrow(/cannot override/)
    expect(generation).not.toHaveBeenCalled()
  })

  it('redacts the active key from upstream failures', async () => {
    const generation = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ error: 'bad key sk-media-test' }, { status: 400 }))
    const { stores: media, fetchFn } = await stores(generation)
    const tool = createSub2ApiImageTool(attachments(), media, { fetchFn }) as unknown as Executable
    let failure: unknown
    await tool.execute({ prompt: 'x' }, imageExec()).catch(error => { failure = error })
    expect(String(failure)).toContain('[REDACTED]')
    expect(String(failure)).not.toContain('sk-media-test')
  })

  it('checks the line switch before resolving credentials or generating', async () => {
    const generation = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ data: [] }))
    const { stores: media, fetchFn } = await stores(generation, testSettings({ enabled: false }))
    const tool = createSub2ApiImageTool(attachments(), media, { fetchFn }) as unknown as Executable
    await expect(tool.execute({ prompt: 'x' }, imageExec())).rejects.toThrow(/disabled/)
    expect(generation).not.toHaveBeenCalled()
  })
})
