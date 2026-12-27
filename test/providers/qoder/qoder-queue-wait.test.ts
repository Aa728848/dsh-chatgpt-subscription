import { describe, expect, it, vi } from 'vitest'
import { QoderAdapter } from '../../../src/host/providers/qoder/adapter.ts'
import { QoderAccountPool } from '../../../src/host/providers/qoder/account-pool.ts'
import { QoderModelSettingsStore, QoderCredentialStore, type QoderCredentials } from '../../../src/host/providers/qoder/token-store.ts'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

class MemoryBackend<T> {
  private data: unknown = null
  async load(): Promise<T | null> { return this.data === null ? null : JSON.parse(JSON.stringify(this.data)) as T }
  async save(data: T): Promise<void> { this.data = JSON.parse(JSON.stringify(data)) }
  async clear(): Promise<void> { this.data = null }
}

function credentials(): QoderCredentials {
  return {
    accessToken: 'jt-test',
    refreshToken: 'jrt-test',
    expiresAt: Date.now() + 24 * 3_600_000,
    region: 'global',
    origin: 'device',
    uid: 'u-1',
    email: 'me@qoder.com',
    accountName: 'Me',
    personalToken: null,
    organizationId: null,
    organizationTags: [],
    dataPolicyAgreed: false,
    authenticatedAt: Date.now(),
  }
}

function frame(inner: unknown, statusCodeValue = 200): string {
  return 'data:' + JSON.stringify({
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(inner),
    statusCodeValue,
    statusCode: statusCodeValue === 200 ? 'OK' : 'FORBIDDEN',
  }) + '\n'
}

const ANSWER_SSE =
  frame({ id: 'rsp-1', model: 'lite', choices: [{ delta: { content: '好' } }] })
  + frame({ id: 'rsp-1', choices: [{ delta: { content: '的' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } })
  + 'data:[DONE]\n'

function queueSse(options: { queueCount?: number; serviceAvailable?: boolean; retryAfterSeconds?: number }): string {
  return frame({
    code: 10605,
    subCode: 'RESOURCE_LIMIT',
    modelKey: 'dfmodel',
    ...(options.queueCount === undefined ? {} : { queueCount: options.queueCount }),
    ...(options.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: options.retryAfterSeconds }),
    ...(options.serviceAvailable === undefined ? {} : { serviceAvailable: options.serviceAvailable }),
  }, 403)
}

interface HarnessOptions {
  respond: (attempt: number) => string
  enabledModelIds?: string[] | null
  queueSleep?: (ms: number, signal: AbortSignal, attempt: number) => Promise<void>
  model?: string
  signal?: AbortSignal
}

async function harness(options: HarnessOptions) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-queue-wait-'))
  const requestedModels: string[] = []
  const sleeps: number[] = []
  let attempt = 0
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (!url.includes('agent_chat_generation')) return new Response('', { status: 404 })
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    requestedModels.push(headers['x-model-key'] ?? '')
    const body = options.respond(attempt)
    attempt += 1
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch
  const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
  await pool.addAccount(credentials())
  const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
  if (options.enabledModelIds !== undefined) {
    await settingsStore.updateSettings({ enabledModelIds: options.enabledModelIds })
  }
  const adapter = new QoderAdapter(
    new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
    settingsStore,
    undefined,
    {
      accountPool: pool,
      fetchFn,
      queueSleep: async (ms: number, signal: AbortSignal) => {
        sleeps.push(ms)
        const index = sleeps.length - 1
        if (options.queueSleep !== undefined) await options.queueSleep(ms, signal, index)
      },
    },
  )
  const run = async (): Promise<{ chunks: unknown[]; error?: { code?: string; message?: string } }> => {
    const prepared = await adapter.prepareCall('qoder', options.model ?? 'Lite')
    const chunks: unknown[] = []
    try {
      for await (const chunk of prepared.stream({
        provider: 'qoder',
        model: options.model ?? 'Lite',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      } as never)) chunks.push(chunk)
    } catch (error) {
      return { chunks, error: error as { code?: string; message?: string } }
    }
    return { chunks }
  }
  return { adapter, run, requestedModels, sleeps }
}

const THREE_MODELS = ['DeepSeek-Flash', 'Qwen3.8-Flash', 'Lite']

describe('上游排队的等待策略', () => {
  it('服务无容量（队列 0 人）不换模型：同账号等待 30 秒后重试并成功', async () => {
    const h = await harness({
      enabledModelIds: THREE_MODELS,
      respond: (attempt) => attempt === 0
        ? queueSse({ queueCount: 0, serviceAvailable: false, retryAfterSeconds: 30 })
        : ANSWER_SSE,
    })
    const result = await h.run()
    expect(result.error).toBeUndefined()
    expect(h.sleeps).toEqual([30_000])
    expect(h.requestedModels).toHaveLength(2)
    expect(h.requestedModels[1]).toBe(h.requestedModels[0])
  })

  it.each(['baseline', 'optimized'])('专项实验 %s 排队时保留原模型，不借用其它已启用模型的成绩', async arm => {
    vi.stubEnv('DSH_SUBSCRIPTION_EXPERIMENT', arm)
    try {
      const h = await harness({
        enabledModelIds: THREE_MODELS,
        respond: (attempt) => attempt === 0
          ? queueSse({ queueCount: 3239, serviceAvailable: false, retryAfterSeconds: 30 })
          : ANSWER_SSE,
      })
      const result = await h.run()
      expect(result.error).toBeUndefined()
      expect(h.sleeps).toEqual([30_000])
      expect(h.requestedModels).toHaveLength(2)
      expect(h.requestedModels[1]).toBe(h.requestedModels[0])
    } finally { vi.unstubAllEnvs() }
  })

  it('真在队列里（3239 人）：保留轮询到下一个不排队的模型，且不等待', async () => {
    const h = await harness({
      enabledModelIds: THREE_MODELS,
      respond: (attempt) => attempt === 0
        ? queueSse({ queueCount: 3239, serviceAvailable: false, retryAfterSeconds: 30 })
        : ANSWER_SSE,
    })
    const result = await h.run()
    expect(result.error).toBeUndefined()
    expect(h.sleeps).toEqual([])
    expect(h.requestedModels).toHaveLength(2)
    expect(h.requestedModels[1]).not.toBe(h.requestedModels[0])
  })

  it('上游建议超过上限时等待被截断到 90 秒', async () => {
    const h = await harness({
      respond: (attempt) => attempt === 0
        ? queueSse({ queueCount: 0, serviceAvailable: false, retryAfterSeconds: 300 })
        : ANSWER_SSE,
    })
    await h.run()
    expect(h.sleeps).toEqual([90_000])
  })

  it('等待期间被取消：抛 ABORTED，且不再发第二次请求', async () => {
    const controller = new AbortController()
    const h = await harness({
      signal: controller.signal,
      respond: () => queueSse({ queueCount: 0, serviceAvailable: false, retryAfterSeconds: 30 }),
      queueSleep: async () => { controller.abort() },
    })
    const result = await h.run()
    expect(result.error?.code).toBe('ABORTED')
    expect(h.requestedModels).toHaveLength(1)
  })

  it('服务持续无容量：同账号等到 180 秒预算耗尽后才终态失败', async () => {
    const h = await harness({
      respond: () => queueSse({ queueCount: 0, serviceAvailable: false, retryAfterSeconds: 30 }),
    })
    const result = await h.run()
    expect(result.error?.code).toBe('PROVIDER_ERROR')
    expect(result.error?.message).toContain('已按上游建议等待')
    expect(h.sleeps).toEqual(Array(6).fill(30_000))
    expect(h.requestedModels).toHaveLength(7)
  })

  it('真实队列等满三次仍无容量：文案说明已经等过，且不再让 harness 按同样提示重等一遍', async () => {
    const h = await harness({
      enabledModelIds: [],
      respond: () => queueSse({ queueCount: 0, serviceAvailable: true, retryAfterSeconds: 30 }),
    })
    const result = await h.run()
    expect(result.error?.code).toBe('PROVIDER_ERROR')
    expect(result.error?.message).toContain('已按上游建议等待')
    expect(h.sleeps).toEqual([30_000, 30_000, 30_000])
    expect(h.requestedModels).toHaveLength(4)
  })

  it('上游建议 60 秒时普通排队可完整等满三次（180 秒）', async () => {
    const h = await harness({
      enabledModelIds: [],
      respond: () => queueSse({ queueCount: 1, serviceAvailable: true, retryAfterSeconds: 60 }),
    })
    const result = await h.run()
    expect(result.error?.code).toBe('PROVIDER_ERROR')
    expect(h.sleeps).toEqual([60_000, 60_000, 60_000])
    expect(h.requestedModels).toHaveLength(4)
  })

  it('累计等待到 180 秒就停：上游建议 70 秒时三次也只等到上限', async () => {
    const h = await harness({
      enabledModelIds: [],
      respond: () => queueSse({ queueCount: 0, serviceAvailable: true, retryAfterSeconds: 70 }),
    })
    const result = await h.run()
    expect(result.error?.code).toBe('PROVIDER_ERROR')
    expect(h.sleeps).toEqual([70_000, 70_000, 40_000])
  })

  it('DSH_QODER_QUEUE_BUDGET_MS 同时覆盖普通排队并放宽等待次数', async () => {
    const previous = process.env.DSH_QODER_QUEUE_BUDGET_MS
    process.env.DSH_QODER_QUEUE_BUDGET_MS = '240000'
    try {
      const h = await harness({
        enabledModelIds: [],
        respond: () => queueSse({ queueCount: 1, serviceAvailable: true, retryAfterSeconds: 60 }),
      })
      const result = await h.run()
      expect(result.error?.code).toBe('PROVIDER_ERROR')
      expect(h.sleeps).toEqual([60_000, 60_000, 60_000, 60_000])
    } finally {
      if (previous === undefined) delete process.env.DSH_QODER_QUEUE_BUDGET_MS
      else process.env.DSH_QODER_QUEUE_BUDGET_MS = previous
    }
  })
})
