/**
 * Qoder 适配器的端到端测试（mock fetch）：
 * 一次请求从 GenerateOptions 走到 COSY 签名 + 编码 body 的 POST，
 * 再把信封 SSE 拆回 DSH chunks。
 *
 * 这是把 cosy.ts 与 mapper.ts 缝在一起的那一层测试：请求侧的签名形状与
 * 响应侧的信封解析在同一拍里被看见。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QoderAdapter } from '../../../src/host/providers/qoder/adapter.ts'
import { QoderAccountPool } from '../../../src/host/providers/qoder/account-pool.ts'
import { clearCachedQoderModelCatalog, loadQoderModelCatalog } from '../../../src/host/providers/qoder/client.ts'
import { qoderSessionId } from '../../../src/host/providers/qoder/mapper.ts'
import { bundledQoderCatalog } from '../../../src/host/providers/qoder/model-catalog.ts'
import { QoderCredentialStore, QoderModelSettingsStore, type QoderCredentials } from '../../../src/host/providers/qoder/token-store.ts'
import {
  QODER_BODY_ALPHABET,
  QODER_BODY_PADDING_CHAR,
  QODER_STD_ALPHABET,
} from '../../../src/host/providers/qoder/types.ts'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

class MemoryBackend<T> {
  private data: unknown = null
  /** 写次数：目录读取的回归断言用它证明自己没有碰号池。 */
  saveCount = 0
  async load(): Promise<T | null> { return this.data === null ? null : JSON.parse(JSON.stringify(this.data)) as T }
  async save(data: T): Promise<void> { this.saveCount += 1; this.data = JSON.parse(JSON.stringify(data)) }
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

/** 信封 SSE 的一帧。 */
function frame(inner: unknown): string {
  return 'data:' + JSON.stringify({
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(inner),
    statusCodeValue: 200,
    statusCode: 'OK',
  }) + '\n'
}

/** 一次完整的回答：两段文本 + 一帧 usage + [DONE]。 */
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
    const chunks: Array<Record<string, unknown>> = []
    for await (const chunk of prepared.stream({
      provider: 'qoder',
      model: 'Lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never)) {
      chunks.push(chunk as Record<string, unknown>)
    }

    // 请求侧：URL 是对话端点，头是 COSY 形状，body 是编码后的 ASCII。
    expect(seenUrl).toBe('https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1')
    expect(seenHeaders['authorization']).toMatch(/^Bearer COSY\.[A-Za-z0-9+/=]+\.[0-9a-f]{32}$/)
    expect(seenHeaders['cosy-user']).toBe('u-1')
    expect(seenHeaders['x-model-key']).toBe('lite')
    expect(seenHeaders['accept']).toBe('text/event-stream')
    // 编码 body 不含标准 base64 的 '+' '/'（被自定义 alphabet 换掉）。
    expect(seenBody.length).toBeGreaterThan(0)
    expect(seenBody).not.toMatch(/[+/=]/)

    // 响应侧：文本增量与 usage 都在，finish 收尾。
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('你好，世界')
    const usage = chunks.find((chunk) => chunk.type === 'usage') as { usage: { inputTokens: number; outputTokens: number } }
    expect(usage.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 })
    expect(chunks[chunks.length - 1]!.type).toBe('finish')
    expect(timings.at(-1)).toMatchObject({ provider: 'qoder', model: 'Lite', outcome: 'completed' })
    expect(timings.at(-1)?.headersMs).toBeGreaterThanOrEqual(0)
    expect(timings.at(-1)?.firstContentMs).toBeGreaterThanOrEqual(0)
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
    // 随包兜底表：全球区目录。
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

    // 出厂：null = 不过滤，兜底目录里的每一行都在。
    expect((await settingsStore.read()).enabledModelIds).toBeNull()
    const all = await adapter.listModels('qoder')
    expect(all.length).toBeGreaterThan(0)

    // [] = 用户明确全关：一个模型都不暴露（这正是旧语义下点不出来的状态）。
    await settingsStore.updateSettings({ enabledModelIds: [] })
    expect(await adapter.listModels('qoder')).toEqual([])

    // 白名单在**兜底表阶段**不负责过滤：这里没有实时目录，白名单是另一套词汇，
    // 拿它筛兜底表只会把这一行整个筛没（见下面「白名单只在实时目录上收敛」那一组，
    // 那里钉的是实时目录存在时照旧收敛过滤）。
    await settingsStore.updateSettings({ enabledModelIds: ['Lite', 'gone-from-upstream'] })
    expect((await adapter.listModels('qoder')).length).toBe(all.length)

    // 回到 null：又变成全部可用。
    await settingsStore.updateSettings({ enabledModelIds: null })
    expect((await adapter.listModels('qoder')).length).toBe(all.length)
  })

  it('上游排队（HTTP 200 + 错误信封）不再被说成「API 密钥无效」，账号也不被判成要重新登录', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-queue-'))
    const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
    await pool.addAccount(credentials())
    // 上游把排队信息装在 **HTTP 200 的 SSE 错误信封** 里（statusCodeValue: 403）。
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
        // 第一个模型返回排队（HTTP 200 + statusCodeValue 403 + REOSURCE_LIMIT）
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

    // 第一次请求 dfmodel 排队后，自动轮询切到下一个已启用模型 qfmodel 并成功返回内容。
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
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (String(_input).includes('/business/finish')) return new Response('success')
      const headers = Object.fromEntries(new Headers(init?.headers).entries())
      const user = headers['cosy-user'] ?? ''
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
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('你好，世界')
    // 每日额度只让这个账号冷却，不能把它标成「需重新登录」。
    const accounts = await pool.listAccounts()
    expect(accounts.every((account) => account.authStatus !== 'expired')).toBe(true)
    expect(accounts.some((account) => account.cooldownReason?.includes('额度已用尽'))).toBe(true)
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

      // 冷却到点后不需要重新登录：同一个账号再次被选中并成功返回。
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

// ---------------------------------------------------------------------------
// 会话亲和与图片预算
// ---------------------------------------------------------------------------

/**
 * 反解 Qoder 的 body codec（`encodeQoderBody` 的逆运算）。
 *
 * 它是**可逆的确定性编码，不是加密**（docs/qoder-line-plan.md §3.4）：
 * raw bytes → standard padded Base64 → 字母表逐位置映射（`=`→`$`）→ 外三段交换。
 * 三段交换是对合运算（施加两次回到原处），所以还原用的是同一个公式。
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

/** 一个账号、一个适配器、一次请求；返回解出来的请求体。 */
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
    // 稳定段按账号走；会话段（宿主给的）不变。
    expect((first.session_id as string).split('-').slice(1))
      .toEqual((second.session_id as string).split('-').slice(1))
  })

  it('uid 缺失时保持旧兜底：稳定段只由模型决定', async () => {
    const legacy = await postOnce({ uid: null })

    expect(legacy.session_id).toBe(qoderSessionId('', 'auto', 'sess-1'))
  })
})

describe('QoderAdapter：图片预算按真正上线的字节算', () => {
  /** 存储态 12 MB、请求版本 9.5 MB 的旧图（base64 约 12.67 MB）。 */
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
          // 存储态 20 MB（按存储字节量就超预算了），请求版本只有几十字节。
          attachment: { ...OLD_BIG_IMAGE, attachmentId: 'img-one', bytes: 20_000_000 },
        }],
      }],
    })

    const serialized = JSON.stringify(body.messages)
    expect(serialized).toContain(scaled.toString('base64'))
    expect(serialized).not.toContain('image omitted to keep the request within its size limit')
  })
})

// ---------------------------------------------------------------------------
// 冷启动回归：兜底表阶段不按白名单收敛
// ---------------------------------------------------------------------------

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

  /**
   * 冷启动回归（这一条是本轮修的缺陷本身）。
   *
   * 白名单里的 `DeepSeek-Flash` 来自**实时目录**的词汇表（上游 display_name 去空白），
   * 而随包兜底表把同一批模型叫 `DeepSeek-V4-Flash`。旧实现在冷启动时拿白名单去收敛
   * 兜底表，两边 id 对不上 → 收敛成 `[]` → listModels 返回 0 个模型 → DSH 把整个
   * provider 分组过滤掉，模型选择器里连 Qoder 都不剩。
   *
   * 兜底表是能力占位，不是这个账号真实可用的集合，不该被一份只对某一版目录有意义的
   * 白名单筛掉：占位期间全部返回，实时目录一到再收敛成真实集合。
   */
  it('冷启动回归：无实时目录 + 白名单是实时目录词汇 → 返回兜底表全部模型，不为空', async () => {
    const { adapter, settingsStore } = await listModelsRig()
    await settingsStore.updateSettings({ enabledModelIds: ['DeepSeek-Flash'] })

    const listed = await adapter.listModels('qoder')
    // 变红的那条断言就是这一行：旧实现这里是 0。
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.length).toBe(bundledQoderCatalog('global').length)
    expect(listed.map((model) => model.id)).toEqual(bundledQoderCatalog('global').map((entry) => entry.id))
    // 兜底表里那一行真的在（白名单里的另一个词汇不会把它顶掉）。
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
    // 兜底表里根本没有 'DeepSeek-Flash' 这个名字，所以下面那条断言顺带证明了
    // 「这时的目录确实来自上游」——它只能是实时目录。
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
    // 出厂值就是 null。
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

    // 旧实现会为每次读取更新 lastUsedAt，因此这里会多出写次数。
    expect(backend.saveCount).toBe(savesAfterLogin)
  })
})
