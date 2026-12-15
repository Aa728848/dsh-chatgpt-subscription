import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { registerSub2ApiRoutes } from '../../../src/host/providers/sub2api/routes.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import { Sub2ApiSettingsStore } from '../../../src/host/providers/sub2api/token-store.ts'
import { BASE_URL, credentials, jsonResponse, memoryBackend, modelEntry } from './helpers.ts'

describe('Sub2API routes', () => {
  let handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  let settingsStore: Sub2ApiSettingsStore
  let filePath: string
  beforeEach(() => { filePath = path.join(tmpdir(), 'sub2api-' + randomUUID() + '.json'); settingsStore = new Sub2ApiSettingsStore(filePath) })
  afterEach(async () => { await fs.unlink(filePath).catch(() => undefined) })

  function fakeCatalog(entries: Sub2ApiModelEntry[] = [modelEntry()]): Sub2ApiCatalogManager {
    return {
      snapshot: () => ({ entries, fetchedAt: 1, scope: 'acc' }),
      restore: async () => entries,
      refresh: async () => entries,
      reset: () => undefined,
      startRefresh: () => undefined,
      startWarm: () => undefined,
      dto: () => ({ state: 'ready', fetchedAt: 1, error: null, count: entries.length }),
    } as unknown as Sub2ApiCatalogManager
  }

  function setup(fetchFn: typeof fetch, catalog = fakeCatalog()): { emit: ReturnType<typeof vi.fn>; pool: Sub2ApiAccountPool } {
    const emit = vi.fn()
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    const ctx = { emit, webServer: { register: (route: { handler: typeof handler }) => { handler = route.handler; return () => undefined } } } as unknown as Context
    registerSub2ApiRoutes(ctx, pool, settingsStore, catalog, { fetchFn })
    return { emit, pool }
  }

  async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as IncomingMessage
    request.method = method
    request.url = url
    request.headers = { host: 'dsh.local', origin: 'http://dsh.local' }
    let status = 0
    let text = ''
    const response = { writeHead(code: number) { status = code }, end(chunk: string) { text = chunk } } as unknown as ServerResponse
    await handler(request, response)
    return { status, json: text === '' ? null : JSON.parse(text) }
  }

  it('adds a verified deployment without returning its key and keeps the catalog usable', async () => {
    const { emit, pool } = setup(async url => {
      expect(String(url)).toBe(BASE_URL + '/v1/models')
      return jsonResponse({ data: [{ id: 'claude-sonnet-5', owned_by: 'anthropic' }] })
    })
    const added = await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL + '/v1', apiKey: 'sk_secret' })
    expect(added.status).toBe(200)
    expect(JSON.stringify(added.json)).not.toContain('sk_secret')
    expect(added.json.value.accounts).toHaveLength(1)
    expect(added.json.value.accounts[0].baseUrl).toBe(BASE_URL)
    expect(added.json.value.accounts[0]).toMatchObject({ protocol: 'auto' })
    expect(added.json.value.models[0].id).toBe('claude-sonnet-5')
    expect(added.json.value.models[0].protocol).toBe('messages')
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')
    expect((await pool.read()).accounts[0]?.credentials.baseUrl).toBe(BASE_URL)
    expect((await pool.read()).accounts[0]?.credentials).toMatchObject({ protocol: 'auto' })
  })

  it('applies the tri-state model selection and rejects cross-origin mutation', async () => {
    setup(async () => jsonResponse({ data: [{ id: 'claude-sonnet-5' }] }))
    await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL, apiKey: 'sk_secret' })
    const updated = await call('POST', '/sub2api/api/settings', { enabledModelIds: [] })
    expect(updated.json.value.models[0].enabled).toBe(false)
    const request = Readable.from([Buffer.from(JSON.stringify({ enabled: false }))]) as IncomingMessage
    request.method = 'POST'
    request.url = '/sub2api/api/settings'
    request.headers = { host: 'dsh.local', origin: 'https://evil.example' }
    let status = 0
    const response = { writeHead(code: number) { status = code }, end() {} } as unknown as ServerResponse
    await handler(request, response)
    expect(status).toBe(403)
  })

  it('persists a custom image model without requiring catalog media metadata', async () => {
    setup(async () => jsonResponse({ data: [{ id: 'claude-sonnet-5' }] }))
    await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL, apiKey: 'sk_secret' })
    const saved = await call('POST', '/sub2api/api/settings', { imageModel: ' custom-image-route ', imageTools: true })
    expect(saved.status).toBe(200)
    expect(saved.json.value.imageModel).toBe('custom-image-route')
    expect(saved.json.value.imageTools).toBe(true)
    expect(await settingsStore.read()).toMatchObject({ imageModel: 'custom-image-route', imageTools: true })
    expect((await call('POST', '/sub2api/api/settings', { imageModel: { id: 'bad' } })).status).toBe(400)
  })

  it('persists the default effort and keeps multiple deployments in one pool', async () => {
    const { emit } = setup(async () => jsonResponse({ data: [{ id: 'claude-sonnet-5' }] }))
    expect((await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL, apiKey: 'sk_a' })).status).toBe(200)
    expect((await call('POST', '/sub2api/api/accounts', { baseUrl: 'https://backup.example.com', apiKey: 'sk_b' })).status).toBe(200)
    const saved = await call('POST', '/sub2api/api/settings', { defaultReasoningEffort: 'high' })
    expect(saved.status).toBe(200)
    expect(saved.json.value.defaultReasoningEffort).toBe('high')
    expect(saved.json.value.accounts).toHaveLength(2)
    expect((await call('POST', '/sub2api/api/settings', { defaultReasoningEffort: 'turbo' })).status).toBe(400)
    const strategy = await call('POST', '/sub2api/api/accounts', { action: 'strategy', strategy: 'round-robin' })
    expect(strategy.json.value.rotationStrategy).toBe('round-robin')
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')
  })

  it('adds keys from different model groups to the same pool', async () => {
    setup(async (_url, init) => {
      const authorization = (init?.headers as Record<string, string>).authorization
      const ids = authorization === 'Bearer sk_a' ? ['a'] : authorization === 'Bearer sk_b' ? ['b'] : ['a', 'b']
      return jsonResponse({ data: ids.map(id => ({ id })) })
    })
    expect((await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL, apiKey: 'sk_a' })).status).toBe(200)
    const second = await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL, apiKey: 'sk_b' })
    expect(second.status).toBe(200)
    expect(second.json.value.accounts).toHaveLength(2)
    const third = await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL, apiKey: 'sk_c' })
    expect(third.status).toBe(200)
    expect(third.json.value.accounts).toHaveLength(3)
  })


  it('reports the line protocol and merges legacy account values with explicit inherit precedence', async () => {
    const { pool } = setup(async () => jsonResponse({ data: [{ id: 'claude-sonnet-5' }] }))
    const legacy = await pool.addAccount({ ...credentials('sk_legacy'), protocol: 'responses' }, '旧账号')
    await pool.addAccount({ ...credentials('sk_auto'), protocol: 'auto' }, '自动账号')
    const initial = await call('GET', '/sub2api/api/status')
    expect(initial.status).toBe(200)
    expect(initial.json.value.protocol).toBe('auto')
    expect(initial.json.value.accountProtocols).toEqual({ [legacy.id]: 'responses' })
    await settingsStore.update({ protocol: 'messages', accountProtocols: { [legacy.id]: 'inherit' } })
    const updated = await call('GET', '/sub2api/api/status')
    expect(updated.json.value.protocol).toBe('messages')
    expect(updated.json.value.accountProtocols).toEqual({ [legacy.id]: 'inherit' })
  })

  it('strictly validates protocol settings patches, emits updates and keeps catalog hints native', async () => {
    const catalog = fakeCatalog([modelEntry({ id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra', vendor: 'openai', protocol: 'responses' })])
    const { emit, pool } = setup(async () => jsonResponse({ data: [{ id: 'gpt-6.3-astra' }] }), catalog)
    const account = await pool.addAccount({ ...credentials('sk_auto'), protocol: 'auto' }, '账号')
    emit.mockClear()
    const saved = await call('POST', '/sub2api/api/settings', { protocol: 'messages' })
    expect(saved.status).toBe(200)
    expect(saved.json.value.protocol).toBe('messages')
    expect(saved.json.value.models[0]).toMatchObject({ id: 'gpt-6.3-astra', protocol: 'responses' })
    expect(saved.json.value.models[0].hint).toContain('Responses')
    expect(await settingsStore.read()).toMatchObject({ protocol: 'messages', accountProtocols: {} })
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')
    emit.mockClear()
    const override = await call('POST', '/sub2api/api/settings', { accountProtocols: { [account.id]: 'responses' } })
    expect(override.status).toBe(200)
    expect(override.json.value.accountProtocols).toEqual({ [account.id]: 'responses' })
    expect(await settingsStore.read()).toMatchObject({ protocol: 'messages', accountProtocols: { [account.id]: 'responses' } })
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')
    emit.mockClear()
    const refreshed = await call('POST', '/sub2api/api/catalog/refresh')
    expect(refreshed.status).toBe(200)
    expect(refreshed.json.value.protocol).toBe('messages')
    expect(refreshed.json.value.accountProtocols).toEqual({ [account.id]: 'responses' })
    expect(refreshed.json.value.models[0]).toMatchObject({ id: 'gpt-6.3-astra', protocol: 'responses' })
    const invalidBodies: unknown[] = [
      { protocol: 'bogus' }, { protocol: null }, { accountProtocols: [] },
      { accountProtocols: { missing: 'auto' } }, { accountProtocols: { [account.id]: 'bogus' } },
    ]
    for (const body of invalidBodies) {
      expect((await call('POST', '/sub2api/api/settings', body)).status).toBe(400)
    }
    expect(emit).not.toHaveBeenCalled()
    expect(await settingsStore.read()).toMatchObject({ protocol: 'messages', accountProtocols: { [account.id]: 'responses' } })
  })

  it('translates legacy account saves into overrides, mirrors auto credentials, preserves edits and cleans deleted ids', async () => {
    const catalog = fakeCatalog([modelEntry({ id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra', vendor: 'openai', protocol: 'responses' })])
    const { emit, pool } = setup(async () => jsonResponse({ data: [{ id: 'claude-sonnet-5' }] }), catalog)
    const added = await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL, apiKey: 'sk_first', protocol: 'messages' })
    expect(added.status).toBe(200)
    const firstId = added.json.value.accounts[0].id as string
    expect(added.json.value.accounts[0].protocol).toBe('auto')
    expect(added.json.value.protocol).toBe('auto')
    expect(added.json.value.accountProtocols).toEqual({ [firstId]: 'messages' })
    expect(added.json.value.models[0]).toMatchObject({ id: 'gpt-6.3-astra', protocol: 'responses' })
    let data = await pool.read()
    expect(data.accounts.find(account => account.id === firstId)?.credentials.protocol).toBe('auto')
    expect(await settingsStore.read()).toMatchObject({ protocol: 'auto', accountProtocols: { [firstId]: 'messages' } })
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')

    const second = await call('POST', '/sub2api/api/accounts', { baseUrl: 'https://second.example.com', apiKey: 'sk_second' })
    expect(second.status).toBe(200)
    const secondId = second.json.value.accounts.find((account: { id: string }) => account.id !== firstId).id as string
    expect(second.json.value.accountProtocols).toEqual({ [firstId]: 'messages' })
    data = await pool.read()
    expect(data.accounts.find(account => account.id === secondId)?.credentials.protocol).toBe('auto')

    const edited = await call('POST', '/sub2api/api/accounts', { action: 'save', accountId: firstId, baseUrl: BASE_URL, alias: '改名', protocol: 'auto' })
    expect(edited.status).toBe(200)
    expect(edited.json.value.accountProtocols).toEqual({ [firstId]: 'auto' })
    expect(edited.json.value.accounts.find((account: { id: string }) => account.id === firstId).alias).toBe('改名')
    data = await pool.read()
    expect(data.accounts.find(account => account.id === firstId)?.credentials.protocol).toBe('auto')
    expect((await settingsStore.read()).accountProtocols).toEqual({ [firstId]: 'auto' })

    const preserved = await call('POST', '/sub2api/api/accounts', { action: 'save', accountId: firstId, baseUrl: BASE_URL, alias: '再次改名' })
    expect(preserved.status).toBe(200)
    expect(preserved.json.value.accountProtocols).toEqual({ [firstId]: 'auto' })
    expect(await settingsStore.read()).toMatchObject({ protocol: 'auto', accountProtocols: { [firstId]: 'auto' } })

    const deleted = await call('POST', '/sub2api/api/accounts', { action: 'delete', accountId: firstId })
    expect(deleted.status).toBe(200)
    expect(deleted.json.value.accounts.map((account: { id: string }) => account.id)).toEqual([secondId])
    expect(deleted.json.value.accountProtocols).toEqual({})
    expect((await settingsStore.read()).accountProtocols).toEqual({})
    expect((await call('POST', '/sub2api/api/accounts', { baseUrl: BASE_URL, apiKey: 'sk_bad_protocol', protocol: 'bogus' })).status).toBe(400)
  })

  it('migrates a legacy concrete account choice before clearing its credential mirror on an ordinary edit', async () => {
    const catalog = fakeCatalog([modelEntry({ protocol: 'responses' })])
    const { pool } = setup(async () => jsonResponse({ data: [{ id: 'claude-sonnet-5' }] }), catalog)
    const legacy = await pool.addAccount({ ...credentials('sk_legacy'), protocol: 'responses' }, '旧版账号')
    const status = await call('GET', '/sub2api/api/status')
    expect(status.json.value.accountProtocols).toEqual({ [legacy.id]: 'responses' })
    const edited = await call('POST', '/sub2api/api/accounts', { action: 'save', accountId: legacy.id, baseUrl: BASE_URL, alias: '保留协议' })
    expect(edited.status).toBe(200)
    expect(edited.json.value.accountProtocols).toEqual({ [legacy.id]: 'responses' })
    const read = await pool.read()
    expect(read.accounts[0]?.credentials).toMatchObject({ protocol: 'auto', apiKey: 'sk_legacy' })
    expect(read.accounts[0]?.alias).toBe('保留协议')
    expect((await settingsStore.read()).accountProtocols).toEqual({ [legacy.id]: 'responses' })
  })
})
