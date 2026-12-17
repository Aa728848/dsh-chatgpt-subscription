import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { OpenCodeGoAdapter } from '../../../src/host/providers/opencode-go/adapter.ts'
import { OpenCodeGoAccountPool } from '../../../src/host/providers/opencode-go/account-pool.ts'
import type { OpenCodeGoCatalogManager } from '../../../src/host/providers/opencode-go/model-catalog.ts'
import type { OpenCodeGoSettingsStore } from '../../../src/host/providers/opencode-go/token-store.ts'
import { credential, memoryBackend, modelEntry, settings, sse, jsonResponse } from './helpers.ts'

function catalog(): OpenCodeGoCatalogManager { const entries = [modelEntry()]; return { warm: async () => entries, snapshot: () => ({ entries }) } as unknown as OpenCodeGoCatalogManager }
function store(): OpenCodeGoSettingsStore { return { read: async () => settings() } as unknown as OpenCodeGoSettingsStore }
function options() { return { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 'session-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK' }] }] } as never }
async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> { const chunks: unknown[] = []; for await (const chunk of stream) chunks.push(chunk); return chunks }

describe('OpenCodeGoAdapter', () => {
  it('sends the same stable session id across turns and streams the answer', async () => {
    const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credential(), '主账号')
    const sessions: string[] = []
    const fetchFn: typeof fetch = async (_url, init) => {
      sessions.push((init?.headers as Record<string, string>)['x-opencode-session'])
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' } }] }), JSON.stringify({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 1, opencode: { billing_source: 'go-plus', allowance: 0.5 } } })])
    }
    const adapter = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool, fetchFn })
    const first = await adapter.prepareCall('opencode-go', 'deepseek-v4.1-flash')
    await collect(first.stream(options()))
    const second = await adapter.prepareCall('opencode-go', 'deepseek-v4.1-flash')
    const chunks = await collect(second.stream(options()))
    expect(sessions).toHaveLength(2)
    expect(sessions[0]).toBe(sessions[1])
    expect(sessions[0]).toMatch(/^ses_dsh_/)
    expect(chunks.some(chunk => (chunk as { type?: string }).type === 'finish')).toBe(true)
    const stored = (await pool.read()).accounts[0]!
    expect(stored.allowanceSinceQuota).toBe(1)
    expect(stored.allowanceCosts?.['deepseek-v4.1-flash']).toMatchObject({ averageAmount: 0.5, uses: 2 })
    expect(stored.planName).toBe('Go Plus')
  })

  it('treats an unreadable pool as unconfigured instead of throwing', async () => {
    const backend = { async load() { throw new Error('unreadable') }, async save() { throw new Error('unreadable') }, async clear() {} }
    const pool = new OpenCodeGoAccountPool({ backend })
    const adapter = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool })
    await expect(adapter.listModels()).resolves.toEqual([])
  })

  it('marks a rejected key as auth failed', async () => {
    const backend = memoryBackend()
    const pool = new OpenCodeGoAccountPool({ backend })
    const account = await pool.addAccount(credential(), '主账号')
    const adapter = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool, fetchFn: async () => jsonResponse({ error: { message: 'bad key' } }, 401) })
    const call = await adapter.prepareCall('opencode-go', 'deepseek-v4.1-flash')
    await expect(collect(call.stream(options()))).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' })
    expect((await pool.read()).accounts[0]?.authStatus).toBe('expired')
    expect((await pool.read()).accounts[0]?.id).toBe(account.id)
  })

  it('rotates to a healthy account when an earlier key is rejected', async () => {
    const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credential('oc_sk_revoked'), '失效账号')
    await pool.addAccount(credential('oc_sk_healthy'), '健康账号')
    const keys: string[] = []
    const fetchFn: typeof fetch = async (_url, init) => {
      const authorization = (init?.headers as Record<string, string>).authorization
      keys.push(authorization)
      if (keys.length === 1) return jsonResponse({ error: { message: 'revoked' } }, 401)
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })])
    }
    const adapter = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool, fetchFn })
    const call = await adapter.prepareCall('opencode-go', 'deepseek-v4.1-flash')
    const chunks = await collect(call.stream(options()))
    expect(keys).toEqual(['Bearer oc_sk_revoked', 'Bearer oc_sk_healthy'])
    expect(chunks.some(chunk => (chunk as { type?: string; text?: string }).type === 'text-delta' && (chunk as { text?: string }).text === 'OK')).toBe(true)
  })

  it('orders static bootstrap messages and honors the cache-policy override', async () => {
    const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credential(), '主账号')
    const bodies: Array<{ messages: Array<{ content: unknown }> }> = []
    const fetchFn: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as { messages: Array<{ content: unknown }> })
      return sse([])
    }
    const request = {
      provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 'session-1',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'do the task' }] },
        { role: 'user', content: [{ type: 'text', text: '<system-reminder>workspace</system-reminder>' }], source: { kind: 'agent-instructions' } },
      ],
    } as never
    const ordered = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool, fetchFn })
    await collect((await ordered.prepareCall('opencode-go', 'deepseek-v4.1-flash')).stream(request))
    expect(bodies[0]?.messages.map(message => message.content)).toEqual(['<system-reminder>workspace</system-reminder>', 'do the task'])

    const disabled = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool, fetchFn, promptCache: { staticPrefix: false } })
    await collect((await disabled.prepareCall('opencode-go', 'deepseek-v4.1-flash')).stream(request))
    expect(bodies[1]?.messages.map(message => message.content)).toEqual(['do the task', '<system-reminder>workspace</system-reminder>'])
  })

  it('rotates to the next account on 429 before any output', async () => {
    const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credential('oc_sk_first'), '第一个')
    await pool.addAccount(credential('oc_sk_second'), '第二个')
    const keys: string[] = []
    const fetchFn: typeof fetch = async (_url, init) => {
      const authorization = (init?.headers as Record<string, string>).authorization
      keys.push(authorization)
      if (keys.length === 1) return jsonResponse({ error: { message: 'limited' } }, 429)
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })])
    }
    const adapter = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool, fetchFn })
    const call = await adapter.prepareCall('opencode-go', 'deepseek-v4.1-flash')
    const chunks = await collect(call.stream(options()))
    expect(keys).toEqual(['Bearer oc_sk_first', 'Bearer oc_sk_second'])
    expect(chunks.some(chunk => (chunk as { type?: string; text?: string }).type === 'text-delta' && (chunk as { text?: string }).text === 'OK')).toBe(true)
  })

  it('leaves the pool alone when a 429 reports a shared upstream overload', async () => {
    const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credential('oc_sk_first'), '第一个')
    await pool.addAccount(credential('oc_sk_second'), '第二个')
    let requests = 0
    const fetchFn: typeof fetch = async () => {
      requests += 1
      return jsonResponse({ error: { type: 'server_error', message: 'The inference service is overloaded. Please try again later.' } }, 429)
    }
    const adapter = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool, fetchFn })
    const call = await adapter.prepareCall('opencode-go', 'deepseek-v4.1-flash')
    await expect(collect(call.stream(options()))).rejects.toMatchObject({ code: 'SERVER' })
    expect(requests).toBe(1)
    expect((await pool.read()).accounts.every((account) => account.cooldownUntil === undefined)).toBe(true)
  })

  it('gzip-compresses large hosted model requests', async () => {
    const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credential(), '主账号')
    let sent: RequestInit | undefined
    const fetchFn: typeof fetch = async (_url, init) => {
      sent = init
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' } }] }), JSON.stringify({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } })])
    }
    const adapter = new OpenCodeGoAdapter(store(), catalog(), { accountPool: pool, fetchFn })
    const text = Array.from({ length: 500 }, (_, i) => '条目 ' + i + ': 工具结果与缓存前缀 ' + Math.imul(i, 2654435761)).join('\n')
    const chunks = await collect((await adapter.prepareCall('opencode-go', 'deepseek-v4.1-flash')).stream({ ...(options() as unknown as Record<string, unknown>), messages: [{ role: 'user', content: [{ type: 'text', text }] }] } as never))
    expect(chunks.some(chunk => (chunk as { type?: string }).type === 'finish')).toBe(true)
    expect(sent).toBeDefined()
    expect(new Headers(sent!.headers).get('content-encoding')).toBe('gzip')
    expect(sent!.body).toBeInstanceOf(Uint8Array)
    const wire = gunzipSync(sent!.body as Uint8Array).toString('utf8')
    expect(wire).toContain(JSON.stringify(text))
  })
})
