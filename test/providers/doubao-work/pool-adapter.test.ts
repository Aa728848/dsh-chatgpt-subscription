/** Offline pool, failover, cooldown and dual-account isolation tests for Doubao Work. */
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DoubaoWorkAdapter } from '../../../src/host/providers/doubao-work/adapter.ts'
import {
  DoubaoWorkAccountPool,
  parseDoubaoWorkPoolData,
  type DoubaoWorkPoolAccount,
} from '../../../src/host/providers/doubao-work/account-pool.ts'
import {
  clearDoubaoWorkQuotaCache,
  getCachedDoubaoWorkQuota,
  parseDoubaoWorkQuota,
  rememberDoubaoWorkQuota,
} from '../../../src/host/providers/doubao-work/quota.ts'
import { DOUBAO_WORK_FALLBACK_MODELS, resolveDoubaoWorkModel } from '../../../src/host/providers/doubao-work/model-catalog.ts'
import {
  DoubaoWorkCredentialStore,
  type DoubaoWorkCredentialDocument,
} from '../../../src/host/providers/doubao-work/token-store.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'

class MemoryBackend<T> implements CredentialStore<T> {
  value: T | null = null
  async load(): Promise<T | null> { return this.value === null ? null : structuredClone(this.value) }
  async save(value: T): Promise<void> { this.value = structuredClone(value) }
  async clear(): Promise<void> { this.value = null }
}

let sequence = 0
let clock = 1_000_000

function setup(accounts: Array<{ cookie: string; alias: string }> = [
  { cookie: 'sessionid=synthetic-account-a-session', alias: 'Synthetic A' },
  { cookie: 'sessionid=synthetic-account-b-session', alias: 'Synthetic B' },
]) {
  sequence += 1
  const credentialBackend = new MemoryBackend<DoubaoWorkCredentialDocument>()
  const poolBackend = new MemoryBackend<PoolData<DoubaoWorkPoolAccount>>()
  const store = new DoubaoWorkCredentialStore(`/virtual/doubao-work/${sequence}/credentials.json`, credentialBackend)
  const pool = new DoubaoWorkAccountPool({
    store,
    filePath: `/virtual/doubao-work/${sequence}/pool.json`,
    backend: poolBackend,
  })
  const ready = (async () => {
    const added = await store.addMany(accounts)
    await pool.ensureSynced()
    return { store, pool, added }
  })()
  return { store, pool, added: ready }
}

async function readyPool(accounts?: Array<{ cookie: string; alias: string }>) {
  const fixture = setup(accounts)
  const { added } = await fixture.added
  return { ...fixture, accounts: added }
}

function settings(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    enabledModelIds: null as string[] | null,
    contextWindowOverrides: {} as Record<string, number>,
    defaultReasoningEffort: null as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null,
    ...overrides,
  }
}

function generate(model = 'deepseek-v4-1-flash', overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic hello' }] }],
    ...overrides,
  } as unknown as GenerateOptions
}

function streamResponse(text = 'served', remoteConversation = 'remote-1'): Response {
  const frames = [
    ['SSE_ACK', { ack_client_meta: { conversation_id: remoteConversation } }],
    ['STREAM_CHUNK', {
      message_id: 'message-1',
      patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: [{
        block_id: 'text-1', block_type: 10_000, parent_id: '', content: { text_block: { text } },
      }] } }],
    }],
    ['SSE_REPLY_END', { end_type: 3 }],
  ]
  return new Response(frames.map(([event, data]) => `event: ${String(event)}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

afterEach(() => {
  vi.restoreAllMocks()
  clearDoubaoWorkQuotaCache()
  vi.unstubAllGlobals()
})

describe('Doubao Work encrypted account pool', () => {
  it('mirrors the credential store by immutable id and keeps Cookie material out of every summary', async () => {
    const { store, pool } = await readyPool()
    const before = await pool.poolStatus()
    expect(before.accounts).toHaveLength(2)
    expect(before.accounts.every(account => account.source === 'cookie')).toBe(true)
    expect(before.accounts.map(account => account.alias)).toEqual(['Synthetic A', 'Synthetic B'])
    const exposed = JSON.stringify(before)
    expect(exposed).not.toContain('synthetic-account-a-session')
    expect(exposed).not.toContain('synthetic-account-b-session')
    expect(exposed).not.toContain('deviceId')
    expect(exposed).not.toContain('webId')
    expect(exposed).not.toContain('credentials')
    expect(store.path()).not.toContain('synthetic-account-a-session')

    const accounts = await store.list()
    const rotated = await store.update(accounts[0]!.id, { cookie: 'sessionid=synthetic-rotated-session', alias: 'Rotated alias' })
    await pool.ensureSynced()
    const after = await pool.read()
    const mirrored = after.accounts.find(account => account.id === rotated.id)!
    expect(mirrored.alias).toBe('Rotated alias')
    expect(mirrored.credentials.cookie).toBe('sessionid=synthetic-rotated-session')
    expect(await pool.removeAccount(accounts[1]!.id)).toBe(true)
    expect((await store.list()).map(account => account.id)).toEqual([rotated.id])
    expect((await pool.poolStatus()).accounts.map(account => account.id)).toEqual([rotated.id])
  })

  it('keeps quota and routing health across a rename, but clears them on Cookie replacement and removal', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const { store, pool, accounts } = await readyPool()
    const [first, second] = accounts as [typeof accounts[number], typeof accounts[number]]
    const quota = parseDoubaoWorkQuota({
      window_limit_section: { window_limit_groups: [{ window_limits: [
        { used_percent: 25, used_amount: 25, total_amount: 100 },
      ] }] },
    }, clock)
    rememberDoubaoWorkQuota(first.id, quota, clock)
    await pool.markCooldown(first.id, 60_000, 'synthetic pool cooldown')
    await pool.markAuthFailed(first.id, 'synthetic expired Cookie')

    await store.update(first.id, { alias: 'Renamed account' })
    await pool.ensureSynced()
    let summary = (await pool.poolStatus()).accounts.find(account => account.id === first.id)!
    expect(summary).toMatchObject({
      alias: 'Renamed account', cooldownReason: 'synthetic pool cooldown',
      authStatus: 'expired', authFailedReason: 'synthetic expired Cookie',
    })
    expect(summary.cooldownUntil).toBeDefined()
    expect(getCachedDoubaoWorkQuota(first.id, clock)).toBe(quota)

    await store.update(first.id, { cookie: 'sessionid=synthetic-pool-rotated' })
    await pool.ensureSynced()
    summary = (await pool.poolStatus()).accounts.find(account => account.id === first.id)!
    expect(summary.alias).toBe('Renamed account')
    expect(summary.cooldownUntil).toBeUndefined()
    expect(summary.authStatus).toBeUndefined()
    expect(getCachedDoubaoWorkQuota(first.id, clock)).toBeUndefined()

    rememberDoubaoWorkQuota(second.id, quota, clock)
    expect(await pool.removeAccount(second.id)).toBe(true)
    expect(getCachedDoubaoWorkQuota(second.id, clock)).toBeUndefined()
  })

  it('ignores health from a lease whose Cookie was replaced while the request was in flight', async () => {
    const { store, pool, accounts } = await readyPool()
    const lease = await pool.acquireLease()
    expect(lease.accountId).toBe(accounts[0]!.id)

    await store.update(lease.accountId, { cookie: 'sessionid=synthetic-replacement-session' })
    await lease.markAuthFailed('old Cookie rejected')
    await lease.markCooldown(60_000, 'old Cookie rate limited')
    lease.release()

    const summary = (await pool.poolStatus()).accounts.find(account => account.id === lease.accountId)!
    expect(summary.authStatus).toBeUndefined()
    expect(summary.cooldownUntil).toBeUndefined()
  })

  it('parses the pool document while preserving cooldown and auth-disable state', () => {
    const parsed = parseDoubaoWorkPoolData({
      version: 1, rotationStrategy: 'round-robin', activeAccountId: 'a2',
      accounts: [
        {
          id: 'a1', alias: 'Cooling', isPrimary: true, addedAt: 1, cooldownUntil: 999, cooldownReason: 'synthetic limit',
          credentials: { id: 'a1', alias: 'Cooling', cookie: 'sessionid=synthetic-a1', deviceId: 'device-a1', webId: 'web-a1',
            uid: null, nickname: null, createdAt: 1, updatedAt: 2 },
        },
        {
          id: 'a2', alias: 'Expired', addedAt: 2, authStatus: 'expired', authFailedReason: 'Cookie expired',
          credentials: { id: 'a2', alias: 'Expired', cookie: 'sessionid=synthetic-a2', deviceId: 'device-a2', webId: 'web-a2',
            uid: null, nickname: null, createdAt: 2, updatedAt: 3 },
        },
      ],
    })
    expect(parsed.rotationStrategy).toBe('round-robin')
    expect(parsed.activeAccountId).toBe('a2')
    expect(parsed.accounts[0]).toMatchObject({ cooldownUntil: 999, cooldownReason: 'synthetic limit' })
    expect(parsed.accounts[1]).toMatchObject({ authStatus: 'expired', authFailedReason: 'Cookie expired' })
    expect(() => parseDoubaoWorkPoolData({ accounts: [{ id: 'a', credentials: {} }] })).toThrow()
  })

  it('leases distinct accounts, waits for a released lease, and cancels a waiter on abort', async () => {
    const { pool } = await readyPool()
    const first = await pool.acquireLease()
    const second = await pool.acquireLease()
    expect(new Set([first.accountId, second.accountId]).size).toBe(2)
    expect(first.active).toBe(true)
    expect(second.active).toBe(true)
    expect(first.credentials.cookie).not.toBe(second.credentials.cookie)

    const controller = new AbortController()
    const waiting = pool.acquireLease({ signal: controller.signal })
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'ABORTED' })
    expect(first.active).toBe(true)
    expect(second.active).toBe(true)

    first.release()
    expect(first.active).toBe(false)
    const reacquired = await pool.acquireLease()
    expect(reacquired.accountId).toBe(first.accountId)
    reacquired.release()
    second.release()
    await expect(pool.acquireLease({ excludeIds: new Set([first.accountId]) }))
      .resolves.toMatchObject({ accountId: second.accountId })
  })

  it('rotates round-robin by least-recent use and isolates cooldown/auth-disable states', async () => {
    clock = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const { pool, accounts } = await readyPool()
    const [accountA, accountB] = accounts as [typeof accounts[number], typeof accounts[number]]
    await pool.setStrategy('round-robin')

    const one = await pool.acquireLease()
    expect(one.accountId).toBe(accountA.id)
    one.release()
    clock += 1_000
    const two = await pool.acquireLease()
    expect(two.accountId).toBe(accountB.id)
    two.release()
    clock += 1_000
    const three = await pool.acquireLease()
    expect(three.accountId).toBe(accountA.id)
    three.release()

    await pool.setStrategy('sequential')
    const limited = await pool.acquireLease()
    expect(limited.accountId).toBe(accountA.id)
    await limited.markCooldown(120_000, 'synthetic rate limit')
    limited.release()
    const afterCooldown = await pool.poolStatus()
    expect(afterCooldown.accounts.find(account => account.id === accountA.id)).toMatchObject({
      cooldownReason: 'synthetic rate limit',
    })
    expect(afterCooldown.accounts.find(account => account.id === accountA.id)!.cooldownUntil).toBeGreaterThan(clock)
    const fallback = await pool.acquireLease()
    expect(fallback.accountId).toBe(accountB.id)
    await fallback.markAuthFailed('synthetic Cookie expired')
    fallback.release()
    const disabled = await pool.poolStatus()
    expect(disabled.accounts.find(account => account.id === accountB.id)).toMatchObject({
      authStatus: 'expired', authFailedReason: 'synthetic Cookie expired',
    })
    await pool.clearCooldown(accountA.id)
    const recovered = await pool.acquireLease()
    expect(recovered.accountId).toBe(accountA.id)
    recovered.release()
    await pool.markAuthFailed(accountA.id, 'synthetic Cookie expired')
    await pool.clearAuthFailed(accountB.id)
    const other = await pool.acquireLease()
    expect(other.accountId).toBe(accountB.id)
    other.release()
    await pool.markAuthFailed(accountB.id, 'synthetic Cookie expired')
    await expect(pool.acquireLease()).rejects.toMatchObject({ code: 'AUTH' })
  })
})

describe('Doubao Work adapter failover', () => {
  it('rotates pre-stream only for an AUTH refusal, marks that account and sends a fresh conversation to the other Cookie', async () => {
    const { pool, accounts } = await readyPool()
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      calls.push({ url: String(input), headers, body: JSON.parse(String(init?.body)) })
      if (calls.length === 1) return Response.json({ code: 710012001, message: 'synthetic refusal' })
      return streamResponse('served by ' + calls.length, 'remote-' + calls.length)
    }) as unknown as typeof fetch
    const adapter = new DoubaoWorkAdapter({
      pool, fetchFn, readSettings: async () => settings(), readCatalog: async () => DOUBAO_WORK_FALLBACK_MODELS,
    })

    const chunks = await drain(adapter.stream(generate()))
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('served by 2')
    expect(calls).toHaveLength(2)
    expect(calls[0]!.headers.Cookie).toContain('synthetic-account-a-session')
    expect(calls[1]!.headers.Cookie).toContain('synthetic-account-b-session')
    expect(calls[0]!.headers.Cookie).not.toContain('synthetic-account-b-session')
    expect(calls[1]!.headers.Cookie).not.toContain('synthetic-account-a-session')
    for (const call of calls) {
      expect(call.body.client_meta).toMatchObject({ conversation_id: '', last_section_id: '', last_message_index: 0 })
      expect(call.body.client_meta.local_conversation_id).toMatch(/^local_[0-9a-f]{32}$/)
      expect(call.body.client_meta.local_conversation_id).not.toContain('remote-')
    }
    expect(calls[0]!.body.client_meta.local_conversation_id).not.toBe(calls[1]!.body.client_meta.local_conversation_id)
    expect((await pool.poolStatus()).accounts.find(account => account.id === accounts[0]!.id)).toMatchObject({
      authStatus: 'expired',
    })

    const second = await drain(adapter.stream(generate()))
    expect(second.some(chunk => chunk.type === 'text-delta')).toBe(true)
    expect(calls).toHaveLength(3)
    expect(calls[2]!.headers.Cookie).toContain('synthetic-account-b-session')
    expect(calls[2]!.body.client_meta.local_conversation_id).not.toBe(calls[1]!.body.client_meta.local_conversation_id)
    expect(calls[2]!.body.client_meta.conversation_id).toBe('')
  })

  it.each([
    {
      name: 'a numeric Retry-After header',
      limited: () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }),
      expectedCooldownMs: 120_000,
    },
    {
      name: 'the structured providerRetryAfterMs envelope',
      limited: () => Response.json({ error: { failure: { providerRetryAfterMs: 12_345 } } }, { status: 429 }),
      expectedCooldownMs: 12_345,
    },
    {
      name: 'the body millisecond delay over a conflicting Retry-After header',
      limited: () => Response.json(
        { error: { failure: { providerRetryAfterMs: 12_345 } } },
        { status: 429, headers: { 'retry-after': '120' } },
      ),
      expectedCooldownMs: 12_345,
    },
    {
      name: 'an explicit zero body delay over a conflicting Retry-After header',
      limited: () => Response.json(
        { error: { failure: { providerRetryAfterMs: 0 } } },
        { status: 429, headers: { 'retry-after': '120' } },
      ),
      expectedCooldownMs: 10_000,
    },
    {
      name: 'an explicit zero Retry-After header',
      limited: () => new Response('{}', { status: 429, headers: { 'retry-after': '0' } }),
      expectedCooldownMs: 10_000,
    },
  ])('cools a rate-limited account by the reported delay from $name and fails over before a stream is opened', async ({ limited, expectedCooldownMs }) => {
    clock = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const { pool, accounts } = await readyPool()
    let calls = 0
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1
      if (calls === 1) return limited()
      expect((init?.headers as Record<string, string>).Cookie).toContain('synthetic-account-b-session')
      return streamResponse('served after cooldown')
    }) as unknown as typeof fetch
    const adapter = new DoubaoWorkAdapter({
      pool, fetchFn, readSettings: async () => settings(), readCatalog: async () => DOUBAO_WORK_FALLBACK_MODELS,
    })
    const chunks = await drain(adapter.stream(generate()))
    expect(chunks.some(chunk => chunk.type === 'text-delta')).toBe(true)
    expect(calls).toBe(2)
    const summary = (await pool.poolStatus()).accounts.find(account => account.id === accounts[0]!.id)!
    expect(summary.cooldownReason).toBe('豆包工作频率限制')
    expect(summary.cooldownUntil).toBe(clock + expectedCooldownMs)
  })

  it('does not rotate on a pre-stream 500 or after the SSE response has been accepted', async () => {
    const { pool, accounts } = await readyPool()
    let calls = 0
    const fetchFn = (async () => {
      calls += 1
      if (calls === 1) return new Response('{}', { status: 500 })
      return new Response([
        'event: STREAM_CHUNK',
        'data: {"message_id":"m","patch_op":[{"patch_object":1,"patch_type":1,"patch_value":{"content_block":[{"block_id":"t","block_type":10000,"parent_id":"","content":{"text_block":{"text":"partial"}}}]}}]}',
        '',
        'event: STREAM_ERROR',
        'data: {"code":710010702,"message":"synthetic failure after output"}',
        '',
      ].join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const adapter = new DoubaoWorkAdapter({
      pool, fetchFn, readSettings: async () => settings(), readCatalog: async () => DOUBAO_WORK_FALLBACK_MODELS,
    })
    await expect(drain(adapter.stream(generate()))).rejects.toMatchObject({ code: 'SERVER' })
    expect(calls).toBe(1)
    let summary = (await pool.poolStatus()).accounts.find(account => account.id === accounts[0]!.id)!
    expect(summary.authStatus).toBeUndefined()
    expect(summary.cooldownUntil).toBeUndefined()

    await expect(drain(adapter.stream(generate()))).rejects.toMatchObject({ code: 'SERVER' })
    expect(calls).toBe(2)
    summary = (await pool.poolStatus()).accounts.find(account => account.id === accounts[0]!.id)!
    expect(summary.authStatus).toBeUndefined()
    expect(summary.cooldownUntil).toBeUndefined()
  })

  it('switches at most once for AUTH or rate-limit refusals even when a third account is available', async () => {
    for (const status of ['AUTH', 'RATE_LIMIT'] as const) {
      const { pool } = await readyPool([
        { cookie: 'sessionid=synthetic-limit-a', alias: 'A' },
        { cookie: 'sessionid=synthetic-limit-b', alias: 'B' },
        { cookie: 'sessionid=synthetic-limit-c', alias: 'C' },
      ])
      const calls: string[] = []
      const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls.push((init?.headers as Record<string, string>).Cookie)
        if (status === 'AUTH') return Response.json({ code: 710012001 })
        return Response.json({}, { status: 429 })
      }) as unknown as typeof fetch
      const adapter = new DoubaoWorkAdapter({
        pool, fetchFn, readSettings: async () => settings(), readCatalog: async () => DOUBAO_WORK_FALLBACK_MODELS,
      })
      await expect(drain(adapter.stream(generate()))).rejects.toMatchObject({ code: status })
      expect(calls).toHaveLength(2)
      expect(calls[0]).not.toBe(calls[1])
    }
  })
})

describe('Doubao Work model listing through the shared adapter shell', () => {
  it('honours enabled, explicit all-off and context/output overrides', async () => {
    const { pool } = await readyPool([{ cookie: 'sessionid=synthetic-model-selection', alias: 'Synthetic' }])
    let configured = settings({ enabledModelIds: ['seed-lite-7b'] })
    const adapter = new DoubaoWorkAdapter({
      pool, fetchFn: (async () => { throw new Error('unexpected network') }) as unknown as typeof fetch,
      readSettings: async () => configured, readCatalog: async () => DOUBAO_WORK_FALLBACK_MODELS,
    })
    const listed = await adapter.listModels('doubao-work')
    expect(listed.map(model => model.id)).toEqual(['seed-lite-7b'])
    expect(listed[0]!.inputModalities).toEqual(['text'])
    await expect(adapter.resolveModel('doubao-work', 'not-a-model')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(drain(adapter.stream(generate('not-a-model')))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    configured = settings({ enabledModelIds: [] })
    expect(await adapter.listModels('doubao-work')).toEqual([])
    configured = settings({ enabled: false })
    expect(await adapter.listModels('doubao-work')).toEqual([])
    configured = settings({ contextWindowOverrides: { 'deepseek-v4-1-flash': 1_000_000 } })
    const resolved = await adapter.resolveModel('doubao-work', 'deepseek-v4-1-flash')
    expect(resolved).toMatchObject({
      id: 'deepseek-v4-1-flash',
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: resolveDoubaoWorkModel('deepseek-v4-1-flash').maxOutputTokens,
    })
    expect(resolved.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    const auto = await adapter.resolveModel('doubao-work', 'auto')
    expect(auto.reasoning).toBeUndefined()
    expect(auto.context).toEqual({ contextWindow: 128_000 })
    expect(auto.inputModalities).toEqual(['text'])
  })

  it('rejects a stale known id when the current catalog no longer lists it', async () => {
    const { pool } = await readyPool([{ cookie: 'sessionid=synthetic-stale-catalog', alias: 'Synthetic' }])
    const adapter = new DoubaoWorkAdapter({
      pool, fetchFn: (async () => { throw new Error('unexpected network') }) as unknown as typeof fetch,
      readSettings: async () => settings(), readCatalog: async () => [],
    })
    await expect(adapter.resolveModel('doubao-work', 'deepseek-v4-1-flash')).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(drain(adapter.stream(generate('deepseek-v4-1-flash')))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  })
})
