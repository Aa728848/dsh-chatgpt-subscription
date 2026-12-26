import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QoderAdapter, qoderToolUpdateMode } from '../../../src/host/providers/qoder/adapter.ts'
import { QoderAccountPool } from '../../../src/host/providers/qoder/account-pool.ts'
import {
  clearCachedQoderModelCatalog,
  clearCachedQoderQuota,
  loadQoderModelCatalog,
} from '../../../src/host/providers/qoder/client.ts'
import { qoderSessionId } from '../../../src/host/providers/qoder/mapper.ts'
import { bundledQoderCatalog } from '../../../src/host/providers/qoder/model-catalog.ts'
import { QoderCredentialStore, QoderModelSettingsStore, type QoderCredentials } from '../../../src/host/providers/qoder/token-store.ts'
import { promptCacheActivityStore } from '../../../src/host/common/cache-activity.ts'
import {
  QODER_BODY_ALPHABET,
  QODER_BODY_PADDING_CHAR,
  QODER_STD_ALPHABET,
} from '../../../src/host/providers/qoder/types.ts'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadQoderOutputBudget } from '../../../src/host/providers/qoder/output-budget.ts'
import { QODER_OUTPUT_CONTINUATION_PROMPT } from '../../../src/host/providers/qoder/continuation.ts'

// 适配器测试的 fetch 同时充当聊天、目录与队列传输；输出预算改用独立模块测试，
// 这里固定成默认预算，避免 QCS 探测被这些传输夹具误记成一次聊天请求。
vi.mock('../../../src/host/providers/qoder/output-budget.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/host/providers/qoder/output-budget.ts')>()
  return {
    ...actual,
    loadQoderOutputBudget: vi.fn(async () => ({ defaultTokens: 32_000, models: new Map<string, number>() })),
  }
})

beforeEach(() => {
  vi.mocked(loadQoderOutputBudget).mockResolvedValue({ defaultTokens: 32_000, models: new Map() })
})

class MemoryBackend<T> {
  private data: unknown = null
  /** 写次数：目录读取的回归断言用它证明自己没有碰号池。 */
  saveCount = 0
  async load(): Promise<T | null> { return this.data === null ? null : JSON.parse(JSON.stringify(this.data)) as T }
  async save(data: T): Promise<void> { this.saveCount += 1; this.data = JSON.parse(JSON.stringify(data)) }
  async clear(): Promise<void> { this.data = null }
}

function credentials(overrides: Partial<QoderCredentials> = {}): QoderCredentials {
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
    ...overrides,
  }
}

function frame(inner: unknown): string {
  return 'data:' + JSON.stringify({
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(inner),
    statusCodeValue: 200,
    statusCode: 'OK',
  }) + '\n'
}

const ANSWER_SSE =
  frame({ id: 'rsp-1', model: 'lite', choices: [{ delta: { content: '你好' } }] })
  + frame({ id: 'rsp-1', choices: [{ delta: { content: '，世界' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })
  + 'data:[DONE]\n'

function sseResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('qoderToolUpdateMode', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('defaults to in-history and honors the operator off switch', () => {
    expect(qoderToolUpdateMode()).toBe('in-history')
    vi.stubEnv('DSH_QODER_TOOL_UPDATE', '0')
    expect(qoderToolUpdateMode()).toBeUndefined()
  })
})

describe('QoderAdapter 端到端（mock fetch）', () => {
  it('请求：COSY 头 + 编码 body；响应：信封 SSE 拆回 text 与 usage', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool },
    )

    let seenUrl = ''
    let seenHeaders: Record<string, string> = {}
    let seenBody = ''
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes('/business/finish')) {
        seenUrl = String(input)
        seenHeaders = Object.fromEntries(new Headers(init?.headers).entries())
        seenBody = typeof init?.body === 'string' ? init.body : ''
        return sseResponse(ANSWER_SSE)
      }
      return new Response('success')
    }) as unknown as typeof fetch
    const timings: Array<Record<string, unknown>> = []
    const withFetch = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials2.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models2.json')),
      undefined,
      {
        accountPool: pool,
        fetchFn,
        timing: (record) => timings.push(record as unknown as Record<string, unknown>),
      },
    )
    void adapter

    const prepared = await withFetch.prepareCall('qoder', 'Lite')
    expect(prepared.model.toolUpdate).toBe('in-history')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder',
      model: 'Lite',
      sessionId: 'qoder-cache-activity',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never)) {
      chunks.push(chunk as Record<string, unknown>)
    }

    expect(seenUrl).toBe('https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1')
    expect(seenHeaders['authorization']).toMatch(/^Bearer COSY\.[A-Za-z0-9+/=]+\.[0-9a-f]{32}$/)
    expect(seenHeaders['cosy-user']).toBe('u-1')
    expect(seenHeaders['x-model-key']).toBe('lite')
    expect(seenHeaders['accept']).toBe('text/event-stream')
    expect(seenBody.length).toBeGreaterThan(0)
    expect(seenBody).not.toMatch(/[+/=]/)

    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('你好，世界')
    const usage = chunks.find((chunk) => chunk.type === 'usage') as { usage: { inputTokens: number; outputTokens: number } }
    expect(usage.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 })
    expect(chunks[chunks.length - 1]!.type).toBe('finish')
    expect(promptCacheActivityStore('qoder').read('qoder-cache-activity')).toMatchObject({
      totalTokens: 10,
      ttlMs: 0,
    })
    expect(timings.at(-1)).toMatchObject({ provider: 'qoder', model: 'Lite', outcome: 'completed' })
    expect(timings.at(-1)?.headersMs).toBeGreaterThanOrEqual(0)
    expect(timings.at(-1)?.firstContentMs).toBeGreaterThanOrEqual(0)
  })

  it('max_tokens 触顶且没有工具调用时续写：预算取 QCS，request set 稳定，usage 只汇总一次', async () => {
    vi.mocked(loadQoderOutputBudget).mockResolvedValue({
      defaultTokens: 32_000,
      models: new Map([['lite', 64_000]]),
    })
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-continuation-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const firstSse = frame({ id: 'rsp-1', model: 'lite', choices: [{ delta: { content: '前半' } }] })
      + frame({
        id: 'rsp-1',
        choices: [{ delta: { content: '段' }, finish_reason: 'length' }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 4,
          prompt_tokens_details: { cached_tokens: 2 },
          completion_tokens_details: { reasoning_tokens: 1 },
        },
      })
      + 'data:[DONE]\n'
    const secondSse = frame({
      id: 'rsp-2',
      model: 'lite',
      choices: [{ delta: { content: '后半' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 5 } },
    }) + 'data:[DONE]\n'
    const chatBodies: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/business/finish')) return new Response('success')
      if (!url.includes('agent_chat_generation')) return new Response('', { status: 404 })
      chatBodies.push(typeof init?.body === 'string' ? init.body : '')
      return sseResponse(chatBodies.length === 1 ? firstSse : secondSse)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder',
      model: 'Lite',
      sessionId: 'continuation-session',
      messages: [{ id: 'user-continuation', role: 'user', content: [{ type: 'text', text: '写完整答案' }] }],
    } as never)) chunks.push(chunk as Record<string, unknown>)

    expect(chatBodies).toHaveLength(2)
    const firstBody = decodeQoderBody(chatBodies[0]!)
    const secondBody = decodeQoderBody(chatBodies[1]!)
    expect(firstBody.parameters).toMatchObject({ max_tokens: 64_000 })
    expect(secondBody.parameters).toMatchObject({ max_tokens: 64_000 })
    expect(secondBody.request_set_id).toBe(firstBody.request_set_id)
    expect(secondBody.business).toMatchObject({
      id: firstBody.request_set_id,
      name: (firstBody.business as { name: string }).name,
      begin_at: (firstBody.business as { begin_at: number }).begin_at,
    })
    const secondMessages = secondBody.messages as Array<Record<string, unknown>>
    expect(secondMessages.at(-2)).toMatchObject({ role: 'assistant', content: '前半段' })
    expect(secondMessages.at(-1)).toMatchObject({ role: 'user', content: QODER_OUTPUT_CONTINUATION_PROMPT })

    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('前半段后半')
    expect(chunks.filter((chunk) => chunk.type === 'block-start').map((chunk) => chunk.index)).toEqual([0, 1])
    expect(chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.index)).toEqual([0, 1])
    expect(chunks.filter((chunk) => chunk.type === 'usage')).toHaveLength(1)
    expect(chunks.find((chunk) => chunk.type === 'usage')).toMatchObject({
      usage: { inputTokens: 23, outputTokens: 7, cacheReadTokens: 7, reasoningTokens: 1 },
    })
    const finishes = chunks.filter((chunk) => chunk.type === 'finish')
    expect(finishes).toHaveLength(1)
    expect(finishes[0]).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('触顶片段带工具调用时不续写，完整工具调用交给宿主', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-continuation-tool-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const toolSse = frame({
      id: 'rsp-tool',
      choices: [{
        delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'Bash', arguments: '{}' } }] },
        finish_reason: 'length',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }) + 'data:[DONE]\n'
    let chatCalls = 0
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes('/business/finish')) return new Response('success')
      if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
      chatCalls += 1
      return sseResponse(toolSse)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder', model: 'Lite', sessionId: 'continuation-tool',
      messages: [{ role: 'user', content: [{ type: 'text', text: '调用工具' }] }],
    } as never)) chunks.push(chunk as Record<string, unknown>)

    expect(chatCalls).toBe(1)
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toEqual([
      expect.objectContaining({ reason: { kind: 'max-tokens' } }),
    ])
  })

  it('连续触顶最多续写两次，第三次保留 max-tokens 终止', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-continuation-limit-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const maxTokensSse = frame({ id: 'rsp-max', model: 'lite', choices: [{ delta: { content: '未完' } }] })
      + frame({
        id: 'rsp-max',
        choices: [{ delta: {}, finish_reason: 'length' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      })
      + 'data:[DONE]\n'
    let chatCalls = 0
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes('/business/finish')) return new Response('success')
      if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
      chatCalls += 1
      return sseResponse(maxTokensSse)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder', model: 'Lite', sessionId: 'continuation-limit',
      messages: [{ role: 'user', content: [{ type: 'text', text: '一直写' }] }],
    } as never)) chunks.push(chunk as Record<string, unknown>)

    expect(chatCalls).toBe(3)
    expect(chunks.filter((chunk) => chunk.type === 'block-start').map((chunk) => chunk.index)).toEqual([0, 1, 2])
    expect(chunks.filter((chunk) => chunk.type === 'usage')).toEqual([
      expect.objectContaining({ usage: expect.objectContaining({ inputTokens: 30, outputTokens: 6 }) }),
    ])
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toEqual([
      expect.objectContaining({ reason: { kind: 'max-tokens' } }),
    ])
  })

  it('续写请求在出字前失败时直接报错，不重放上一段的终止帧', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-continuation-failure-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const maxTokensSse = frame({ id: 'rsp-max', model: 'lite', choices: [{ delta: { content: '未完' }, finish_reason: 'length' }] })
      + 'data:[DONE]\n'
    let chatCalls = 0
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes('/business/finish')) return new Response('success')
      if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
      chatCalls += 1
      if (chatCalls === 1) return sseResponse(maxTokensSse)
      return new Response('upstream unavailable', { status: 500 })
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    await expect((async () => {
      for await (const chunk of prepared.stream({
        provider: 'qoder', model: 'Lite', sessionId: 'continuation-failure',
        messages: [{ role: 'user', content: [{ type: 'text', text: '写答案' }] }],
      } as never)) chunks.push(chunk as Record<string, unknown>)
    })()).rejects.toThrow(/500/)

    expect(chatCalls).toBe(2)
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('未完')
    expect(chunks.some((chunk) => chunk.type === 'finish' || chunk.type === 'usage')).toBe(false)
  })

  it('续写请求在出字前额度用尽时冷却当前账号并由下一个账号接续', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-continuation-quota-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount({ ...credentials(), uid: 'u-1', accessToken: 'jt-1' })
    await pool.addAccount({ ...credentials(), uid: 'u-2', accessToken: 'jt-2' })
    const maxTokensSse = frame({
      id: 'rsp-max',
      model: 'lite',
      choices: [{ delta: { content: '前半' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }) + 'data:[DONE]\n'
    const stopSse = frame({
      id: 'rsp-stop',
      model: 'lite',
      choices: [{ delta: { content: '后半' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 3 },
    }) + 'data:[DONE]\n'
    const seenUsers: string[] = []
    let chatCalls = 0
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const user = new Headers(init?.headers).get('cosy-user') ?? ''
      if (String(input).includes('/business/finish')) return new Response('success')
      if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
      seenUsers.push(user)
      chatCalls += 1
      if (chatCalls === 1) return sseResponse(maxTokensSse)
      if (chatCalls === 2) {
        return new Response('data:' + JSON.stringify({
          headers: { 'Content-Type': ['application/json'] },
          body: JSON.stringify({ code: 112, message: 'quota exhausted' }),
          statusCodeValue: 403,
          statusCode: 'FORBIDDEN',
        }) + '\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return sseResponse(stopSse)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder', model: 'Lite', sessionId: 'continuation-quota',
      messages: [{ role: 'user', content: [{ type: 'text', text: '写完整答案' }] }],
    } as never)) chunks.push(chunk as Record<string, unknown>)

    expect(seenUsers).toEqual(['u-1', 'u-1', 'u-2'])
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('前半后半')
    expect(chunks.filter((chunk) => chunk.type === 'block-start').map((chunk) => chunk.index)).toEqual([0, 1])
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toEqual([
      expect.objectContaining({ reason: { kind: 'stop' } }),
    ])
    const accounts = await pool.listAccounts()
    expect(accounts.some(account => account.cooldownReason?.includes('额度已用尽'))).toBe(true)
  })

  it('已产生内容后额度用尽时不重放，但仍冷却当前账号', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-post-content-quota-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const partialThenQuota = frame({
      id: 'rsp-partial', model: 'lite', choices: [{ delta: { content: '已经输出' } }],
    }) + 'data:' + JSON.stringify({
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ code: 112, message: 'quota exhausted' }),
      statusCodeValue: 403,
      statusCode: 'FORBIDDEN',
    }) + '\n'
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes('/business/finish')) return new Response('success')
      if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
      return sseResponse(partialThenQuota)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    let caught: { code?: string } | undefined
    try {
      for await (const chunk of prepared.stream({
        provider: 'qoder', model: 'Lite', sessionId: 'post-content-quota',
        messages: [{ role: 'user', content: [{ type: 'text', text: '写答案' }] }],
      } as never)) chunks.push(chunk as Record<string, unknown>)
    } catch (error) {
      caught = error as { code?: string }
    }

    expect(caught?.code).toBe('QUOTA')
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('已经输出')
    const accounts = await pool.listAccounts()
    expect(accounts.some(account => account.cooldownReason?.includes('额度已用尽'))).toBe(true)
  })

  it('续写请求排队时留在同一模型和账号，等待后继续而不拼接其它路由', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-continuation-model-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    await pool.addAccount({ ...credentials(), uid: 'u-2', accessToken: 'jt-2' })
    const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    await settingsStore.updateSettings({ enabledModelIds: ['Lite', 'Qwen3.8-Flash'] })
    const maxTokensSse = frame({
      id: 'rsp-max',
      model: 'lite',
      choices: [{ delta: { content: '前半' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }) + 'data:[DONE]\n'
    const stopSse = frame({
      id: 'rsp-stop',
      model: 'lite',
      choices: [{ delta: { content: '后半' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 2 },
    }) + 'data:[DONE]\n'
    const requestedModelKeys: string[] = []
    const requestedUsers: string[] = []
    let chatCalls = 0
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/ask/queue/status')) return Response.json({ isQueued: false })
      if (url.includes('/ask/finish') || url.includes('/business/finish')) return new Response('success')
      if (!url.includes('agent_chat_generation')) return new Response('', { status: 404 })
      chatCalls += 1
      requestedModelKeys.push(new Headers(init?.headers).get('x-model-key') ?? '')
      requestedUsers.push(new Headers(init?.headers).get('cosy-user') ?? '')
      if (chatCalls === 1) return sseResponse(maxTokensSse)
      if (chatCalls === 2) {
        return new Response(JSON.stringify({
          code: 10605,
          subCode: 'RESOURCE_LIMIT',
          queueCount: 4,
          retryAfterSeconds: 1,
          serviceAvailable: true,
        }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      return sseResponse(stopSse)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      settingsStore,
      undefined,
      { accountPool: pool, fetchFn, queueSleep: async () => undefined },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder', model: 'Lite', sessionId: 'continuation-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: '写答案' }] }],
    } as never)) chunks.push(chunk as Record<string, unknown>)

    expect(requestedModelKeys).toEqual(['lite', 'lite', 'lite'])
    expect(requestedUsers).toEqual(['u-1', 'u-1', 'u-1'])
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('前半后半')
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toEqual([
      expect.objectContaining({ reason: { kind: 'stop' } }),
    ])
  })

  it('辅助请求续写时沿用首段 begin_at，且不闭合 business', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-continuation-auxiliary-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const firstSse = frame({
      id: 'rsp-aux-1',
      model: 'lite',
      choices: [{ delta: { content: '标题' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }) + 'data:[DONE]\n'
    const secondSse = frame({
      id: 'rsp-aux-2',
      model: 'lite',
      choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 2 },
    }) + 'data:[DONE]\n'
    const chatBodies: string[] = []
    let finishCalls = 0
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/business/finish')) {
        finishCalls += 1
        return new Response('success')
      }
      if (!url.includes('agent_chat_generation')) return new Response('', { status: 404 })
      chatBodies.push(typeof init?.body === 'string' ? init.body : '')
      return sseResponse(chatBodies.length === 1 ? firstSse : secondSse)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )
    let now = 1_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => { now += 1; return now })
    try {
      const prepared = await adapter.prepareCall('qoder', 'Lite')
      for await (const _chunk of prepared.stream({
        provider: 'qoder', model: 'Lite', sessionId: 'continuation-auxiliary',
        purpose: 'session-title',
        messages: [{ role: 'user', content: [{ type: 'text', text: '生成标题' }] }],
      } as never)) void _chunk
    } finally {
      nowSpy.mockRestore()
    }

    expect(chatBodies).toHaveLength(2)
    const firstBusiness = decodeQoderBody(chatBodies[0]!).business as { begin_at: number }
    const secondBusiness = decodeQoderBody(chatBodies[1]!).business as { begin_at: number }
    expect(secondBusiness.begin_at).toBe(firstBusiness.begin_at)
    expect(finishCalls).toBe(0)
  })

  it('工具步不闭合 business，最终回答只闭合一次且 begin_at 不变', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-business-adapter-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const toolSse = frame({ id: 'rsp-tool', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'Bash', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }) + 'data:[DONE]\n'
    const chatBodies: string[] = []
    const finishBodies: string[] = []
    let chatCalls = 0
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/business/finish')) {
        finishBodies.push(typeof init?.body === 'string' ? init.body : '')
        return new Response('success')
      }
      chatBodies.push(typeof init?.body === 'string' ? init.body : '')
      chatCalls += 1
      return sseResponse(chatCalls === 1 ? toolSse : ANSWER_SSE)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )
    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const request = {
      provider: 'qoder', model: 'Lite', sessionId: 'business-session',
      messages: [{ id: 'business-user', role: 'user', content: [{ type: 'text', text: '修复闭合' }] }],
    } as never
    for await (const _ of prepared.stream(request)) void _
    expect(finishBodies).toHaveLength(0)
    for await (const _ of prepared.stream(request)) void _
    await vi.waitFor(() => expect(finishBodies).toHaveLength(1))
    const firstBusiness = decodeQoderBody(chatBodies[0]!).business as { begin_at: number }
    const secondBusiness = decodeQoderBody(chatBodies[1]!).business as { begin_at: number }
    expect(secondBusiness.begin_at).toBe(firstBusiness.begin_at)
    const finishEnvelope = decodeQoderBody(finishBodies[0]!) as { payload: string }
    const finishPayload = JSON.parse(finishEnvelope.payload) as { event_data: { business: { stage: string } } }
    expect(finishPayload.event_data.business.stage).toBe('complete')
    for await (const _ of prepared.stream({ ...(request as object), purpose: 'session-title' } as never)) void _
    expect(finishBodies).toHaveLength(1)
  })

  it('排队注释建立 lease；成功和取消都以稳定的 request set 调 finish', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-queue-adapter-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const queueSse = ": Qoder queued the request for lite (this plan's queue: p3, 1 ahead); try again in 10s\n" + ANSWER_SSE
    let finishCalls = 0
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/ask/queue/status')) {
        return Response.json({ isQueued: true, modelKey: 'lite', queueType: 'p3', queueCount: 1, retryAfterSeconds: 10, serviceAvailable: true })
      }
      if (url.includes('/ask/finish')) {
        finishCalls += 1
        return new Response('')
      }
      return sseResponse(queueSse)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )
    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const request = {
      provider: 'qoder',
      model: 'Lite',
      sessionId: 'queue-session',
      messages: [{ id: 'user-queue', role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never

    for await (const _ of prepared.stream(request)) void _
    await vi.waitFor(() => expect(finishCalls).toBe(1))

    const cancelled = new AbortController()
    const prepared2 = await adapter.prepareCall('qoder', 'Lite')
    const iterator = prepared2.stream({ ...(request as object), signal: cancelled.signal } as never)[Symbol.asyncIterator]()
    await iterator.next()
    cancelled.abort()
    await iterator.return?.()
    await vi.waitFor(() => expect(finishCalls).toBe(2))
  })

  it('没登录时给 MISSING_CREDENTIAL，而不是发一个必然 401 的请求', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-empty-'))
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { fetchFn: (async () => { throw new Error('must not be called') }) as unknown as typeof fetch },
    )
    const prepared = await adapter.prepareCall('qoder', 'Lite')
    await expect((async () => {
      for await (const chunk of prepared.stream({
        provider: 'qoder',
        model: 'Lite',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as never)) void chunk
    })()).rejects.toThrow(/还没有登录/)
  })

  it('listModels：总开关关掉后一个模型都不暴露；兜底目录让选择器不为空', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-list-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      settingsStore,
      undefined,
      { accountPool: pool, fetchFn: (async () => new Response('{}')) as unknown as typeof fetch },
    )
    const listed = await adapter.listModels('qoder')
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.some((model) => model.id === 'Lite')).toBe(true)

    await settingsStore.updateSettings({ enabled: false })
    expect(await adapter.listModels('qoder')).toEqual([])
  })

  it('listModels：三态 —— null 全部可用、[] 一个都不给、非空白名单', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-tri-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      settingsStore,
      undefined,
      { accountPool: pool, fetchFn: (async () => new Response('{}')) as unknown as typeof fetch },
    )

    expect((await settingsStore.read()).enabledModelIds).toBeNull()
    const all = await adapter.listModels('qoder')
    expect(all.length).toBeGreaterThan(0)

    await settingsStore.updateSettings({ enabledModelIds: [] })
    expect(await adapter.listModels('qoder')).toEqual([])

    // 拿它筛兜底表只会把这一行整个筛没（见下面「白名单只在实时目录上收敛」那一组）。
    await settingsStore.updateSettings({ enabledModelIds: ['Lite', 'gone-from-upstream'] })
    expect((await adapter.listModels('qoder')).length).toBe(all.length)

    await settingsStore.updateSettings({ enabledModelIds: null })
    expect((await adapter.listModels('qoder')).length).toBe(all.length)
  })

  it('上游排队（HTTP 200 + 错误信封）不再被说成「API 密钥无效」，账号也不被判成要重新登录', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-queue-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const fetchFn = (async () => new Response(
      'data:' + JSON.stringify({
        headers: { 'Content-Type': ['application/json'] },
        body: JSON.stringify({
          code: 10605,
          subCode: 'RESOURCE_LIMIT',
          modelKey: 'dfmodel',
          queueCount: 3239,
          retryAfterSeconds: 30,
          serviceAvailable: false,
        }),
        statusCodeValue: 403,
        statusCode: 'FORBIDDEN',
      }) + '\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      // 排队等待由本线路自己做：注入不睡的等待，避免这条分类测试真等 30 秒。
      { accountPool: pool, fetchFn, queueSleep: async () => undefined },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    let caught: { code?: string; message?: string } | undefined
    try {
      for await (const chunk of prepared.stream({
        provider: 'qoder',
        model: 'Lite',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as never)) void chunk
    } catch (error) {
      caught = error as { code?: string; message?: string }
    }
    // 本线路已经等过：归终态 PROVIDER_ERROR，避免 DSH 再把整段等待自动重试一遍。
    expect(caught?.code).toBe('PROVIDER_ERROR')
    expect(caught?.message).toContain('排队')
    // 上游给了 30 秒建议：本回合等过再报错，而不是让用户以为一次都没试。
    expect(caught?.message).toContain('已按上游建议等待')
    // 凭据是好的：账号没有被判成「要重新登录」。
    const accounts = await pool.listAccounts()
    expect(accounts.every((account) => account.authStatus !== 'expired')).toBe(true)
  })

  it('模型排队等待时自动按已启用模型列表轮询切换到下一个可用模型', async () => {
    clearCachedQoderModelCatalog()
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-model-rotate-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    await settingsStore.updateSettings({
      enabledModelIds: ['DeepSeek-Flash', 'Qwen3.8-Flash', 'Lite'],
    })

    const requestedModelKeys: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/model/list')) {
        return Response.json({
          chat: [
            { key: 'dfmodel', display_name: 'DeepSeek-Flash', enable: true },
            { key: 'qfmodel', display_name: 'Qwen3.8-Flash', enable: true },
            { key: 'lite', display_name: 'Lite', enable: true },
          ],
        })
      }
      if (!url.includes('agent_chat_generation')) return new Response('', { status: 404 })
      const headers = Object.fromEntries(new Headers(init?.headers).entries())
      const modelKey = headers['x-model-key'] ?? ''
      requestedModelKeys.push(modelKey)
      if (modelKey === 'dfmodel') {
        return new Response(
          'data:' + JSON.stringify({
            headers: { 'Content-Type': ['application/json'] },
            body: JSON.stringify({
              code: 10605,
              subCode: 'REOSURCE_LIMIT',
              modelKey: 'dfmodel',
              queueCount: 3239,
              retryAfterSeconds: 30,
              serviceAvailable: false,
            }),
            statusCodeValue: 403,
            statusCode: 'FORBIDDEN',
          }) + '\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return sseResponse(ANSWER_SSE)
    }) as unknown as typeof fetch

    await loadQoderModelCatalog(
      { accessToken: 'jt-test', region: 'global', uid: 'u-1', email: null, accountName: null },
      { fetchFn },
    )

    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      settingsStore,
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'DeepSeek-Flash')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder',
      model: 'DeepSeek-Flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never)) {
      chunks.push(chunk as Record<string, unknown>)
    }

    expect(requestedModelKeys).toEqual(['dfmodel', 'qfmodel'])
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('你好，世界')
  })

  it('HTTP 403 报告当前模型暂时不可用时，自动切换下一个已启用模型而不是判账号失效', async () => {
    clearCachedQoderModelCatalog()
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-model-unavailable-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    await settingsStore.updateSettings({
      enabledModelIds: ['DeepSeek-Flash', 'Qwen3.8-Flash', 'Lite'],
    })

    const requestedModelKeys: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/model/list')) {
        return Response.json({
          chat: [
            { key: 'dfmodel', display_name: 'DeepSeek-Flash', enable: true },
            { key: 'qfmodel', display_name: 'Qwen3.8-Flash', enable: true },
            { key: 'lite', display_name: 'Lite', enable: true },
          ],
        })
      }
      if (!url.includes('agent_chat_generation')) return new Response('', { status: 404 })
      const headers = Object.fromEntries(new Headers(init?.headers).entries())
      const modelKey = headers['x-model-key'] ?? ''
      requestedModelKeys.push(modelKey)
      if (modelKey === 'dfmodel') {
        return new Response(JSON.stringify({
          code: 403,
          message: 'The current model is temporarily unavailable. Please try again later.',
          requestId: 'req-model-unavailable',
        }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      return sseResponse(ANSWER_SSE)
    }) as unknown as typeof fetch

    await loadQoderModelCatalog(
      { accessToken: 'jt-test', region: 'global', uid: 'u-1', email: null, accountName: null },
      { fetchFn },
    )

    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      settingsStore,
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'DeepSeek-Flash')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder',
      model: 'DeepSeek-Flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never)) {
      chunks.push(chunk as Record<string, unknown>)
    }

    expect(requestedModelKeys).toEqual(['dfmodel', 'qfmodel'])
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('你好，世界')
    const accounts = await pool.listAccounts()
    expect(accounts.every((account) => account.authStatus !== 'expired')).toBe(true)
  })

  it('每日额度用尽（403 + code 110）不判账号失效，并自动轮询到下一个可用账号', async () => {
    clearCachedQoderModelCatalog()
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-pool-rotate-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount({ ...credentials(), uid: 'u-1', accessToken: 'jt-1' })
    await pool.addAccount({ ...credentials(), uid: 'u-2', accessToken: 'jt-2' })

    const seenUsers: string[] = []
    const finishUsers: string[] = []
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries())
      const user = headers['cosy-user'] ?? ''
      if (String(_input).includes('/business/finish')) {
        finishUsers.push(user)
        return new Response('success')
      }
      seenUsers.push(user)
      if (user === 'u-1') {
        return new Response(
          'data:' + JSON.stringify({
            headers: { 'Content-Type': ['application/json'] },
            body: JSON.stringify({ code: 110, message: 'Billing daily count exceeded' }),
            statusCodeValue: 403,
            statusCode: 'FORBIDDEN',
          }) + '\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return sseResponse(ANSWER_SSE)
    }) as unknown as typeof fetch

    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder',
      model: 'Lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never)) {
      chunks.push(chunk as Record<string, unknown>)
    }

    expect(seenUsers).toEqual(['u-1', 'u-2'])
    expect(finishUsers).toEqual(['u-1', 'u-2'])
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('你好，世界')
    // 每日额度只让这个账号冷却，不能把它标成「需重新登录」。
    const accounts = await pool.listAccounts()
    expect(accounts.every((account) => account.authStatus !== 'expired')).toBe(true)
    expect(accounts.some((account) => account.cooldownReason?.includes('额度已用尽'))).toBe(true)
  })

  it('146 要求付费确认时自动带 Cosy-Paid-Confirmed 重试一次，不冷却账号', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-paid-confirm-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    let attempts = 0
    const requestHeaders: Headers[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/business/finish')) return new Response('success')
      if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
      attempts += 1
      requestHeaders.push(new Headers(init?.headers))
      if (attempts === 1) {
        return new Response(JSON.stringify({
          code: 146,
          message: 'Daily allowance exhausted. Confirm to continue at 0.8 times the normal model price using credits.',
          confirmationExpiresAt: 1796745600000,
          modelKey: 'mmodel_latest',
          subCode: 'MODEL_PAID_CONFIRM_REQUIRED',
        }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      return sseResponse(ANSWER_SSE)
    }) as unknown as typeof fetch

    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder',
      model: 'Lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never)) {
      chunks.push(chunk as Record<string, unknown>)
    }

    expect(attempts).toBe(2)
    expect(requestHeaders[0]?.get('cosy-paid-confirmed')).toBeNull()
    expect(requestHeaders[1]?.get('cosy-paid-confirmed')).toBe('true')
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('你好，世界')
    const [account] = await pool.listAccounts()
    expect(account?.authStatus).toBeUndefined()
    expect(account?.cooldownUntil).toBeUndefined()
  })

  it('付费确认只自动重试一次：第二次仍要求确认时按额度失败结束', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-paid-confirm-fail-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    let attempts = 0
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes('/business/finish')) return new Response('success')
      if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
      attempts += 1
      return new Response(JSON.stringify({
        code: 146,
        message: 'Daily allowance exhausted. Confirm to continue at 0.8 times the normal model price using credits.',
        confirmationExpiresAt: 1796745600000,
        modelKey: 'mmodel_latest',
        subCode: 'MODEL_PAID_CONFIRM_REQUIRED',
      }), { status: 403, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    let caught: { code?: string; message?: string } | undefined
    try {
      for await (const chunk of prepared.stream({
        provider: 'qoder',
        model: 'Lite',
        messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
      } as never)) void chunk
    } catch (error) {
      caught = error as { code?: string; message?: string }
    }

    expect(attempts).toBe(2)
    expect(caught?.code).toBe('QUOTA')
    expect(caught?.message).toContain('自动确认使用积分')
    const [account] = await pool.listAccounts()
    expect(account?.cooldownUntil).toBeGreaterThan(Date.now())
  })

  it('确认头只发一次：带确认的请求遇到排队后普通重试不再重复确认', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-paid-confirm-once-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    let attempts = 0
    const requestHeaders: Headers[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/business/finish')) return new Response('success')
      if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
      attempts += 1
      requestHeaders.push(new Headers(init?.headers))
      if (attempts === 1) {
        return new Response(JSON.stringify({
          code: 146,
          message: 'Daily allowance exhausted. Confirm to continue at 0.8 times the normal model price using credits.',
          confirmationExpiresAt: 1796745600000,
          modelKey: 'mmodel_latest',
          subCode: 'MODEL_PAID_CONFIRM_REQUIRED',
        }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      if (attempts === 2) {
        return new Response(JSON.stringify({
          code: 10605,
          subCode: 'RESOURCE_LIMIT',
          queueCount: 0,
          retryAfterSeconds: 1,
          serviceAvailable: false,
        }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      return sseResponse(ANSWER_SSE)
    }) as unknown as typeof fetch

    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool, fetchFn, queueSleep: async () => undefined },
    )

    const prepared = await adapter.prepareCall('qoder', 'Lite')
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder',
      model: 'Lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never)) {
      chunks.push(chunk as Record<string, unknown>)
    }

    expect(attempts).toBe(3)
    expect(requestHeaders[0]?.get('cosy-paid-confirmed')).toBeNull()
    expect(requestHeaders[1]?.get('cosy-paid-confirmed')).toBe('true')
    expect(requestHeaders[2]?.get('cosy-paid-confirmed')).toBeNull()
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('你好，世界')
  })

  it('只有单个账号时，每日额度用尽也只是冷却，冷却后可继续使用同一账号', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-daily-recovery-'))
      const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
      await pool.addAccount(credentials())
      let attempts = 0
      const fetchFn = (async (input: RequestInfo | URL) => {
        if (!String(input).includes('agent_chat_generation')) return new Response('', { status: 404 })
        attempts += 1
        if (attempts === 1) {
          return new Response(JSON.stringify({
            code: 110,
            message: 'Billing daily count exceeded',
          }), { status: 403, headers: { 'content-type': 'application/json' } })
        }
        return sseResponse(ANSWER_SSE)
      }) as unknown as typeof fetch
      const adapter = new QoderAdapter(
        new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
        new QoderModelSettingsStore(path.join(dir, 'models.json')),
        undefined,
        { accountPool: pool, fetchFn },
      )

      const prepared = await adapter.prepareCall('qoder', 'Lite')
      let caught: { code?: string; message?: string } | undefined
      try {
        for await (const chunk of prepared.stream({
          provider: 'qoder',
          model: 'Lite',
          messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
        } as never)) void chunk
      } catch (error) {
        caught = error as { code?: string; message?: string }
      }
      expect(caught?.code).toBe('QUOTA')
      expect(caught?.message).not.toContain('Sign the account in again')
      const [account] = await pool.listAccounts()
      expect(account?.authStatus).toBeUndefined()
      expect(account?.cooldownUntil).toBeGreaterThan(Date.now())

      vi.setSystemTime((account?.cooldownUntil ?? Date.now()) + 1)
      const retry = await adapter.prepareCall('qoder', 'Lite')
      const chunks: Array<Record<string, unknown>> = []
      for await (const chunk of retry.stream({
        provider: 'qoder',
        model: 'Lite',
        messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
      } as never)) {
        chunks.push(chunk as Record<string, unknown>)
      }
      const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
      expect(text).toBe('你好，世界')
      expect(attempts).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

function quotaPayload(withSota: boolean): Record<string, unknown> {
  return {
    userQuota: { total: 20_000, used: 0, remaining: 20_000, unit: 'credits' },
    dedicatedResourcePackages: [{
      total: withSota ? 10_000 : 1_000,
      used: 0,
      remaining: withSota ? 10_000 : 1_000,
      unit: 'credits',
      expiresAt: Date.now() + 3_600_000,
      available: true,
      status: 'QUOTA_DETAIL_STATUS_ACTIVE',
      displayLabels: [{ dimension: 'title', value: withSota ? 'sota model series' : 'qbot model series' }],
    }],
  }
}

describe('QoderAdapter 输出预算解析', () => {
  beforeEach(() => {
    clearCachedQoderModelCatalog()
  })

  afterEach(() => {
    clearCachedQoderModelCatalog()
    vi.unstubAllEnvs()
  })

  async function adapterWithPool(): Promise<{ adapter: QoderAdapter; settingsStore: QoderModelSettingsStore }> {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-budget-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      settingsStore,
      undefined,
      { accountPool: pool },
    )
    return { adapter, settingsStore }
  }

  it('模型解析向宿主报告 QCS 的逐模型预算', async () => {
    vi.mocked(loadQoderOutputBudget).mockResolvedValue({
      defaultTokens: 32_000,
      models: new Map([['lite', 64_000]]),
    })
    const resolved = await (await adapterWithPool()).adapter.resolveModel('qoder', 'Lite')
    expect(resolved.defaultMaxTokens).toBe(64_000)
  })

  it('目录明确声明的输出上限优先于 QCS 覆盖', async () => {
    const fetchFn = (async () => Response.json({
      chat: [{ key: 'lite', display_name: 'Lite', enable: true, max_output_tokens: 48_000 }],
    })) as unknown as typeof fetch
    await loadQoderModelCatalog(
      { accessToken: 'jt-test', region: 'global', uid: 'u-1', email: null, accountName: null },
      { fetchFn },
    )
    vi.mocked(loadQoderOutputBudget).mockResolvedValue({
      defaultTokens: 32_000,
      models: new Map([['lite', 64_000]]),
    })
    const resolved = await (await adapterWithPool()).adapter.resolveModel('qoder', 'Lite')
    expect(resolved.defaultMaxTokens).toBe(48_000)
  })

  it('逐模型覆盖与环境变量支持 100K 输出不被 32K 夹住，并按上下文窗口钳位', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-kimi-budget-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    const chatBodies: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/business/finish')) return new Response('success')
      chatBodies.push(typeof init?.body === 'string' ? init.body : '')
      return sseResponse(ANSWER_SSE)
    }) as unknown as typeof fetch
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      settingsStore,
      undefined,
      { accountPool: pool, fetchFn },
    )

    vi.stubEnv('QODER_MAX_OUTPUT_TOKENS', '96000')
    expect((await adapter.resolveModel('qoder', 'Kimi-K3.2-Flash')).defaultMaxTokens).toBe(96_000)

    await settingsStore.updateSettings({ maxTokensOverrides: { 'Kimi-K3.2-Flash': 100_000 } })
    const resolved = await adapter.resolveModel('qoder', 'Kimi-K3.2-Flash')
    expect(resolved.defaultMaxTokens).toBe(100_000)

    const prepared = await adapter.prepareCall('qoder', 'Kimi-K3.2-Flash')
    for await (const _chunk of prepared.stream({
      provider: 'qoder',
      model: 'Kimi-K3.2-Flash',
      sessionId: 'kimi-100k',
      messages: [{ role: 'user', content: [{ type: 'text', text: '写长文' }] }],
    } as never)) void _chunk
    expect(decodeQoderBody(chatBodies[0]!).parameters).toMatchObject({ max_tokens: 100_000 })

    // 上下文窗口收紧到 64K 时，真实发出的 max_tokens 同步被钳位到 64K，且 resolveModel 不会输出超窗预留。
    await settingsStore.updateSettings({ contextWindowOverrides: { 'Kimi-K3.2-Flash': 64_000 } })
    expect((await adapter.resolveModel('qoder', 'Kimi-K3.2-Flash')).defaultMaxTokens).toBeUndefined()
    const clampedCall = await adapter.prepareCall('qoder', 'Kimi-K3.2-Flash')
    for await (const _chunk of clampedCall.stream({
      provider: 'qoder',
      model: 'Kimi-K3.2-Flash',
      sessionId: 'kimi-clamped',
      messages: [{ role: 'user', content: [{ type: 'text', text: '写短文' }] }],
    } as never)) void _chunk
    expect(decodeQoderBody(chatBodies[1]!).parameters).toMatchObject({ max_tokens: 64_000 })
  })
})

describe('QoderAdapter SOTA 专属积分保护', () => {
  beforeEach(() => {
    clearCachedQoderModelCatalog()
    clearCachedQoderQuota()
  })

  afterEach(() => {
    // 实时目录与额度都是进程级缓存；不还原会让后面的目录/图片用例读到本组夹具。
    clearCachedQoderModelCatalog()
    clearCachedQoderQuota()
  })

  async function rig(options: {
    sotaByUid: Readonly<Record<string, boolean>>
    enabled: boolean
    exhaustAfterPrepare?: () => boolean
  }): Promise<{
    adapter: QoderAdapter
    chatCalls: () => number
    chatUsers: () => string[]
    quotaCalls: () => number
  }> {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-sota-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials({ uid: 'ordinary', accessToken: 'jt-ordinary' }))
    await pool.addAccount(credentials({ uid: 'sota', accessToken: 'jt-sota' }))
    const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    await settingsStore.updateSettings({ sotaModelsRequireCredits: options.enabled })

    let chatCalls = 0
    let quotaCalls = 0
    const chatUsers: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/model/list')) {
        return Response.json({
          chat: [
            { key: 'lite', display_name: 'Lite', enable: true },
            { key: 'smodel', display_name: 'Sonus', enable: true },
            { key: 'cmodel', display_name: 'Cantus', enable: true },
          ],
        })
      }
      if (url.includes('/quota/usage')) {
        quotaCalls += 1
        const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? ''
        const uid = token === 'jt-sota' ? 'sota' : 'ordinary'
        const withSota = options.exhaustAfterPrepare?.() === true ? false : options.sotaByUid[uid] === true
        return Response.json(quotaPayload(withSota))
      }
      if (url.includes('/business/finish')) return new Response('success')
      if (url.includes('/service/pro/sse/agent_chat_generation')) {
        chatCalls += 1
        chatUsers.push(new Headers(init?.headers).get('cosy-user') ?? '')
        return sseResponse(ANSWER_SSE)
      }
      return new Response('', { status: 404 })
    }) as unknown as typeof fetch

    await loadQoderModelCatalog(
      { accessToken: 'jt-ordinary', region: 'global', uid: 'ordinary', email: null, accountName: null },
      { fetchFn },
    )
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      settingsStore,
      undefined,
      { accountPool: pool, fetchFn },
    )
    return { adapter, chatCalls: () => chatCalls, chatUsers: () => [...chatUsers], quotaCalls: () => quotaCalls }
  }

  it('混合池只把 Sonus 交给有 SOTA 积分的账号', async () => {
    const { adapter, chatCalls, chatUsers } = await rig({ sotaByUid: { sota: true }, enabled: true })
    const prepared = await adapter.prepareCall('qoder', 'Sonus')
    for await (const _ of prepared.stream({
      provider: 'qoder', model: 'Sonus', sessionId: 'sota-mixed',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)) void _
    expect(chatCalls()).toBe(1)
    expect(chatUsers()).toEqual(['sota'])
  })

  it('没有任何账号有 SOTA 积分时，请求在发送前明确失败', async () => {
    const { adapter, chatCalls } = await rig({ sotaByUid: {}, enabled: true })
    await expect(adapter.prepareCall('qoder', 'Cantus')).rejects.toThrow(/SOTA/)
    expect(chatCalls()).toBe(0)
  })

  it('准备后积分被扣尽时，发送前强制重读并拒绝，不再落到普通 Credits', async () => {
    let exhausted = false
    const { adapter, chatCalls } = await rig({
      sotaByUid: { ordinary: true },
      enabled: true,
      exhaustAfterPrepare: () => exhausted,
    })
    const prepared = await adapter.prepareCall('qoder', 'Sonus')
    exhausted = true
    await expect((async () => {
      for await (const _ of prepared.stream({
        provider: 'qoder', model: 'Sonus', sessionId: 'sota-exhausted',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as never)) void _
    })()).rejects.toThrow(/SOTA/)
    expect(chatCalls()).toBe(0)
  })

  it('开关关闭时保持现状：不读 SOTA 额度，普通账号照常接请求', async () => {
    const { adapter, chatCalls, quotaCalls } = await rig({ sotaByUid: {}, enabled: false })
    const prepared = await adapter.prepareCall('qoder', 'Sonus')
    for await (const _ of prepared.stream({
      provider: 'qoder', model: 'Sonus', sessionId: 'sota-off',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)) void _
    expect(chatCalls()).toBe(1)
    expect(quotaCalls()).toBe(0)
  })

  it('开关开启且无 SOTA 积分时，模型列表隐藏 Sonus / Cantus', async () => {
    const { adapter } = await rig({ sotaByUid: {}, enabled: true })
    const listed = await adapter.listModels('qoder')
    expect(listed.map((model) => model.id)).toContain('Lite')
    expect(listed.map((model) => model.id)).not.toContain('Sonus')
    expect(listed.map((model) => model.id)).not.toContain('Cantus')
  })
})

/**
 * 反解 Qoder 的 body codec（`encodeQoderBody` 的逆运算）。
 */
function decodeQoderBody(encoded: string): Record<string, unknown> {
  const reverse = new Map<string, string>()
  for (let i = 0; i < QODER_STD_ALPHABET.length; i++) {
    reverse.set(QODER_BODY_ALPHABET[i]!, QODER_STD_ALPHABET[i]!)
  }
  reverse.set(QODER_BODY_PADDING_CHAR, '=')
  let std = ''
  for (const char of encoded) std += reverse.get(char) ?? char
  const n = std.length
  const third = Math.floor(n / 3)
  const original = std.slice(n - third) + std.slice(third, n - third) + std.slice(0, third)
  return JSON.parse(Buffer.from(original, 'base64').toString('utf8')) as Record<string, unknown>
}

async function postOnce(options: {
  uid?: string | null
  attachments?: unknown
  model?: string
  messages?: unknown[]
}): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-session-'))
  const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
  await pool.addAccount({ ...credentials(), uid: options.uid === undefined ? 'u-1' : options.uid })
  let seenBody = ''
  const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(_input).includes('/business/finish')) {
      seenBody = typeof init?.body === 'string' ? init.body : ''
      return sseResponse(ANSWER_SSE)
    }
    return new Response('success')
  }) as unknown as typeof fetch
  const adapter = new QoderAdapter(
    new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
    new QoderModelSettingsStore(path.join(dir, 'models.json')),
    undefined,
    { accountPool: pool, fetchFn, attachments: options.attachments as never },
  )
  const model = options.model ?? 'Auto'
  const prepared = await adapter.prepareCall('qoder', model)
  for await (const chunk of prepared.stream({
    provider: 'qoder',
    model,
    sessionId: 'sess-1',
    messages: options.messages ?? [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
  } as never)) void chunk
  return decodeQoderBody(seenBody)
}

describe('QoderAdapter：session_id 的稳定段按「账号 + 模型」', () => {
  it('★ 同一账号两次请求落在同一段会话上（缓存亲和）', async () => {
    const first = await postOnce({ uid: 'u-1' })
    const second = await postOnce({ uid: 'u-1' })

    expect(first.session_id).toBe(second.session_id)
    expect(first.session_id).toBe(qoderSessionId('u-1', 'auto', 'sess-1'))
  })

  it('★ 换账号就换一段：两个账号的对话不能串到同一段会话上', async () => {
    const first = await postOnce({ uid: 'u-1' })
    const second = await postOnce({ uid: 'u-2' })

    expect(first.session_id).not.toBe(second.session_id)
    expect((first.session_id as string).split('-').slice(1))
      .toEqual((second.session_id as string).split('-').slice(1))
  })

  it('uid 缺失时保持旧兜底：稳定段只由模型决定', async () => {
    const legacy = await postOnce({ uid: null })

    expect(legacy.session_id).toBe(qoderSessionId('', 'auto', 'sess-1'))
  })
})

describe('QoderAdapter：图片预算按真正上线的字节算', () => {
  const OLD_BIG_IMAGE = {
    attachmentId: 'img-old',
    mediaType: 'image/png',
    bytes: 12_000_000,
    width: 4000,
    height: 3000,
  }
  const NEW_SMALL_IMAGE = {
    attachmentId: 'img-new',
    mediaType: 'image/png',
    bytes: 64,
    width: 4000,
    height: 3000,
  }
  const OLD_BIG_VERSION = Buffer.alloc(9_500_000, 0x41)
  const NEW_SMALL_VERSION = Buffer.from('small-request-version')

  const attachments = {
    readImage: async () => {
      throw new Error('must not read the stored image: the long edge is over the ceiling')
    },
    readImageRequest: async (ref: { attachmentId: string }) => ({
      width: 1024,
      height: 768,
      mediaType: 'image/png',
      data: ref.attachmentId === 'img-old' ? OLD_BIG_VERSION : NEW_SMALL_VERSION,
    }),
  }

  it('★ 真超预算时最旧的先让位（附件图也受预算约束）', async () => {
    const body = await postOnce({
      model: 'DeepSeek-V4-Flash',
      attachments,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '两张图' },
          { type: 'image', attachment: OLD_BIG_IMAGE },
          { type: 'image', attachment: NEW_SMALL_IMAGE },
        ],
      }],
    })

    const serialized = JSON.stringify(body.messages)
    expect(serialized).toContain(NEW_SMALL_VERSION.toString('base64'))
    expect(serialized).not.toContain('QUFB')
    expect(serialized).toContain('image omitted to keep the request within its size limit')
  })

  it('缩放后装得下的图不丢（预算是按请求版本量的）', async () => {
    const scaled = Buffer.from('scaled-request-version')
    const body = await postOnce({
      model: 'DeepSeek-V4-Flash',
      attachments: {
        readImage: async () => {
          throw new Error('must not read the stored image: the long edge is over the ceiling')
        },
        readImageRequest: async () => ({ width: 1024, height: 768, mediaType: 'image/png', data: scaled }),
      },
      messages: [{
        role: 'user',
        content: [{
          type: 'image',
          attachment: { ...OLD_BIG_IMAGE, attachmentId: 'img-one', bytes: 20_000_000 },
        }],
      }],
    })

    const serialized = JSON.stringify(body.messages)
    expect(serialized).toContain(scaled.toString('base64'))
    expect(serialized).not.toContain('image omitted to keep the request within its size limit')
  })
})

/**
 * 一个里外都自洽的适配器 + 设置存储：凭据在号池里，目录缓存由用例自己决定。
 *
 * `fetchFn` 只答「模型目录」这一个端点，别的 URL 一律 404（COSY 版本跟随走的是
 * GitHub releases，那条路径是尽力而为的，404 会被安静吞掉）。
 */
async function listModelsRig(options: { modelIds?: string[] } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-live-'))
  const modelIds = options.modelIds ?? ['Lite', 'DeepSeek-Flash']
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/model/list')) {
      return Response.json({
        chat: modelIds.map((id) => ({ key: id.toLowerCase(), display_name: id, enable: true })),
      })
    }
    return new Response('', { status: 404 })
  }) as unknown as typeof fetch
  const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
  const settingsStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
  const adapter = new QoderAdapter(
    new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
    settingsStore,
    undefined,
    { accountPool: pool, fetchFn },
  )
  // 有账号才拿得到凭据，`listModels` 才走得进目录那一段（没有凭据时它按契约返回空表）。
  await pool.addAccount(credentials())
  return { adapter, settingsStore, pool, fetchFn, modelIds }
}

describe('QoderAdapter.listModels：白名单只在实时目录上收敛', () => {
  // 目录缓存是进程级的：每条用例都必须从「冷启动（只有随包兜底表）」开始，
  // 否则上一条留下的实时目录会让「兜底阶段」根本走不到。
  beforeEach(() => {
    clearCachedQoderModelCatalog()
  })

  it('冷启动回归：无实时目录 + 白名单是实时目录词汇 → 返回兜底表全部模型，不为空', async () => {
    const { adapter, settingsStore } = await listModelsRig()
    await settingsStore.updateSettings({ enabledModelIds: ['DeepSeek-Flash'] })

    const listed = await adapter.listModels('qoder')
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.length).toBe(bundledQoderCatalog('global').length)
    expect(listed.map((model) => model.id)).toEqual(bundledQoderCatalog('global').map((entry) => entry.id))
    expect(listed.some((model) => model.id === 'DeepSeek-V4-Flash')).toBe(true)
  })

  it('[] 在兜底表阶段同样生效：用户明确全关，一个都不返回', async () => {
    const { adapter, settingsStore } = await listModelsRig()
    await settingsStore.updateSettings({ enabledModelIds: [] })

    expect(await adapter.listModels('qoder')).toEqual([])
  })

  it('实时目录存在时照旧收敛过滤：白名单里目录没有的 id 被丢掉', async () => {
    const { adapter, settingsStore, fetchFn, modelIds } = await listModelsRig()
    await settingsStore.updateSettings({ enabledModelIds: ['Lite', 'gone-from-upstream'] })

    // 把实时目录灌进进程内缓存（登录/adopt，或应答背后那次自动刷新，都是这个效果）。
    await loadQoderModelCatalog(
      { accessToken: 'jt-test', region: 'global', uid: 'u-1', email: null, accountName: null },
      { fetchFn },
    )

    // 实时目录就是 [Lite, DeepSeek-Flash]：上线后残留的 id 被收敛掉，只剩真实存在的那一个。
    expect((await adapter.listModels('qoder')).map((model) => model.id)).toEqual(['Lite'])
    expect(modelIds).toContain('DeepSeek-Flash')
    expect(bundledQoderCatalog('global').some((entry) => entry.id === 'DeepSeek-Flash')).toBe(false)
  })

  it('冷启动的 null（不过滤）与实时目录的 null 走同一条路：都是全部可用', async () => {
    const { adapter, settingsStore } = await listModelsRig()
    expect((await settingsStore.read()).enabledModelIds).toBeNull()
    expect((await adapter.listModels('qoder')).length).toBe(bundledQoderCatalog('global').length)
  })

  it('目录读取不更新号池轮转状态（listModels / resolveModel 都不落盘）', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-readonly-'))
    const backend = new MemoryBackend<unknown>()
    const pool = new QoderAccountPool({ backend: backend as never })
    const adapter = new QoderAdapter(
      new QoderCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend() as never),
      new QoderModelSettingsStore(path.join(dir, 'models.json')),
      undefined,
      { accountPool: pool },
    )
    await pool.addAccount(credentials())
    const savesAfterLogin = backend.saveCount

    await adapter.listModels('qoder')
    await adapter.resolveModel('qoder', 'Lite')

    expect(backend.saveCount).toBe(savesAfterLogin)
  })
})
