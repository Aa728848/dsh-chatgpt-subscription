import { afterEach, describe, expect, it, vi } from 'vitest'
import { unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import { ComposioAccountPool, type ComposioPoolAccount } from '../../../src/host/providers/composio/account-pool.ts'
import { ComposioAdapter } from '../../../src/host/providers/composio/adapter.ts'
import { ComposioConversationStore } from '../../../src/host/providers/composio/conversation-store.ts'
import { parseComposioArenaCredentials, parseComposioCredentialBatch } from '../../../src/host/providers/composio/credentials.ts'
import { getComposioWebStatus } from '../../../src/host/providers/composio/routes.ts'
import { ComposioCredentialStore, ComposioSettingsStore, defaultComposioSettings, parseComposioCredentials, type ComposioCredentials } from '../../../src/host/providers/composio/token-store.ts'
import { COMPOSIO_MODEL_ID } from '../../../src/shared/composio-contracts.ts'

function memoryBackend<T>() {
  let value: T | null = null
  const backend: CredentialStore<T> & { peek(): T | null } = {
    load: async () => value === null ? null : structuredClone(value),
    save: async next => { value = structuredClone(next) },
    clear: async () => { value = null },
    peek: () => value === null ? null : structuredClone(value),
  }
  return backend
}

function credential(orgSlug: string, session: string): ComposioCredentials {
  return parseComposioCredentials({
    apiKey: JSON.stringify({ orgSlug, cookie: 'wos-session=' + session }),
    authenticatedAt: 1,
  })
}

function fixture() {
  const singleBackend = memoryBackend<ComposioCredentials>()
  const singleStore = new ComposioCredentialStore('composio-credentials-test.json', singleBackend)
  const poolBackend = memoryBackend<PoolData<ComposioPoolAccount>>()
  const pool = new ComposioAccountPool({ store: singleStore, backend: poolBackend })
  const settings = { read: async () => defaultComposioSettings() } as unknown as ComposioSettingsStore
  return { singleBackend, singleStore, poolBackend, pool, settings }
}

function reply(text: string, conversationId: string) {
  const events = [
    { type: 'text-delta', delta: text },
    { type: 'finish', finishReason: 'stop' },
  ]
  const body = events.map(event => 'data: ' + JSON.stringify(event)).join('\n\n') + '\n\ndata: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-conversation-id': conversationId } })
}

const tempFiles: string[] = []
afterEach(async () => {
  for (const path of tempFiles.splice(0)) { try { await unlink(path) } catch { /* the store may never have created the file */ } }
})

async function collect(iter: AsyncIterable<unknown>) {
  const out: unknown[] = []
  for await (const item of iter) out.push(item)
  return out
}

describe('Composio account pool', () => {
  it('accepts dots and plus signs and extracts wos-session from copied request headers', () => {
    const copied = [
      'POST /api/arena HTTP/2',
      'Host: dashboard.composio.dev',
      'Cookie: wos-auth-verifier-753de318=; wos-session=test-session-value; _ga=GA1.1',
      'Referer: https://dashboard.composio.dev/team.one+prod/~/chat/c/arc_1',
      'TE: trailers',
      '',
    ].join('\n')
    expect(parseComposioArenaCredentials(copied)).toEqual({
      orgSlug: 'team.one+prod', cookie: 'wos-session=test-session-value',
    })
    expect(parseComposioArenaCredentials(JSON.stringify({ orgSlug: 'team.+prod', cookie: 'wos-session=value' })).orgSlug).toBe('team.+prod')
  })

  it('parses JSON arrays, wrappers, mixed request strings, and aliases for batch import', () => {
    const copied = [
      'POST /api/arena HTTP/2',
      'Cookie: wos-session=batch-session-value',
      'Referer: https://dashboard.composio.dev/from.request/~/chat',
      '',
    ].join('\n')
    const batch = parseComposioCredentialBatch(JSON.stringify([
      { alias: 'Team A', orgSlug: 'team.+a', cookie: 'wos-session=session-a' },
      JSON.stringify({ orgSlug: 'team.b', cookie: 'wos-session=session-b' }),
      copied,
    ]))
    expect(batch.map(entry => entry.credentials.orgSlug)).toEqual(['team.+a', 'team.b', 'from.request'])
    expect(batch[0]?.alias).toBe('Team A')
    const wrapped = parseComposioCredentialBatch(JSON.stringify({ accounts: [
      { orgSlug: 'wrapped.org', cookie: 'Cookie: other=1; wos-session=wrapped-value' },
    ] }))
    expect(wrapped).toEqual([{ credentials: { orgSlug: 'wrapped.org', cookie: 'wos-session=wrapped-value' } }])
    expect(parseComposioCredentialBatch(JSON.stringify({ orgSlug: 'single.org', cookie: 'single-value' }))).toHaveLength(1)
    expect(() => parseComposioCredentialBatch('[]')).toThrow(/empty/)
    expect(() => parseComposioCredentialBatch('[invalid')).toThrow(/JSON/)
  })

  it('rejects conflicting organizations, path separators, and missing organizations', () => {
    const conflict = [
      'x-org-slug: team.one',
      'Referer: https://dashboard.composio.dev/team.two/~/chat',
      'Cookie: wos-session=value',
      '',
    ].join('\n')
    expect(() => parseComposioArenaCredentials(conflict)).toThrow(/different organizations/)
    expect(() => parseComposioArenaCredentials(JSON.stringify({ orgSlug: '../bad', cookie: 'x' }))).toThrow(/slug/)
    expect(() => parseComposioArenaCredentials('Cookie: wos-session=value')).toThrow(/organization/)
    expect(() => parseComposioArenaCredentials(JSON.stringify({ orgSlug: 'team.one', cookie: 'Cookie: other=secret' }))).toThrow(/cookie/)
  })

  it('migrates legacy padded cookie values without retaining unrelated cookies', async () => {
    const { singleBackend, singleStore, pool, settings } = fixture()
    await singleBackend.save({ apiKey: JSON.stringify({ orgSlug: 'legacy.base64', cookie: 'YWJjZA==' }), authenticatedAt: 1 })
    const migrated = await pool.listAccounts()
    expect(migrated).toHaveLength(1)
    expect(migrated[0]).toMatchObject({ orgSlug: 'legacy.base64' })
    const status = await getComposioWebStatus(singleStore, settings, {}, pool)
    expect(status).toMatchObject({ authenticated: true, poolInstalled: true })
    expect(JSON.stringify(status)).not.toContain('YWJjZA==')
    expect(parseComposioArenaCredentials(JSON.stringify({ orgSlug: 'legacy.base64', cookie: 'Cookie: other=secret; wos-session=YWJjZA==' })))
      .toEqual({ orgSlug: 'legacy.base64', cookie: 'wos-session=YWJjZA==' })
    expect(parseComposioCredentialBatch(JSON.stringify([
      { orgSlug: 'legacy.base64', cookie: 'YWJjZA==' },
      { cookie: 'YWJjZA==', referer: 'https://dashboard.composio.dev/legacy.base64/~/chat' },
    ]))).toEqual([
      { credentials: { orgSlug: 'legacy.base64', cookie: 'wos-session=YWJjZA==' } },
      { credentials: { orgSlug: 'legacy.base64', cookie: 'wos-session=YWJjZA==' } },
    ])
  })

  it('migrates the legacy single credential, deduplicates it, and mirrors the primary selection', async () => {
    const { singleBackend, singleStore, pool, settings } = fixture()
    const copied = [
      'POST /api/arena HTTP/2',
      'Cookie: wos-session=legacy-session-value',
      'Referer: https://dashboard.composio.dev/legacy.workspace+1/~/chat',
      '',
    ].join('\n')
    await singleBackend.save({ apiKey: copied, authenticatedAt: 1 })
    const migrated = await pool.listAccounts()
    expect(migrated).toHaveLength(1)
    expect(migrated[0]).toMatchObject({ orgSlug: 'legacy.workspace+1' })
    await pool.addAccount(credential('second.workspace', 'second-session-value'))
    await pool.addAccount(credential('legacy.workspace+1', 'legacy-session-value'))
    const accounts = await pool.listAccounts()
    expect(accounts).toHaveLength(2)
    const second = accounts.find(account => account.orgSlug === 'second.workspace')!
    await pool.setPrimary(second.id)
    const mirrored = await singleStore.read()
    expect(JSON.parse(mirrored!.apiKey)).toMatchObject({ orgSlug: 'second.workspace', cookie: 'wos-session=second-session-value' })
    const status = await getComposioWebStatus(singleStore, settings, {}, pool)
    expect(status).toMatchObject({ authenticated: true, poolInstalled: true })
    expect(status.accounts).toHaveLength(2)
    expect(JSON.stringify(status)).not.toContain('legacy-session-value')
    expect(JSON.stringify(status)).not.toContain('second-session-value')
  })

  it('adds a JSON batch atomically, keeps aliases, and refuses a capacity overflow without partial writes', async () => {
    const { pool } = fixture()
    await pool.addAccounts(parseComposioCredentialBatch(JSON.stringify([
      { alias: 'Primary team', orgSlug: 'batch.one+prod', cookie: 'wos-session=batch-one' },
      { orgSlug: 'batch.two', cookie: 'wos-session=batch-two' },
      { orgSlug: 'batch.two', cookie: 'wos-session=batch-two' },
    ])))
    const accounts = await pool.listAccounts()
    expect(accounts).toHaveLength(2)
    expect(accounts.find(account => account.orgSlug === 'batch.one+prod')?.alias).toBe('Primary team')

    const failing = fixture()
    const limited = new ComposioAccountPool({ store: failing.singleStore, backend: failing.poolBackend, maxAccounts: 1 })
    await expect(limited.addAccounts(parseComposioCredentialBatch(JSON.stringify([
      { orgSlug: 'overflow.one', cookie: 'wos-session=one' },
      { orgSlug: 'overflow.two', cookie: 'wos-session=two' },
    ])))).rejects.toThrow()
    await expect(limited.listAccounts()).resolves.toEqual([])
  })

  it('rotates after a 401, records the failed account, and starts a fresh conversation', async () => {
    const { singleStore, pool, settings } = fixture()
    await pool.addAccount(credential('first.workspace', 'first-session-value'))
    await pool.addAccount(credential('second.workspace', 'second-session-value'))
    const path = join(tmpdir(), 'dsh-composio-pool-failover-' + process.pid + '-' + Date.now() + '.json')
    tempFiles.push(path)
    const seen: Array<{ org: string | undefined; body: Record<string, unknown> }> = []
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      seen.push({ org: headers['x-org-slug'], body: JSON.parse(String(init?.body)) })
      if (headers['x-org-slug'] === 'first.workspace') return new Response('expired', { status: 401 })
      return reply('from second', 'arc_second')
    })
    const adapter = new ComposioAdapter(singleStore, settings, {
      fetchFn: fetchFn as unknown as typeof fetch, conversationStore: new ComposioConversationStore(path), accountPool: pool,
    })
    const options = {
      provider: 'composio', model: COMPOSIO_MODEL_ID, maxTokens: 512, sessionId: 'local-pool-failover',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    } as unknown as GenerateOptions
    await collect(adapter.stream(options))
    expect(seen.map(call => call.org)).toEqual(['first.workspace', 'second.workspace'])
    expect(seen[1]!.body.conversationId).toBeNull()
    const accounts = await pool.listAccounts()
    expect(accounts.find(account => account.orgSlug === 'first.workspace')?.authStatus).toBe('expired')
  })

  it('rebuilds full local context when the active account changes between turns', async () => {
    const { singleStore, pool, settings } = fixture()
    await pool.addAccount(credential('alpha.workspace', 'alpha-session-value'))
    await pool.addAccount(credential('beta.workspace', 'beta-session-value'))
    const path = join(tmpdir(), 'dsh-composio-pool-switch-' + process.pid + '-' + Date.now() + '.json')
    tempFiles.push(path)
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      return reply('answer from ' + headers['x-org-slug'], 'arc_' + headers['x-org-slug'])
    })
    const adapter = new ComposioAdapter(singleStore, settings, {
      fetchFn: fetchFn as unknown as typeof fetch, conversationStore: new ComposioConversationStore(path), accountPool: pool,
    })
    const base = { provider: 'composio', model: COMPOSIO_MODEL_ID, maxTokens: 512, sessionId: 'local-pool-switch' }
    const first = [{ role: 'user', content: [{ type: 'text', text: 'First question' }] }]
    await collect(adapter.stream({ ...base, messages: first } as unknown as GenerateOptions))
    const accounts = await pool.listAccounts()
    const beta = accounts.find(account => account.orgSlug === 'beta.workspace')!
    await pool.setPrimary(beta.id)
    const second = [...first, { role: 'assistant', content: [{ type: 'text', text: 'answer from alpha.workspace' }] }, { role: 'user', content: [{ type: 'text', text: 'Second question' }] }]
    await collect(adapter.stream({ ...base, messages: second } as unknown as GenerateOptions))
    const last = JSON.parse(String((fetchFn.mock.calls[1] as any)?.[1]?.body)) as Record<string, unknown>
    expect(last.conversationId).toBeNull()
    expect(JSON.stringify(last)).toContain('First question')
    expect(JSON.stringify(last)).toContain('Second question')
    expect((fetchFn.mock.calls[1] as any)?.[1]?.headers).toMatchObject({ 'x-org-slug': 'beta.workspace', cookie: 'wos-session=beta-session-value' })
  })

  it('sends the raw organization slug but encodes its punctuation in the referer path', async () => {
    const { singleStore, pool, settings } = fixture()
    await pool.addAccount(credential('team.+prod', 'plus-session-value'))
    let headers: Record<string, string> = {}
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>
      return reply('ok', 'arc_plus')
    })
    const adapter = new ComposioAdapter(singleStore, settings, { fetchFn: fetchFn as unknown as typeof fetch, accountPool: pool })
    const options = {
      provider: 'composio', model: COMPOSIO_MODEL_ID, maxTokens: 512,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    } as unknown as GenerateOptions
    await collect(adapter.stream(options))
    expect(headers['x-org-slug']).toBe('team.+prod')
    expect(headers.referer).toBe('https://dashboard.composio.dev/team.%2Bprod/~/chat')
  })

  it('cools a 429 account and leaves 5xx failures on the same account', async () => {
    const first = fixture()
    await first.pool.addAccount(credential('rate.workspace', 'rate-session-value'))
    await first.pool.addAccount(credential('healthy.workspace', 'healthy-session-value'))
    const rateFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      if (headers['x-org-slug'] === 'rate.workspace') return new Response('slow down', { status: 429 })
      return reply('ok', 'arc_ok')
    })
    const rateAdapter = new ComposioAdapter(first.singleStore, first.settings, { fetchFn: rateFetch as unknown as typeof fetch, accountPool: first.pool })
    const options = {
      provider: 'composio', model: COMPOSIO_MODEL_ID, maxTokens: 512,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    } as unknown as GenerateOptions
    await collect(rateAdapter.stream(options))
    expect(rateFetch).toHaveBeenCalledTimes(2)
    expect((await first.pool.listAccounts()).find(account => account.orgSlug === 'rate.workspace')?.cooldownUntil).toBeGreaterThan(Date.now())

    const second = fixture()
    await second.pool.addAccount(credential('server.workspace', 'server-session-value'))
    await second.pool.addAccount(credential('spare.workspace', 'spare-session-value'))
    const serverFetch = vi.fn(async () => new Response('upstream down', { status: 502 }))
    const serverAdapter = new ComposioAdapter(second.singleStore, second.settings, { fetchFn: serverFetch as unknown as typeof fetch, accountPool: second.pool })
    await expect(collect(serverAdapter.stream(options))).rejects.toMatchObject({ code: 'SERVER' })
    expect(serverFetch).toHaveBeenCalledTimes(1)
  })
})
