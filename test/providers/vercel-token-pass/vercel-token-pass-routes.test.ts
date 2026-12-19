import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { flushCatalogSnapshots } from '../../../src/host/common/catalog-snapshot.ts'
import {
  recordVercelTokenPassCacheUsage,
  resetVercelTokenPassCacheStats,
} from '../../../src/host/providers/vercel-token-pass/cache-stats.ts'
import { VercelTokenPassCatalogManager } from '../../../src/host/providers/vercel-token-pass/model-catalog.ts'
import { registerVercelTokenPassRoutes } from '../../../src/host/providers/vercel-token-pass/routes.ts'
import {
  VercelTokenPassCredentialStore,
  VercelTokenPassSettingsStore,
  type VercelTokenPassCredentials,
} from '../../../src/host/providers/vercel-token-pass/token-store.ts'
import {
  VERCEL_AI_GATEWAY_BASE_URL,
  VERCEL_AI_GATEWAY_CHAT_URL,
  VERCEL_AI_GATEWAY_MODELS_URL,
} from '../../../src/host/providers/vercel-token-pass/types.ts'
import { VERCEL_TOKEN_PASS_ROUTE_PREFIX } from '../../../src/shared/vercel-token-pass-contracts.ts'

let home = ''
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'vercel-token-pass-routes-'))
  vi.stubEnv('DSH_HOME', home)
  resetVercelTokenPassCacheStats()
})
afterEach(async () => {
  await flushCatalogSnapshots()
  vi.unstubAllEnvs()
  resetVercelTokenPassCacheStats()
  const storages = path.join(home, 'storages')
  for (const name of await fs.readdir(storages).catch(() => [] as string[])) {
    await fs.unlink(path.join(storages, name)).catch(() => undefined)
  }
  await fs.rmdir(storages).catch(() => undefined)
  for (const name of await fs.readdir(home).catch(() => [] as string[])) {
    const target = path.join(home, name)
    const stat = await fs.lstat(target).catch(() => undefined)
    if (stat?.isFile() || stat?.isSymbolicLink()) await fs.unlink(target).catch(() => undefined)
  }
  await fs.rmdir(home).catch(() => undefined)
})

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>
async function fixture() {
  let credentials: VercelTokenPassCredentials | null = null
  const backend = {
    load: async () => credentials,
    save: async (value: VercelTokenPassCredentials) => { credentials = value },
    clear: async () => { credentials = null },
  }
  const store = new VercelTokenPassCredentialStore(path.join(home, 'credentials.json'), backend)
  const settingsStore = new VercelTokenPassSettingsStore(path.join(home, 'settings.json'))
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url === VERCEL_AI_GATEWAY_MODELS_URL) return Response.json({ data: [{ id: 'moonshotai/kimi-k3' }, { id: 'zai/glm-5.3' }] })
    if (url === VERCEL_AI_GATEWAY_CHAT_URL) return Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })
    throw new Error('unexpected URL ' + url)
  })
  const fetchFn = fetchMock as unknown as typeof fetch
  const catalog = new VercelTokenPassCatalogManager()
  let handler: Handler | undefined
  const emit = vi.fn()
  const ctx = {
    emit,
    webServer: { register: (route: { handler: Handler }) => { handler = route.handler; return () => undefined } },
  } as unknown as Context
  const dispose = registerVercelTokenPassRoutes(ctx, store, settingsStore, catalog, { fetchFn })
  async function call(method: string, suffix: string, body?: unknown, origin = 'http://localhost') {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as IncomingMessage
    request.method = method
    request.url = VERCEL_TOKEN_PASS_ROUTE_PREFIX + suffix
    request.headers = { host: 'localhost', origin }
    let status = 0
    let text = ''
    const response = {
      writeHead(code: number) { status = code; return response },
      end(chunk?: string) { text = chunk ?? '' },
    } as unknown as ServerResponse
    await handler!(request, response)
    return { status, body: text, json: text === '' ? undefined : JSON.parse(text) as any }
  }
  return { store, settingsStore, catalog, fetchMock, fetchFn, emit, dispose, call, getCredentials: () => credentials }
}
function adapterUpdates(emit: ReturnType<typeof vi.fn>): number {
  return emit.mock.calls.filter(([event]) => event === 'llm/adapters-updated').length
}

describe('Vercel Token Pass status and settings routes', () => {
  it('reports catalog, base URL and cache switch without credential material or a quota API', async () => {
    const f = await fixture()
    await f.store.write({ apiKey: 'vck-status-sentinel', authenticatedAt: 1 })
    const response = await f.call('GET', '/status')
    expect(response.status).toBe(200)
    const status = response.json.value
    expect(status).toMatchObject({
      providerId: 'vercel-token-pass', enabled: true, authenticated: true, hasCredentials: true,
      baseUrl: 'https://ai-gateway.vercel.sh/v1', cacheEnabled: true, quotaSupported: false,
      defaultReasoningEffort: null, imageDetail: 'auto',
      catalog: { source: 'bundled', fetchedAt: null, count: 8 },
    })
    expect(status.models).toHaveLength(8)
    expect(status.models[0]).toMatchObject({
      id: 'moonshotai/kimi-k3', enabled: true, supportsImages: true, supportsTools: true, thinkingDisableable: false,
    })
    expect(response.body).not.toContain('vck-status-sentinel')
    expect(status).not.toHaveProperty('apiKey')
    expect(status).not.toHaveProperty('credentials')
    expect(status).not.toHaveProperty('secret')
    expect(f.fetchMock).not.toHaveBeenCalled()
    f.dispose()
  })

  it('rejects cross-origin settings, strictly validates patches and persists valid changes', async () => {
    const f = await fixture()
    const denied = await f.call('PATCH', '/settings', { cacheEnabled: false }, 'https://evil.example')
    expect(denied.status).toBe(403)
    expect((await f.settingsStore.read()).cacheEnabled).toBe(true)
    expect(f.emit).not.toHaveBeenCalled()

    const saved = await f.call('PATCH', '/settings', {
      enabledModelIds: ['deepseek/deepseek-v4.1-flash-1017'],
      contextWindowOverrides: { 'deepseek/deepseek-v4.1-flash-1017': 512_000 },
      defaultReasoningEffort: 'none', imageDetail: 'high', cacheEnabled: false,
    })
    expect(saved.status).toBe(200)
    expect(saved.json.value).toMatchObject({
      defaultReasoningEffort: 'none', imageDetail: 'high', cacheEnabled: false,
      contextWindowOverrides: { 'deepseek/deepseek-v4.1-flash-1017': 512_000 },
    })
    expect(saved.json.value.models.filter((model: any) => model.enabled).map((model: any) => model.id)).toEqual(['deepseek/deepseek-v4.1-flash-1017'])
    expect(saved.json.value.models.find((model: any) => model.id === 'deepseek/deepseek-v4.1-flash-1017')?.contextWindow).toBe(512_000)
    expect(await f.settingsStore.read()).toMatchObject({
      enabledModelIds: ['deepseek/deepseek-v4.1-flash-1017'], defaultReasoningEffort: 'none', imageDetail: 'high', cacheEnabled: false,
    })
    expect(adapterUpdates(f.emit)).toBe(1)

    for (const patch of [
      { cacheEnabled: 'false' },
      { cacheEnabled: 0 },
      { defaultReasoningEffort: 'turbo' },
      { imageDetail: 'ultra' },
      { enabledModelIds: ['unknown/model'] },
      { enabledModelIds: [42] },
    ]) {
      const invalid = await f.call('PATCH', '/settings', patch)
      expect(invalid.status).toBe(400)
      expect(invalid.json).toMatchObject({ ok: false })
    }
    expect(await f.settingsStore.read()).toMatchObject({
      enabledModelIds: ['deepseek/deepseek-v4.1-flash-1017'], defaultReasoningEffort: 'none', imageDetail: 'high', cacheEnabled: false,
    })
    expect(adapterUpdates(f.emit)).toBe(1)
    f.dispose()
  })
})

describe('Vercel Token Pass mutation routes', () => {
  it('stores and deletes a key only same-origin and warms the public catalog without the key', async () => {
    const f = await fixture()
    const secret = 'vck-route-sentinel'
    expect((await f.call('PUT', '/credentials', { apiKey: secret }, 'https://evil.example')).status).toBe(403)
    expect((await f.call('DELETE', '/credentials', undefined, 'https://evil.example')).status).toBe(403)
    expect(f.getCredentials()).toBeNull()
    expect(f.fetchMock).not.toHaveBeenCalled()
    expect(f.emit).not.toHaveBeenCalled()

    const saved = await f.call('PUT', '/credentials', { apiKey: secret })
    expect(saved.status).toBe(200)
    expect(saved.json.value).toMatchObject({ authenticated: true, hasCredentials: true })
    expect(saved.body).not.toContain(secret)
    expect(f.getCredentials()?.apiKey).toBe(secret)
    await vi.waitFor(() => expect(f.catalog.snapshot().source).toBe('live'))
    expect(f.catalog.snapshot().entries.map(entry => entry.id)).toEqual(['moonshotai/kimi-k3', 'zai/glm-5.3'])
    expect(f.fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = f.fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit | undefined]
    expect(String(url)).toBe(VERCEL_AI_GATEWAY_MODELS_URL)
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(adapterUpdates(f.emit)).toBe(1)

    const removed = await f.call('DELETE', '/credentials')
    expect(removed.status).toBe(200)
    expect(removed.json.value).toMatchObject({ authenticated: false, hasCredentials: false })
    expect(f.getCredentials()).toBeNull()
    expect(removed.body).not.toContain(secret)
    expect(adapterUpdates(f.emit)).toBe(2)
    f.dispose()
  })

  it('refreshes the public catalog without credentials and announces only actual changes', async () => {
    const f = await fixture()
    expect((await f.call('POST', '/catalog/refresh', {}, 'https://evil.example')).status).toBe(403)
    expect((await f.call('GET', '/catalog/refresh')).status).toBe(405)
    expect(f.fetchMock).not.toHaveBeenCalled()
    expect(f.emit).not.toHaveBeenCalled()

    const first = await f.call('POST', '/catalog/refresh', {})
    expect(first.status).toBe(200)
    expect(first.json.value.changed).toBe(true)
    expect(first.json.value.catalog).toMatchObject({ source: 'live', count: 2 })
    expect(typeof first.json.value.catalog.fetchedAt).toBe('number')
    expect(f.getCredentials()).toBeNull()
    expect(f.fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = f.fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit | undefined]
    expect(String(url)).toBe(VERCEL_AI_GATEWAY_MODELS_URL)
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(adapterUpdates(f.emit)).toBe(1)

    const repeated = await f.call('POST', '/catalog/refresh', {})
    expect(repeated.status).toBe(200)
    expect(repeated.json.value.changed).toBe(false)
    expect(repeated.json.value.catalog).toMatchObject({ source: 'live', count: 2 })
    expect(adapterUpdates(f.emit)).toBe(1)

    f.fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'moonshotai/kimi-k3' }] }))
    const changed = await f.call('POST', '/catalog/refresh', {})
    expect(changed.status).toBe(200)
    expect(changed.json.value).toMatchObject({ changed: true, catalog: { source: 'live', count: 1 } })
    expect(adapterUpdates(f.emit)).toBe(2)
    expect(f.fetchMock).toHaveBeenCalledTimes(3)
    f.dispose()
  })

  it('protects cache reset and explicit connection probes with the same-origin check', async () => {
    const f = await fixture()
    recordVercelTokenPassCacheUsage({ inputTokens: 700, cacheReadTokens: 300, cacheWriteTokens: 200, outputTokens: 20, reasoningTokens: 5 })
    const before = await f.call('GET', '/status')
    expect(before.json.value.cacheStats).toMatchObject({
      requests: 1, missedInputTokens: 700, cacheReadTokens: 300, cacheWriteTokens: 200, outputTokens: 20, reasoningTokens: 5,
    })
    expect((await f.call('POST', '/cache/reset', {}, 'https://evil.example')).status).toBe(403)
    expect((await f.call('GET', '/status')).json.value.cacheStats.requests).toBe(1)
    const reset = await f.call('POST', '/cache/reset', {})
    expect(reset.status).toBe(200)
    expect(reset.json.value).not.toHaveProperty('cacheStats')
    expect((await f.call('GET', '/status')).json.value).not.toHaveProperty('cacheStats')

    const secret = 'vck-connection-sentinel'
    await f.store.write({ apiKey: secret, authenticatedAt: 1 })
    expect((await f.call('POST', '/connection/test', {}, 'https://evil.example')).status).toBe(403)
    expect(f.fetchMock).not.toHaveBeenCalled()
    const probe = await f.call('POST', '/connection/test', {})
    expect(probe.status).toBe(200)
    expect(probe.json.value).toMatchObject({ connected: true, model: 'moonshotai/kimi-k3' })
    expect(probe.body).not.toContain(secret)
    expect(f.fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = f.fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit | undefined]
    expect(String(url)).toBe(VERCEL_AI_GATEWAY_CHAT_URL)
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe('Bearer ' + secret)
    expect(headers.get('x-session-affinity')).toBeNull()
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'moonshotai/kimi-k3', stream: false, max_tokens: 1 })
    f.dispose()
  })
})
