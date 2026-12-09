import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  IMAGE_EDITS_PATH,
  IMAGE_GENERATIONS_PATH,
  VIDEO_GENERATIONS_PATH,
  VIDEO_TASKS_PATH,
  WEB_FETCH_PATH,
  WEB_SEARCH_PATH,
  createWorkBuddyImageTool,
  createWorkBuddyVideoTool,
  createWorkBuddyWebFetchTool,
  createWorkBuddyWebSearchTool,
} from '../../../src/host/providers/workbuddy/tools.ts'
import type { WorkBuddyAccountPool } from '../../../src/host/providers/workbuddy/account-pool.ts'
import type { WorkBuddyCredentials } from '../../../src/host/providers/workbuddy/token-store.ts'

vi.mock('../../../src/host/infra/network/fetch-address-policy.ts', () => ({
  lookupHostAddresses: vi.fn(async () => ['93.184.216.34']),
  assertPublicFetchTarget: vi.fn(),
}))

type Executable = { execute: (args: any, exec: any) => Promise<any> }
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

function credentials(uid: string, domain: string): WorkBuddyCredentials {
  const intl = domain.endsWith('.ai')
  return {
    accessToken: `token-${uid}`, refreshToken: 'r', expiresAt: Date.now() + 3_600_000,
    region: intl ? 'intl' : 'cn', domain, backend: intl ? 'https://www.workbuddy.ai' : 'https://copilot.tencent.com',
    uid, sourceFile: '', sourceMtimeMs: 0, source: 'managed',
  } as WorkBuddyCredentials
}

interface PoolCalls {
  cooldown: Array<{ id: string; ms: number; reason: string }>
  restriction: Array<{ id: string; code: number }>
  modelCooldown: Array<{ id: string; model: string; durationMs: number }>
  renew: string[]
}

function pool(accounts: WorkBuddyCredentials[], calls: PoolCalls = { cooldown: [], restriction: [], modelCooldown: [], renew: [] }): WorkBuddyAccountPool {
  return {
    getEffectiveCredential: async (tried: ReadonlySet<string>) => {
      const next = accounts.find((account) => !tried.has(account.uid!))
      if (next === undefined) throw new Error('no account left')
      return { account: { id: next.uid }, credentials: next }
    },
    markCooldown: async (id: string, ms: number, reason: string) => { calls.cooldown.push({ id, ms, reason }) },
    markAccountRestriction: async (id: string, restriction: { code: number }) => { calls.restriction.push({ id, code: restriction.code }) },
    markModelCooldown: (id: string, model: string, durationMs: number) => { calls.modelCooldown.push({ id, model, durationMs }) },
    renewCredential: async (id: string) => { calls.renew.push(id); return accounts.find((account) => account.uid === id)! },
  } as unknown as WorkBuddyAccountPool
}

interface Call { url: string; body: any; headers: Record<string, string> }
function fetchDouble(answer: (url: string, body: any) => Response) {
  const calls: Call[] = []
  const fetchFn = (async (input: any, init: any) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ url: String(input), body, headers: init?.headers ?? {} })
    return answer(String(input), body)
  }) as unknown as typeof fetch
  return { calls, fetchFn }
}
const envelope = (data: unknown, code = 0, status = 200) => new Response(JSON.stringify({ code, msg: code === 0 ? 'ok' : 'denied', data }), { status })
const exec = () => ({ signal: new AbortController().signal, deferContext: vi.fn() })

let workspace = ''
beforeEach(async () => { workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-tools-')) })
afterEach(async () => {
  const dir = path.join(workspace, 'workbuddy-videos')
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) await fs.unlink(path.join(dir, name))
  await fs.rmdir(dir).catch(() => undefined)
  await fs.unlink(path.join(workspace, 'ref.png')).catch(() => undefined)
  await fs.rmdir(workspace).catch(() => undefined)
})

describe('WorkBuddy subscription tools', () => {
  it('searches through the desktop host with the pooled account', async () => {
    const { calls, fetchFn } = fetchDouble(() => envelope({ results: [{ title: 'T', url: 'https://a.example', snippet: 'S' }] }))
    const tool = createWorkBuddyWebSearchTool(pool([credentials('u1', 'copilot.tencent.com')]), { fetchFn }) as unknown as Executable
    const value = await tool.execute({ query: 'news', maxResults: 3 }, exec())
    expect(value).toEqual({ query: 'news', results: [{ title: 'T', url: 'https://a.example', snippet: 'S' }] })
    expect(calls[0]!.url).toBe('https://www.workbuddy.cn' + WEB_SEARCH_PATH)
    expect(calls[0]!.body).toEqual({ query: 'news', type: 'text2text', max_results: 3 })
    expect(calls[0]!.headers.authorization).toBe('Bearer token-u1')
  })

  it('reports a refused fetch without leaking the bearer', async () => {
    const { fetchFn } = fetchDouble(() => new Response('denied for token-u1', { status: 403 }))
    const tool = createWorkBuddyWebFetchTool(pool([credentials('u1', 'copilot.tencent.com')]), { fetchFn }) as unknown as Executable
    const error = await tool.execute({ url: 'https://a.example' }, exec()).catch((caught: unknown) => caught) as Error
    expect(error.message).toMatch(/HTTP 403/)
    expect(error.message).not.toContain('token-u1')
  })

  it('records a credit exhaustion on the pool before failing the tool', async () => {
    const calls: PoolCalls = { cooldown: [], restriction: [], modelCooldown: [], renew: [] }
    const { fetchFn } = fetchDouble(() => new Response(JSON.stringify({ code: 14018, msg: 'insufficient credits' }), { status: 429 }))
    const tool = createWorkBuddyWebSearchTool(pool([credentials('u1', 'copilot.tencent.com')], calls), { fetchFn }) as unknown as Executable
    await expect(tool.execute({ query: 'news' }, exec())).rejects.toThrow(/search failed/i)
    expect(calls.cooldown[0]).toMatchObject({ id: 'u1' })
    expect(calls.cooldown[0]!.ms).toBeGreaterThan(0)
  })

  it('records an account restriction on the pool before failing the tool', async () => {
    const calls: PoolCalls = { cooldown: [], restriction: [], modelCooldown: [], renew: [] }
    const { fetchFn } = fetchDouble(() => new Response(JSON.stringify({ code: 11140, msg: 'your account has been restricted' }), { status: 400 }))
    const tool = createWorkBuddyWebSearchTool(pool([credentials('u1', 'copilot.tencent.com')], calls), { fetchFn }) as unknown as Executable
    await expect(tool.execute({ query: 'news' }, exec())).rejects.toThrow(/search failed/i)
    expect(calls.restriction).toEqual([{ id: 'u1', code: 11140 }])
  })

  it('reads a page through the international host for an international account', async () => {
    const { calls, fetchFn } = fetchDouble(() => envelope({ content: 'hello' }))
    const tool = createWorkBuddyWebFetchTool(pool([credentials('u2', 'www.workbuddy.ai')]), { fetchFn }) as unknown as Executable
    expect(await tool.execute({ url: 'https://a.example' }, exec())).toEqual({ url: 'https://a.example', content: 'hello', truncated: false })
    expect(calls[0]!.url).toBe('https://www.workbuddy.ai' + WEB_FETCH_PATH)
  })

  it('generates an image on a CN account, skipping an international one, and edits with the edit model', async () => {
    const { calls, fetchFn } = fetchDouble(() => envelope({ data: [{ b64_json: PNG.toString('base64') }] }))
    const saveImage = vi.fn(async (input: { data: Uint8Array; mediaType: string; name?: string }): Promise<ImageAttachmentRef> => ({
      attachmentId: 'image-1' as ImageAttachmentRef['attachmentId'], mediaType: input.mediaType as ImageAttachmentRef['mediaType'],
      bytes: input.data.length, width: 1, height: 1, name: input.name,
    }))
    const attachments = {
      imageLimits: { maxImageBytes: 1_000_000, maxMessageImageBytes: 1_000_000, mediaTypes: ['image/png', 'image/jpeg', 'image/webp'] },
      saveImage,
    } as unknown as AttachmentStore
    const accounts = pool([credentials('intl', 'www.workbuddy.ai'), credentials('cn', 'copilot.tencent.com')])
    const tool = createWorkBuddyImageTool(attachments, accounts, { fetchFn }) as unknown as Executable
    const value = await tool.execute({ prompt: 'a cat' }, exec())
    expect(value.model).toBe('hunyuan-image-alpha')
    expect(calls[0]!.url).toBe('https://www.workbuddy.cn' + IMAGE_GENERATIONS_PATH)
    expect(calls[0]!.headers.authorization).toBe('Bearer token-cn')
    expect(saveImage).toHaveBeenCalledTimes(1)

    await fs.writeFile(path.join(workspace, 'ref.png'), PNG)
    await tool.execute({ prompt: 'make it blue', referenceImagePaths: [path.join(workspace, 'ref.png')] }, exec())
    expect(calls[1]!.url).toBe('https://www.workbuddy.cn' + IMAGE_EDITS_PATH)
    expect(calls[1]!.body.model).toBe('hunyuan-image-alpha-edit')
    expect(calls[1]!.body.image[0]).toMatch(/^data:image\/png;base64,/)
  })

  it('submits a video once, polls the task and saves the result', async () => {
    const { calls, fetchFn } = fetchDouble((url) => {
      if (url.endsWith(VIDEO_GENERATIONS_PATH)) return envelope({ id: 'task-1', status: 'queued' })
      if (url.endsWith(VIDEO_TASKS_PATH)) return envelope({ id: 'task-1', status: 'completed', data: [{ url: 'https://cdn.example/v.mp4' }] })
      return new Response(Buffer.from('video-bytes'), { status: 200, headers: { 'content-type': 'video/mp4' } })
    })
    const tool = createWorkBuddyVideoTool({ get: () => undefined } as unknown as Context, pool([credentials('u1', 'copilot.tencent.com')]), {
      fetchFn, pollIntervalMs: 1, now: () => 1_700_000_000_000,
    }) as unknown as Executable
    const value = await tool.execute({ prompt: 'a cat' }, { ...exec(), agent: { session: { header: { cwd: workspace } } } })
    expect(value).toMatchObject({ model: 'minimax-video-h3', taskId: 'task-1', mediaType: 'video/mp4' })
    expect(calls.map((call) => call.url)).toEqual([
      'https://www.workbuddy.cn' + VIDEO_GENERATIONS_PATH,
      'https://www.workbuddy.cn' + VIDEO_TASKS_PATH,
      'https://cdn.example/v.mp4',
    ])
    expect(calls[1]!.body).toEqual({ task_id: 'task-1' })
  })

  it('does not resubmit a failed video task', async () => {
    const { calls, fetchFn } = fetchDouble((url) => url.endsWith(VIDEO_GENERATIONS_PATH)
      ? envelope({ task_id: 'task-2', status: 'queued' })
      : envelope({ status: 'failed', error: { message: 'moderation refused' } }))
    const tool = createWorkBuddyVideoTool({ get: () => undefined } as unknown as Context, pool([credentials('u1', 'copilot.tencent.com')]), {
      fetchFn, pollIntervalMs: 1,
    }) as unknown as Executable
    await expect(tool.execute({ prompt: 'x' }, exec())).rejects.toThrow(/moderation refused/)
    expect(calls.filter((call) => call.url.endsWith(VIDEO_GENERATIONS_PATH))).toHaveLength(1)
  })
})
