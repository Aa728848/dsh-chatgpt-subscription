import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { flushCatalogSnapshots } from '../../../src/host/common/catalog-snapshot.ts'
import { RelayOneCatalogManager } from '../../../src/host/providers/relayone/catalog-manager.ts'
import { RelayOneAccountPool, type RelayOnePoolAccount } from '../../../src/host/providers/relayone/account-pool.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import { registerRelayOneRoutes } from '../../../src/host/providers/relayone/routes.ts'
import { RelayOneCredentialStore, RelayOneSettingsStore, type RelayOneCredentials } from '../../../src/host/providers/relayone/token-store.ts'
import { RelayOneQuotaReader } from '../../../src/host/providers/relayone/quota.ts'
import { RELAYONE_ROUTE_PREFIX } from '../../../src/shared/relayone-contracts.ts'

let home = ''
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'relayone-routes-'))
  vi.stubEnv('DSH_HOME', home)
})
afterEach(async () => {
  await flushCatalogSnapshots()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  const storages = path.join(home, 'storages')
  const names = await fs.readdir(storages).catch(() => [] as string[])
  for (const name of names) {
    const target = path.join(storages, name)
    const stat = await fs.lstat(target).catch(() => undefined)
    if (stat?.isFile() || stat?.isSymbolicLink()) await fs.unlink(target)
  }
  await fs.rmdir(storages).catch(() => undefined)
  await fs.rmdir(home).catch(() => undefined)
})

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>
async function fixture(options: { pool?: boolean } = {}) {
  let credentials: RelayOneCredentials | null = null
  const backend = {
    load: async () => credentials,
    save: async (value: RelayOneCredentials) => { credentials = value },
    clear: async () => { credentials = null },
  }
  const store = new RelayOneCredentialStore(path.join(home, 'storages', 'credentials.json'), backend)
  const settings = new RelayOneSettingsStore(path.join(home, 'storages', 'settings.json'))
  const fetchFn = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input)
    if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'gpt-6-astra', supported_endpoint_types: ['openai'] }] })
    if (url.endsWith('/api/pricing')) return Response.json({ data: [{ model_name: 'gpt-6-astra', vendor_id: -1012, enable_groups: ['openai'], supported_endpoint_types: ['openai'] }], vendors: [{ id: -1012, name: 'OpenAI' }] })
    if (url.endsWith('/api/usage/token')) return Response.json({ code: true, data: { total_granted: 1000000, total_used: 250000, total_available: 750000, unlimited_quota: false, expires_at: 0 } })
    if (url.endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500000 } })
    throw new Error('unexpected ' + url)
  }) as unknown as typeof fetch
  const endpoint = async () => (await settings.read()).endpoint
  const catalog = new RelayOneCatalogManager(store, { fetchFn, endpoint })
  const quota = new RelayOneQuotaReader(store, { fetchFn, endpoint })
  let poolData: PoolData<RelayOnePoolAccount> | null = null
  const accountPool = options.pool === true
    ? new RelayOneAccountPool({ store: null, backend: {
        load: async () => poolData === null ? null : structuredClone(poolData),
        save: async value => { poolData = structuredClone(value) },
        clear: async () => { poolData = null },
      } })
    : null
  let handler: Handler | undefined
  const emit = vi.fn()
  const ctx = {
    webServer: { register: (config: { handler: Handler }) => { handler = config.handler; return () => undefined } },
    emit,
  } as unknown as Context
  const dispose = registerRelayOneRoutes(ctx, store, settings, catalog, { quota, accountPool })
  async function invoke(method: string, suffix: string, body?: unknown, origin = 'http://localhost') {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as IncomingMessage
    request.method = method
    request.url = RELAYONE_ROUTE_PREFIX + suffix
    request.headers = { host: 'localhost', origin }
    let status = 0
    let responseBody = ''
    const response = {
      writeHead: vi.fn((value: number) => { status = value; return response }),
      end: vi.fn((value?: string) => { responseBody = value ?? '' }),
    } as unknown as ServerResponse
    await handler!(request, response)
    return { status, body: responseBody, json: responseBody ? JSON.parse(responseBody) as any : undefined }
  }
  return { store, settings, catalog, fetchFn, emit, dispose, invoke, accountPool, getCredentials: () => credentials }
}

describe('RelayOne HTTP routes', () => {
  it('rejects a cross-origin credential mutation before storage or network', async () => {
    const f = await fixture()
    const response = await f.invoke('PUT', '/credentials', { apiKey: 'sk-cross-origin' }, 'https://evil.example')
    expect(response.status).toBe(403)
    expect(f.getCredentials()).toBeNull()
    expect(f.fetchFn).not.toHaveBeenCalled()
    f.dispose()
  })
  it('stores a valid key, discovers its models and never returns the key in DTOs', async () => {
    const f = await fixture()
    const response = await f.invoke('PUT', '/credentials', { apiKey: 'sk-route-test' })
    expect(response.status).toBe(200)
    expect(response.body).not.toContain('sk-route-test')
    expect(response.json.value).toMatchObject({ authenticated: true, models: [{ id: 'gpt-6-astra', protocol: 'openai-responses' }], quota: { state: 'ready', totalAvailable: 750000, remainingPercent: 75, quotaPerUnit: 500000 } })
    expect(f.getCredentials()?.apiKey).toBe('sk-route-test')
    expect(f.emit).toHaveBeenCalledWith('llm/adapters-updated')
    f.dispose()
  })
  it('accepts an explicit all-off selection and rejects unknown model ids', async () => {
    const f = await fixture()
    await f.invoke('PUT', '/credentials', { apiKey: 'sk-route-test' })
    const off = await f.invoke('PATCH', '/settings', { enabledModelIds: [], imageTools: true })
    expect(off.status).toBe(200)
    expect(off.json.value.models[0].enabled).toBe(false)
    expect(off.json.value.imageTools).toBe(true)
    expect((await f.settings.read()).imageTools).toBe(true)
    const unknown = await f.invoke('PATCH', '/settings', { enabledModelIds: ['public-only'] })
    expect(unknown.status).toBe(400)
    f.dispose()
  })
  it('answers status without awaiting a slow network refresh', async () => {
    const f = await fixture()
    let release: ((value: Response) => void) | undefined
    const slow = new Promise<Response>(resolve => { release = resolve })
    const store = f.store
    await store.write({ apiKey: 'sk-slow', authenticatedAt: 1 })
    ;(f.fetchFn as unknown as ReturnType<typeof vi.fn>).mockImplementation((input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) return slow
      return Promise.resolve(Response.json({ data: [] }))
    })
    const response = await f.invoke('GET', '/status')
    expect(response.status).toBe(200)
    expect(response.json.value.authenticated).toBe(true)
    expect(response.json.value.catalog.state).toBe('idle')
    release?.(Response.json({ data: [] }))
    await f.catalog.refresh(true)
    f.dispose()
  })

  it('switches the endpoint and re-reads the catalog and quota there without waiting on the old address', async () => {
    const f = await fixture()
    await f.store.write({ apiKey: 'sk-endpoint', authenticatedAt: 1 })
    const fetchMock = f.fetchFn as unknown as ReturnType<typeof vi.fn>
    const answer = fetchMock.getMockImplementation() as typeof fetch
    // The old address never answers, which is the state a user switches away from.
    fetchMock.mockImplementation((input: RequestInfo | URL) => String(input).startsWith('https://z1rry.cyou/')
      ? new Promise<Response>(() => undefined) : answer(input))
    const initial = await f.invoke('GET', '/status')
    expect(initial.json.value.endpoint).toBe('z1rry')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))

    fetchMock.mockClear()
    const switched = await f.invoke('PATCH', '/settings', { endpoint: 'mossbridge' })
    expect(switched.status).toBe(200)
    expect(switched.json.value).toMatchObject({ endpoint: 'mossbridge', catalog: { state: 'ready' }, models: [{ id: 'gpt-6-astra' }], quota: { state: 'ready' } })
    expect((await f.settings.read()).endpoint).toBe('mossbridge')
    expect(fetchMock.mock.calls.map(call => String(call[0])).sort()).toEqual([
      'https://mossbridge.top/api/pricing', 'https://mossbridge.top/api/status',
      'https://mossbridge.top/api/usage/token', 'https://mossbridge.top/v1/models',
    ])

    for (const invalid of ['https://evil.example', 'made-up', null, 1]) {
      expect((await f.invoke('PATCH', '/settings', { endpoint: invalid })).status).toBe(400)
    }
    expect((await f.settings.read()).endpoint).toBe('mossbridge')
    f.dispose()
  })

  it('verifies a new key against the selected endpoint', async () => {
    const f = await fixture({ pool: true })
    await f.invoke('PATCH', '/settings', { endpoint: 'z1rry-cf' })
    const verify = vi.fn(async (_input: RequestInfo | URL) => Response.json({ data: [] }))
    vi.stubGlobal('fetch', verify)
    expect((await f.invoke('POST', '/accounts', { action: 'test', apiKey: 'sk-new' })).status).toBe(200)
    expect((await f.invoke('POST', '/accounts', { action: 'add', apiKey: 'sk-new' })).status).toBe(200)
    expect(verify.mock.calls.map(call => String(call[0]))).toEqual(['https://api.z1rry.cyou/v1/models', 'https://api.z1rry.cyou/v1/models'])
    f.dispose()
  })

  it('publishes protocol defaults, persists a valid line lock and emits adapter updates', async () => {
    const f = await fixture()
    const initial = await f.invoke('GET', '/status')
    expect(initial.json.value).toMatchObject({ protocol: 'auto', accountProtocols: {} })
    expect(await f.settings.read()).toMatchObject({ protocol: 'auto', accountProtocols: {} })

    const saved = await f.invoke('PATCH', '/settings', { protocol: 'openai-chat' })
    expect(saved.status).toBe(200)
    expect(saved.json.value).toMatchObject({ protocol: 'openai-chat', accountProtocols: {} })
    expect(await f.settings.read()).toMatchObject({ protocol: 'openai-chat', accountProtocols: {} })
    expect(f.emit).toHaveBeenCalledWith('llm/adapters-updated')

    for (const invalid of ['made-up', null, 1, {}]) {
      const response = await f.invoke('PATCH', '/settings', { protocol: invalid })
      expect(response.status).toBe(400)
    }
    for (const invalid of [[], 'openai-chat', null, 1, { acc_missing: 'openai-chat' }]) {
      const response = await f.invoke('PATCH', '/settings', { accountProtocols: invalid })
      expect(response.status).toBe(400)
    }
    expect((await f.settings.read()).protocol).toBe('openai-chat')
    f.dispose()
  })

  it('merges account overrides, rejects invalid modes and cleans overrides when accounts leave', async () => {
    const f = await fixture({ pool: true })
    const pool = f.accountPool!
    const first = await pool.addAccount({ apiKey: 'sk-alpha', authenticatedAt: 1 }, 'alpha')
    const second = await pool.addAccount({ apiKey: 'sk-beta', authenticatedAt: 1 }, 'beta')
    const saved = await f.invoke('PATCH', '/settings', { protocol: 'anthropic', accountProtocols: { [first.id]: 'openai-chat' } })
    expect(saved.status).toBe(200)
    expect(saved.json.value).toMatchObject({ protocol: 'anthropic', accountProtocols: { [first.id]: 'openai-chat' } })
    expect(f.emit).toHaveBeenCalledWith('llm/adapters-updated')

    const merged = await f.invoke('PATCH', '/settings', { accountProtocols: { [second.id]: 'auto' } })
    expect(merged.status).toBe(200)
    expect(merged.json.value.accountProtocols).toEqual({ [first.id]: 'openai-chat', [second.id]: 'auto' })
    expect(merged.json.value.protocol).toBe('anthropic')

    for (const mode of ['made-up', 'inherit-ish', null, 1]) {
      const response = await f.invoke('PATCH', '/settings', { accountProtocols: { [first.id]: mode } })
      expect(response.status).toBe(400)
    }
    const unknown = await f.invoke('PATCH', '/settings', { accountProtocols: { acc_missing: 'openai-chat' } })
    expect(unknown.status).toBe(400)
    expect((await f.settings.read()).accountProtocols).toEqual({ [first.id]: 'openai-chat', [second.id]: 'auto' })

    const removed = await f.invoke('POST', '/accounts', { action: 'delete', accountId: first.id })
    expect(removed.status).toBe(200)
    expect(removed.json.value.accountProtocols).toEqual({ [second.id]: 'auto' })
    expect((await f.settings.read()).accountProtocols).toEqual({ [second.id]: 'auto' })

    const cleared = await f.invoke('DELETE', '/credentials')
    expect(cleared.status).toBe(200)
    expect(cleared.json.value.accountProtocols).toEqual({})
    expect((await f.settings.read()).accountProtocols).toEqual({})
    f.dispose()
  })
})
