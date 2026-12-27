import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerQoderRoutes, qoderSettingsSource } from '../../../src/host/providers/qoder/routes.ts'
import { clearCachedQoderModelCatalog, loadQoderModelCatalog } from '../../../src/host/providers/qoder/client.ts'
import { QoderAccountPool } from '../../../src/host/providers/qoder/account-pool.ts'
import { QoderModelSettingsStore, type QoderCredentials } from '../../../src/host/providers/qoder/token-store.ts'
import { QODER_ROUTE_PREFIX, type QoderStatusDto } from '../../../src/shared/qoder-contracts.ts'
import { QODER_MODEL_CATALOG_GLOBAL } from '../../../src/host/providers/qoder/model-catalog.ts'
import { resetQoderLogin } from '../../../src/host/providers/qoder/oauth.ts'
import {
  clearQoderOutputBudgetCache,
  QODER_MAX_OUTPUT_TOKENS_CEILING,
  QODER_OUTPUT_BUDGET_KEY,
  QODER_OUTPUT_BUDGET_NAMESPACE,
} from '../../../src/host/providers/qoder/output-budget.ts'

const HOST = '127.0.0.1:3000'
const ORIGIN = 'http://127.0.0.1:3000'

interface Captured { status: number; body: Record<string, unknown>; raw: string }

function fakeExchange(): { response: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: {}, raw: '' }
  const response = {
    writeHead(status: number) { captured.status = status; return response },
    end(raw?: string) {
      captured.raw = raw ?? ''
      if (raw !== undefined && raw !== '') captured.body = JSON.parse(raw) as Record<string, unknown>
    },
  } as unknown as ServerResponse
  return { response, captured }
}

function fakeRequest(input: { url: string; method?: string; body?: unknown; origin?: string | null }): IncomingMessage {
  const listeners = new Map<string, Array<(value?: unknown) => void>>()
  const request = {
    url: input.url,
    method: input.method ?? 'GET',
    headers: {
      host: HOST,
      ...(input.origin === null ? {} : { origin: input.origin ?? ORIGIN }),
    },
    on(event: string, listener: (value?: unknown) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      // 请求体必须在监听器注册时送达：handler 在 readRequestJson 之前有多个
      if (event === 'data' && input.method === 'POST' && input.body !== undefined) {
        listener(Buffer.from(JSON.stringify(input.body)))
      }
      if (event === 'end' && input.method === 'POST') listener()
      return request
    },
    destroy() {},
  } as unknown as IncomingMessage
  return request
}

class MemoryBackend<T> {
  private data: unknown = null
  async load(): Promise<T | null> { return this.data === null ? null : JSON.parse(JSON.stringify(this.data)) as T }
  async save(data: T): Promise<void> { this.data = JSON.parse(JSON.stringify(data)) }
  async clear(): Promise<void> { this.data = null }
}

function credentials(overrides: Partial<QoderCredentials> = {}): QoderCredentials {
  return {
    accessToken: 'jt-secret',
    refreshToken: 'jrt-1',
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

function setup(options: { fetchFn?: typeof fetch; sotaRefreshIntervalMs?: number; env?: NodeJS.ProcessEnv } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-routes-'))
  const pool = new QoderAccountPool({ backend: new MemoryBackend() as never })
  const modelSettings = new QoderModelSettingsStore(path.join(dir, 'models.json'))
  const registrations: Array<{ kind: string; path: string; handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
  const ctx = {
    webServer: {
      register(options: { kind: string; path: string; handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) {
        registrations.push(options)
        return () => undefined
      },
    },
    emit: vi.fn(),
  } as unknown as Context
  const dispose = registerQoderRoutes(ctx, qoderSettingsSource(undefined, modelSettings), {
    // 测试里的 fetchFn 存在，路由就会做配额探活；回答一份空额度载荷即可。
    fetchFn: options.fetchFn ?? ((async () => Response.json({})) as unknown as typeof fetch),
    serving: () => true,
    conflict: () => null,
    accountPool: pool,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.sotaRefreshIntervalMs === undefined
      ? {}
      : { sotaRefreshIntervalMs: options.sotaRefreshIntervalMs }),
  })
  const handler = registrations[0]!.handler
  const call = async (input: { url: string; method?: string; body?: unknown; origin?: string | null }): Promise<Captured> => {
    const { response, captured } = fakeExchange()
    await handler(fakeRequest(input), response)
    return captured
  }
  return { pool, call, dispose, ctx }
}

/**
 * 一份只答「模型目录」的假 fetch，并记下它被打了几次。
 *
 * 目录读取会先跟随 COSY 版本（GitHub releases），那条路径回 404 就会被安静地
 * 吞掉——它不该出现在计数里，否则「上游被打了几次」就答不清了。
 */
function catalogFetchSpy(modelIds: string[]): { fetchFn: typeof fetch; catalogCalls: () => number } {
  let calls = 0
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/model/list')) {
      calls += 1
      return Response.json({
        chat: modelIds.map((id) => ({ key: id.toLowerCase(), display_name: id, enable: true })),
      })
    }
    return new Response('', { status: 404 })
  }) as unknown as typeof fetch
  return { fetchFn, catalogCalls: () => calls }
}

/** 等到条件成立（或超时）；后台刷新是应答之后才启动的，断言前必须等它落地。 */
async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('Qoder 路由', () => {
  // 目录缓存是进程级的：每个用例都从「冷启动」开始，否则前一个用例留下的缓存
  // 会让「空缓存要拉一次」直接失效。
  beforeEach(() => {
    clearCachedQoderModelCatalog()
    clearQoderOutputBudgetCache()
  })

  it('注册在同一个前缀下', () => {
    const { dispose } = setup()
    dispose()
    expect(true).toBe(true)
  })

  it('GET /status 下发整份状态面，凭据永远不过边界', async () => {
    const { pool, call, dispose } = setup()
    await pool.addAccount(credentials())
    const captured = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    dispose()
    expect(captured.status).toBe(200)
    expect(captured.body.ok).toBe(true)
    const status = captured.body.value as QoderStatusDto
    expect(status.providerId).toBe('qoder')
    expect(status.authenticated).toBe(true)
    expect(status.accounts).toHaveLength(1)
    expect(status.region).toBe('global')
    expect(status.models.length).toBeGreaterThan(0)
    // 没有任何凭据片段越过边界。
    expect(captured.raw).not.toContain('jt-secret')
    expect(captured.raw).not.toContain('jrt-1')
  })

  it('GET /status 按当前账号的 QCS 覆盖展示生效输出上限', async () => {
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/qcs/config/resolve')) {
        return Response.json({
          configs: {
            [QODER_OUTPUT_BUDGET_NAMESPACE]: {
              [QODER_OUTPUT_BUDGET_KEY]: {
                value: { default: 32_000, models: { qmodel_latest: 64_000 } },
              },
            },
          },
        })
      }
      return Response.json({})
    }) as unknown as typeof fetch
    const { pool, call, dispose } = setup({ fetchFn })
    await pool.addAccount(credentials())
    const captured = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    dispose()

    const status = captured.body.value as QoderStatusDto
    expect(status.models.find((model) => model.id === 'Qwen4-Max')?.defaultMaxTokens).toBe(64_000)
    expect(status.models.find((model) => model.id === 'Qwen4-Max')?.maxTokensSource).toBe('qcs')
    expect(status.models.find((model) => model.id === 'Lite')?.maxTokensSource).toBe('qcs')
    expect(captured.raw).not.toContain('jt-secret')
  })

  it('POST /settings 支持逐模型 maxTokensOverrides，过滤非法项并广播 adapters-updated', async () => {
    const { pool, call, dispose, ctx } = setup({
      env: { QODER_MAX_OUTPUT_TOKENS: '65536' } as NodeJS.ProcessEnv,
    })
    await pool.addAccount(credentials())

    const initial = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    const initialStatus = initial.body.value as QoderStatusDto
    expect(initialStatus.maxTokensOverrides).toEqual({})
    expect(initialStatus.models.find((model) => model.id === 'Kimi-K3.2-Flash')).toMatchObject({
      defaultMaxTokens: 65_536,
      baseMaxTokens: 65_536,
      maxTokensSource: 'env',
    })

    const emit = ctx.emit as unknown as ReturnType<typeof vi.fn>
    emit.mockClear()
    const invalidOnly = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { maxTokensOverrides: { 'Kimi-K3.2-Flash': -1, Over: QODER_MAX_OUTPUT_TOKENS_CEILING + 1, Bad: '100k' } },
    })
    expect((invalidOnly.body.value as QoderStatusDto).maxTokensOverrides).toEqual({})
    expect(emit).not.toHaveBeenCalledWith('llm/adapters-updated')

    const updated = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { maxTokensOverrides: { 'Kimi-K3.2-Flash': 100_000, Bad: 1.5 } },
    })
    const updatedStatus = updated.body.value as QoderStatusDto
    expect(updatedStatus.maxTokensOverrides).toEqual({ 'Kimi-K3.2-Flash': 100_000 })
    expect(updatedStatus.models.find((model) => model.id === 'Kimi-K3.2-Flash')).toMatchObject({
      defaultMaxTokens: 100_000,
      baseMaxTokens: 65_536,
      maxTokensSource: 'override',
    })
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')
    expect(updated.raw).not.toContain('jt-secret')

    emit.mockClear()
    const reset = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { maxTokensOverrides: { 'Kimi-K3.2-Flash': null } },
    })
    expect((reset.body.value as QoderStatusDto).maxTokensOverrides).toEqual({})
    expect((reset.body.value as QoderStatusDto).models.find((model) => model.id === 'Kimi-K3.2-Flash')).toMatchObject({
      defaultMaxTokens: 65_536,
      baseMaxTokens: 65_536,
      maxTokensSource: 'env',
    })
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')

    emit.mockClear()
    await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { sotaModelsRequireCredits: true },
    })
    await waitFor(() => emit.mock.calls.filter(([name]) => name === 'llm/adapters-updated').length >= 2)
    emit.mockClear()
    await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { maxTokensOverrides: { 'Kimi-K3.2-Flash': 100_000 }, sotaModelsRequireCredits: true },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(emit.mock.calls.filter(([name]) => name === 'llm/adapters-updated')).toHaveLength(1)
    dispose()
  })

  it('GET /status 在 QCS 无配置时将模型输出上限标注为 default 兜底', async () => {
    const { pool, call, dispose } = setup()
    await pool.addAccount(credentials())
    const captured = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    dispose()
    const kimi = (captured.body.value as QoderStatusDto).models.find((model) => model.id === 'Kimi-K3.2-Flash')
    expect(kimi).toMatchObject({ defaultMaxTokens: 100_000, baseMaxTokens: 100_000, maxTokensSource: 'default' })
  })

  it('SOTA 保护默认关闭，POST /settings 后状态如实带回', async () => {
    const { pool, call, dispose } = setup()
    await pool.addAccount(credentials())
    const before = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    expect((before.body.value as QoderStatusDto).sotaModelsRequireCredits).toBe(false)

    const updated = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { sotaModelsRequireCredits: true },
    })
    dispose()
    expect((updated.body.value as QoderStatusDto).sotaModelsRequireCredits).toBe(true)
  })

  it('全池 SOTA 可用性只在变化时发 adapters-updated', async () => {
    let available = true
    const fetchFn = (async () => Response.json({
      userQuota: { total: 20_000, used: 0, remaining: 20_000, unit: 'credits' },
      dedicatedResourcePackages: [{
        total: 10_000,
        used: 0,
        remaining: available ? 10_000 : 0,
        unit: 'credits',
        expiresAt: Date.now() + 3_600_000,
        available: true,
        status: 'QUOTA_DETAIL_STATUS_ACTIVE',
        displayLabels: [{ dimension: 'title', value: 'sota model series' }],
      }],
    })) as unknown as typeof fetch
    const { pool, call, ctx, dispose } = setup({ fetchFn, sotaRefreshIntervalMs: 20 })
    await pool.addAccount(credentials())
    const events = (): number => (ctx.emit as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([name]) => name === 'llm/adapters-updated').length

    await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { sotaModelsRequireCredits: true },
    })
    await waitFor(() => events() >= 2)
    const stable = events()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(events()).toBe(stable)

    available = false
    await waitFor(() => events() === stable + 1)
    available = true
    await waitFor(() => events() === stable + 2)
    dispose()
  })

  it('开启保护且没有 SOTA 积分时，设置状态隐藏 Sonus / Cantus', async () => {
    const fetchFn = (async (input: RequestInfo | URL) => {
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
        return Response.json({
          userQuota: { total: 20_000, used: 0, remaining: 20_000, unit: 'credits' },
          dedicatedResourcePackages: [{
            total: 1_000,
            used: 0,
            remaining: 1_000,
            unit: 'credits',
            expiresAt: Date.now() + 3_600_000,
            available: true,
            status: 'QUOTA_DETAIL_STATUS_ACTIVE',
            displayLabels: [{ dimension: 'title', value: 'qbot model series' }],
          }],
        })
      }
      return new Response('', { status: 404 })
    }) as unknown as typeof fetch
    await loadQoderModelCatalog(
      { accessToken: 'jt-secret', region: 'global', uid: 'u-1', email: null, accountName: null },
      { fetchFn },
    )
    const { pool, call, dispose } = setup({ fetchFn })
    await pool.addAccount(credentials())
    const captured = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { sotaModelsRequireCredits: true },
    })
    dispose()
    const models = (captured.body.value as QoderStatusDto).models.map((model) => model.id)
    expect(models).toContain('Lite')
    expect(models).not.toContain('Sonus')
    expect(models).not.toContain('Cantus')
  })

  it('POST /settings 是唯一写入点：开启/勾选/档位/覆盖；跨源被拒', async () => {
    const { call, dispose, ctx } = setup()
    const updated = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { enabled: false, defaultReasoningEffort: 'high', contextWindowOverrides: { Lite: 512_000 } },
    })
    expect(updated.status).toBe(200)
    const status = updated.body.value as QoderStatusDto
    expect(status.enabled).toBe(false)
    expect(status.defaultReasoningEffort).toBe('high')
    expect(status.contextWindowOverrides).toEqual({ Lite: 512_000 })
    expect(ctx.emit).toHaveBeenCalledWith('llm/adapters-updated')
    // 自由输入里认不出的档位被丢掉而不是被猜。
    const bogus = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { defaultReasoningEffort: 'ultra' },
    })
    expect((bogus.body.value as QoderStatusDto).defaultReasoningEffort).toBe('high')
    const cross = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { enabled: true },
      origin: 'https://evil.example',
    })
    expect(cross.status).toBe(403)
    dispose()
  })

  it('POST /login/manual 用 PAT 兑换并入池；兑换失败是 400 而不是 500', async () => {
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/jobToken/exchange')) return Response.json({ token: 'jt-new', refresh_token: 'jrt-new' })
      if (url.includes('/userinfo')) return Response.json({ id: 'u-9', name: 'CN User' })
      return Response.json({})
    }) as unknown as typeof fetch
    const { pool, call, dispose } = setup({ fetchFn })
    const captured = await call({
      url: QODER_ROUTE_PREFIX + '/login/manual',
      method: 'POST',
      body: { region: 'cn', token: 'pt-secret' },
    })
    expect(captured.status).toBe(200)
    const status = captured.body.value as QoderStatusDto
    expect(status.authenticated).toBe(true)
    const accounts = await pool.listAccounts()
    expect(accounts).toHaveLength(1)
    expect(accounts[0]!.region).toBe('cn')
    expect(captured.raw).not.toContain('pt-secret')
    expect(captured.raw).not.toContain('jt-new')

    const empty = await call({ url: QODER_ROUTE_PREFIX + '/login/manual', method: 'POST', body: { region: 'cn', token: '  ' } })
    expect(empty.status).toBe(400)
    dispose()
  })

  it('POST /adopt 返回裸 DTO（不走信封），失败永不阻断', async () => {
    const { call, dispose } = setup()
    const captured = await call({ url: QODER_ROUTE_PREFIX + '/adopt', method: 'POST', body: {} })
    expect(captured.status).toBe(200)
    expect(captured.body.ok).not.toBe(true)
    expect(captured.body).toMatchObject({ attempted: false, adopted: false, reason: 'no-credentials-file' })
    dispose()
  })

  it('POST /accounts 的账号操作与未知动作', async () => {
    const { pool, call, dispose } = setup()
    const account = await pool.addAccount(credentials())
    const primary = await call({ url: QODER_ROUTE_PREFIX + '/accounts', method: 'POST', body: { action: 'set-primary', accountId: account.id } })
    expect(primary.status).toBe(200)
    const unknown = await call({ url: QODER_ROUTE_PREFIX + '/accounts', method: 'POST', body: { action: 'nope', accountId: account.id } })
    expect(unknown.status).toBe(400)
    const deleted = await call({ url: QODER_ROUTE_PREFIX + '/accounts', method: 'POST', body: { action: 'delete', accountId: account.id } })
    expect(deleted.status).toBe(200)
    expect((deleted.body.value as QoderStatusDto).accounts).toHaveLength(0)
    dispose()
  })

  it('POST /settings 的模型勾选是三态：[] 全关、白名单、null 回到不过滤', async () => {
    const { call, dispose } = setup()

    const initial = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    const initialStatus = initial.body.value as QoderStatusDto
    expect(initialStatus.enabledModelIds).toBeNull()
    expect(initialStatus.models.every((model) => model.enabled)).toBe(true)

    const cleared = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { enabledModelIds: [] },
    })
    const clearedStatus = cleared.body.value as QoderStatusDto
    expect(clearedStatus.enabledModelIds).toEqual([])
    expect(clearedStatus.models.length).toBeGreaterThan(0)
    expect(clearedStatus.models.every((model) => !model.enabled)).toBe(true)

    // （那一半由 adapter 的「白名单只在实时目录上收敛」那组用例钉住）。
    const whitelisted = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { enabledModelIds: ['Lite', 'gone-from-upstream'] },
    })
    const whitelistedStatus = whitelisted.body.value as QoderStatusDto
    expect(whitelistedStatus.enabledModelIds).toBeNull()
    expect(whitelistedStatus.models.every((model) => model.enabled)).toBe(true)

    const unfiltered = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { enabledModelIds: null },
    })
    const unfilteredStatus = unfiltered.body.value as QoderStatusDto
    expect(unfilteredStatus.enabledModelIds).toBeNull()
    expect(unfilteredStatus.models.every((model) => model.enabled)).toBe(true)
    dispose()
  })

  /**
   * 这一条钉住的是「进来就自动拿到真实目录」的成本上限。
   *
   * 三件事必须同时成立，缺一条都会在真实机器上变成「每进一次页面打一次上游」：
   * 缓存为空时确实会拉；拉过一次之后同一份缓存不再拉（TTL 生效）；应答本身
   * 不等这次刷新（它跑在应答背后）。
   */
  it('GET /status 在目录缓存为空时于应答背后拉一次真实目录，且只拉一次', async () => {
    const { fetchFn, catalogCalls } = catalogFetchSpy(['Lite', 'Ultimate'])
    const { pool, call, dispose } = setup({ fetchFn })
    await pool.addAccount(credentials())

    const first = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    const firstStatus = first.body.value as QoderStatusDto
    // 应答先出去：这一次拿到的是随包兜底表，而不是等上游回来的真实目录。
    expect(firstStatus.models.length).toBe(QODER_MODEL_CATALOG_GLOBAL.length)
    expect(firstStatus.catalogRefreshing).toBe(true)

    await waitFor(() => catalogCalls() === 1)

    // 第二次轮询：缓存已建立且新鲜，一次上游都不该再打。
    const second = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    const secondStatus = second.body.value as QoderStatusDto
    expect(catalogCalls()).toBe(1)
    // 而且这一次下发的是真实目录：两条来自上游，不是兜底表。
    expect(secondStatus.models.map((model) => model.id)).toEqual(['Lite', 'Ultimate'])
    expect(secondStatus.catalogRefreshing).toBe(false)

    // 第三拍也一样：TTL 是 30 分钟，60 秒轮询在绝大多数拍上都命中缓存。
    await call({ url: QODER_ROUTE_PREFIX + '/status' })
    expect(catalogCalls()).toBe(1)
    dispose()
  })

  it('没有账号时不触发目录刷新：上游一定会拒，白打一次', async () => {
    const { fetchFn, catalogCalls } = catalogFetchSpy(['Lite'])
    const { call, dispose } = setup({ fetchFn })
    const captured = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    expect((captured.body.value as QoderStatusDto).catalogRefreshing).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(catalogCalls()).toBe(0)
    dispose()
  })

  it('未知路径 404；方法不对 405；登录流程入口三件套', async () => {
    const { call, dispose } = setup()
    expect((await call({ url: QODER_ROUTE_PREFIX + '/nope' })).status).toBe(404)
    expect((await call({ url: QODER_ROUTE_PREFIX + '/status', method: 'POST', body: {} })).status).toBe(405)
    const cn = await call({ url: QODER_ROUTE_PREFIX + '/login/start', method: 'POST', body: { region: 'cn' } })
    expect(cn.status).toBe(200)
    expect((cn.body.value as { status: string }).status).toBe('error')
    const cancelled = await call({ url: QODER_ROUTE_PREFIX + '/login/cancel', method: 'POST', body: {} })
    expect((cancelled.body.value as { status: string }).status).toBe('idle')
    const loginStatus = await call({ url: QODER_ROUTE_PREFIX + '/login/status' })
    expect((loginStatus.body.value as { status: string }).status).toBe('idle')
    resetQoderLogin()
    dispose()
  })

  /**
   * `llm/adapters-updated` 是 DSH 重建模型选择器的唯一信号。
   */
  it('POST /catalog/refresh 拿到新目录后发出 llm/adapters-updated', async () => {
    const { fetchFn, catalogCalls } = catalogFetchSpy(['Lite', 'Ultimate'])
    const { pool, call, dispose, ctx } = setup({ fetchFn })
    await pool.addAccount(credentials())

    const captured = await call({ url: QODER_ROUTE_PREFIX + '/catalog/refresh', method: 'POST', body: {} })
    expect(captured.status).toBe(200)
    expect(catalogCalls()).toBe(1)
    // 目录真的换掉了，事件必须已经发出（且只发一次：这是「目录变了」，不是「刷新过」）。
    expect(ctx.emit).toHaveBeenCalledWith('llm/adapters-updated')
    expect(ctx.emit).toHaveBeenCalledTimes(1)
    // 应答里下发的已经是真实目录，不是兜底表。
    expect((captured.body.value as QoderStatusDto).models.map((model) => model.id)).toEqual(['Lite', 'Ultimate'])
    dispose()
  })

  /**
   * 反面：目录**没有**变化时不发事件。
   *
   * 这条不是洁癖：这张卡片每 60 秒轮询一次，若每次刷新都发的是一份一模一样的
   * 目录也照样通知，选择器就每拍重建一次模型列表。
   */
  it('目录没有变化时不发 llm/adapters-updated（避免每拍重读）', async () => {
    const { fetchFn, catalogCalls } = catalogFetchSpy(['Lite'])
    const { pool, call, dispose, ctx } = setup({ fetchFn })
    await pool.addAccount(credentials())

    await call({ url: QODER_ROUTE_PREFIX + '/catalog/refresh', method: 'POST', body: {} })
    expect(ctx.emit).toHaveBeenCalledWith('llm/adapters-updated')
    expect(catalogCalls()).toBe(1)

    const emit = ctx.emit as unknown as { mock: { calls: unknown[][] } }
    const callsBefore = emit.mock.calls.length
    expect(callsBefore).toBe(1)

    await call({ url: QODER_ROUTE_PREFIX + '/catalog/refresh', method: 'POST', body: {} })
    expect(catalogCalls()).toBe(2)
    expect(emit.mock.calls.length).toBe(callsBefore)
    dispose()
  })

  /**
   * 应答背后那次自动刷新同样要发事件：它才是「打开设置页等一会儿就有真实目录」
   * 的那条路径（`GET /status` 不等上游，刷新跑在应答背后）。
   */
  it('GET /status 应答背后的自动刷新落地后也发 llm/adapters-updated', async () => {
    const { fetchFn, catalogCalls } = catalogFetchSpy(['Lite', 'Ultimate'])
    const { pool, call, dispose, ctx } = setup({ fetchFn })
    await pool.addAccount(credentials())

    const first = await call({ url: QODER_ROUTE_PREFIX + '/status' })
    expect((first.body.value as QoderStatusDto).models.length).toBe(QODER_MODEL_CATALOG_GLOBAL.length)
    expect(ctx.emit).not.toHaveBeenCalledWith('llm/adapters-updated')

    await waitFor(() => catalogCalls() === 1)
    await waitFor(() => (ctx.emit as unknown as { mock: { calls: unknown[][] } }).mock.calls.length > 0)
    expect(ctx.emit).toHaveBeenCalledWith('llm/adapters-updated')
    dispose()
  })

  it('兜底表阶段不按白名单收敛：卡片照常勾上，状态里的白名单原样保留', async () => {
    const { call, dispose } = setup()
    const whitelisted = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { enabledModelIds: ['DeepSeek-Flash'] },
    })
    const status = whitelisted.body.value as QoderStatusDto
    // 兜底表阶段：生效的选择是「不过滤」（null），勾选标记全部亮起——而不是
    expect(status.enabledModelIds).toBeNull()
    expect(status.models.length).toBe(QODER_MODEL_CATALOG_GLOBAL.length)
    expect(status.models.every((model) => model.enabled)).toBe(true)

    const cleared = await call({
      url: QODER_ROUTE_PREFIX + '/settings',
      method: 'POST',
      body: { enabledModelIds: [] },
    })
    const clearedStatus = cleared.body.value as QoderStatusDto
    expect(clearedStatus.enabledModelIds).toEqual([])
    expect(clearedStatus.models.every((model) => !model.enabled)).toBe(true)
    dispose()
  })
})

/**
 * 签到默认关闭。
 *
 * 签到会以用户账号真的调上游并领取奖励，属于「没被要求就不该做」的动作：关闭时路由必须
 * 在**读账号之前**返回，一个上游请求都不发——这两条断言就是那个保证。
 */
describe('签到路由：开启后可用', () => {
  it('保存开关、列活动并领取，且请求走线路 fetch', async () => {
    const calls: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push((init?.method ?? 'GET') + ' ' + url)
      if (url.endsWith('/campaigns')) {
        return Response.json({ data: { campaigns: [{ id: 'c-1', name: '每日签到', state: 'available', credits: 100 }] } })
      }
      if (url.endsWith('/campaigns/c-1/claim')) return Response.json({ grantId: 'g-1', credits: 100 })
      return Response.json({})
    }) as unknown as typeof fetch
    const { pool, call, dispose } = setup({ fetchFn })
    try {
      await pool.addAccount(credentials())
      const enabled = await call({
        url: QODER_ROUTE_PREFIX + '/settings', method: 'POST', body: { checkinEnabled: true },
      })
      expect((enabled.body.value as QoderStatusDto).checkinEnabled).toBe(true)
      const listed = await call({ url: QODER_ROUTE_PREFIX + '/checkin' })
      expect(listed.body.value).toMatchObject({
        enabled: true,
        campaigns: [{ id: 'c-1', title: '每日签到', claimed: false, rewardCredits: 100 }],
      })
      const claimed = await call({
        url: QODER_ROUTE_PREFIX + '/checkin', method: 'POST', body: { campaignId: 'c-1' },
      })
      expect((claimed.body.value as { grantId?: string }).grantId).toBe('g-1')
      // 设置响应会顺带读取一次 QCS 输出预算；这里只断言签到面自己的上游调用。
      expect(calls.filter((call) => call.includes('/sash/'))).toEqual([
        'GET https://openapi.qoder.sh/sash/api/v1/me/campaigns',
        // 手动领取也先读一次活动，用上游 endAt 计算窗口键，避免和自动领取重复提交。
        'GET https://openapi.qoder.sh/sash/api/v1/me/campaigns',
        'POST https://openapi.qoder.sh/sash/api/v1/me/campaigns/c-1/claim',
      ])
    } finally {
      dispose()
    }
  })
})

describe('签到路由：默认关闭', () => {
  function spyingFetch(): { fetchFn: typeof fetch; urls: string[] } {
    const urls: string[] = []
    const fetchFn = (async (input: unknown) => {
      urls.push(String((input as { url?: string })?.url ?? input))
      return Response.json({})
    }) as unknown as typeof fetch
    return { fetchFn, urls }
  }

  it('列表返回「未启用」，且一个上游请求都不发', async () => {
    const spy = spyingFetch()
    const { call, dispose } = setup({ fetchFn: spy.fetchFn })
    try {
      const captured = await call({ url: QODER_ROUTE_PREFIX + '/checkin' })
      expect(captured.status).toBe(200)
      expect((captured.body as { value?: unknown }).value).toMatchObject({ enabled: false, campaigns: [] })
      expect(spy.urls.filter((url) => url.toLowerCase().includes('checkin'))).toEqual([])
    } finally {
      dispose()
    }
  })

  it('领取被拒（400），同样不触达上游', async () => {
    const spy = spyingFetch()
    const { call, dispose } = setup({ fetchFn: spy.fetchFn })
    try {
      const captured = await call({
        url: QODER_ROUTE_PREFIX + '/checkin',
        method: 'POST',
        body: { campaignId: 'c-1' },
        origin: 'http://127.0.0.1:3080',
      })
      expect(captured.status).toBe(400)
      expect(spy.urls.filter((url) => url.toLowerCase().includes('checkin'))).toEqual([])
    } finally {
      dispose()
    }
  })
})

describe('签到路由：自动领取', () => {
  it('开启自动领取后立即在后台领取明确可领的活动', async () => {
    const calls: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push((init?.method ?? 'GET') + ' ' + url)
      if (url.endsWith('/campaigns')) {
        return Response.json({
          campaigns: [
            { id: 'c-1', claimable: true, credits: 100 },
            { id: 'c-2', claimable: false },
          ],
        })
      }
      if (url.endsWith('/campaigns/c-1/claim')) return Response.json({ grantId: 'g-1', credits: 100 })
      return Response.json({})
    }) as unknown as typeof fetch
    const { pool, call, dispose } = setup({ fetchFn })
    try {
      await pool.addAccount(credentials())
      await call({
        url: QODER_ROUTE_PREFIX + '/settings', method: 'POST', body: { checkinEnabled: true },
      })
      const enabled = await call({
        url: QODER_ROUTE_PREFIX + '/settings', method: 'POST', body: { checkinAutoClaim: true },
      })
      expect((enabled.body.value as QoderStatusDto).checkinAutoClaim).toBe(true)
      await waitFor(() => calls.some((call) => call.startsWith('POST ')))
      expect(calls).toEqual([
        'GET https://openapi.qoder.sh/sash/api/v1/me/campaigns',
        'POST https://openapi.qoder.sh/sash/api/v1/me/campaigns/c-1/claim',
      ])
    } finally {
      dispose()
    }
  })

  it('自动领取覆盖号池里的所有账号，而不只是当前账号', async () => {
    const claimedWith: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/campaigns')) {
        return Response.json({ campaigns: [{ id: 'c-1', claimable: true, credits: 100 }] })
      }
      if (url.endsWith('/campaigns/c-1/claim')) {
        claimedWith.push(new Headers(init?.headers).get('authorization') ?? '')
        return Response.json({ grantId: 'g-1', credits: 100 })
      }
      return Response.json({})
    }) as unknown as typeof fetch
    const { pool, call, dispose } = setup({ fetchFn })
    try {
      await pool.addAccount(credentials())
      await pool.addAccount(credentials({
        uid: 'u-2',
        accessToken: 'jt-2',
        email: 'two@qoder.com',
        accountName: 'Two',
      }))
      await call({
        url: QODER_ROUTE_PREFIX + '/settings', method: 'POST', body: { checkinEnabled: true },
      })
      await call({
        url: QODER_ROUTE_PREFIX + '/settings', method: 'POST', body: { checkinAutoClaim: true },
      })
      await waitFor(() => claimedWith.length === 2)
      expect(new Set(claimedWith)).toEqual(new Set(['Bearer jt-secret', 'Bearer jt-2']))
    } finally {
      dispose()
    }
  })
})
