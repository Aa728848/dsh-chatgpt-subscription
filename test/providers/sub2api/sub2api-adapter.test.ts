import { beforeEach, describe, expect, it } from 'vitest'
import { Sub2ApiAdapter, classifySub2ApiResponse } from '../../../src/host/providers/sub2api/adapter.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import type { Sub2ApiSettingsStore } from '../../../src/host/providers/sub2api/token-store.ts'
import { resetSub2ApiCacheStats, readSub2ApiCacheStats } from '../../../src/host/providers/sub2api/cache-stats.ts'
import { REASONING_SEED_EXCHANGES } from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import { BASE_URL, credentials, jsonResponse, memoryBackend, modelEntry, settings, requestBodyText, sse } from './helpers.ts'

function catalog(entries: Sub2ApiModelEntry[] = [modelEntry()]): Sub2ApiCatalogManager {
  return {
    restore: async () => entries,
    refresh: async () => entries,
    warm: async () => entries,
    snapshot: () => ({ entries, fetchedAt: 1, scope: 'acc_1' }),
    startRefresh: () => undefined,
    startWarm: () => undefined,
    dto: () => ({ state: 'ready', fetchedAt: 1, error: null, count: entries.length }),
  } as unknown as Sub2ApiCatalogManager
}

function store(value = settings()): Sub2ApiSettingsStore {
  return { read: async () => value } as unknown as Sub2ApiSettingsStore
}

function request(model = 'claude-sonnet-5', sessionId = 'session-1'): never {
  return { provider: 'sub2api', model, sessionId, messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK' }] }] } as never
}
async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
const SEED_ENTRY = modelEntry({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', vendor: 'deepseek', protocol: 'chat' })
const SEED_TOOLS = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }]
const SEED_SELECTION = { targets: [{ provider: 'sub2api', model: 'deepseek-v4.1-flash' }] }
function seedTurn(sessionId = 'seed-session', reasoningEffort = 'max'): never {
  return { provider: 'sub2api', model: 'deepseek-v4.1-flash', sessionId, reasoningEffort, tools: SEED_TOOLS, messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix the test.' }] }] } as never
}

describe('Sub2ApiAdapter', () => {
  beforeEach(() => resetSub2ApiCacheStats())

  it('streams through the account deployment and records split cache usage', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credentials(), '主力账号')
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>,
      })
      return sse([
        JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 1 } } }),
      ])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog(), { accountPool: pool, fetchFn })
    const call = await adapter.prepareCall('sub2api', 'claude-sonnet-5')
    const chunks = await collect(call.stream(request()))
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(BASE_URL + '/v1/chat/completions')
    expect(calls[0]?.headers.authorization).toBe('Bearer sk_test')
    expect(calls[0]?.body).toMatchObject({ model: 'claude-sonnet-5', stream: true, stream_options: { include_usage: true } })
    expect(chunks.some(chunk => (chunk as { type?: string }).type === 'finish')).toBe(true)
    expect(readSub2ApiCacheStats()).toMatchObject({ requests: 1, inputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 1, outputTokens: 2 })
  })

  it('injects selected seed reasoning only on the Chat wire', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credentials(), '主力账号')
    const bodies: Array<{ messages: Array<{ role?: string; reasoning_content?: unknown }> }> = []
    const fetchFn: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(requestBodyText(init?.body)) as { messages: Array<{ role?: string; reasoning_content?: unknown }> })
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([SEED_ENTRY]), {
      accountPool: pool, fetchFn,
      reasoningSeed: { selection: () => SEED_SELECTION },
    })
    await collect(adapter.stream(seedTurn()))
    const assistants = bodies[0]!.messages.filter(message => message.role === 'assistant')
    expect(assistants.map(message => message.reasoning_content)).toEqual(
      REASONING_SEED_EXCHANGES.slice(0, 5).map(exchange => exchange.reasoning),
    )
    await collect(adapter.stream(seedTurn('seed-high', 'high')))
    const highAssistants = bodies[1]!.messages.filter(message => message.role === 'assistant')
    expect(highAssistants.map(message => message.reasoning_content)).toEqual(
      REASONING_SEED_EXCHANGES.slice(0, 5).map(exchange => exchange.reasoning),
    )
    expect(JSON.stringify(bodies[1])).toContain('Practice round 1')
  })

  it('leaves a forced non-Chat protocol untouched', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'messages' }, '消息协议账号')
    const bodies: unknown[] = []
    const fetchFn: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(requestBodyText(init?.body)) as unknown)
      return sse([
        JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1 } } }),
        JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }),
        JSON.stringify({ type: 'content_block_stop', index: 0 }),
        JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
        JSON.stringify({ type: 'message_stop' }),
      ])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([SEED_ENTRY]), {
      accountPool: pool, fetchFn,
      reasoningSeed: { selection: () => SEED_SELECTION },
    })
    await collect(adapter.stream(seedTurn('seed-messages')))
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0])).not.toContain('Practice round 1')
  })

  it('injects the seed after a native protocol falls back to Chat in auto mode', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'auto' }, '回退协议账号')
    const entry = modelEntry({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', vendor: 'deepseek', protocol: 'responses' })
    const bodies: Array<{ messages: Array<{ role?: string; reasoning_content?: unknown }> }> = []
    let calls = 0
    const fetchFn: typeof fetch = async (_input, init) => {
      calls += 1
      bodies.push(JSON.parse(requestBodyText(init?.body)) as { messages: Array<{ role?: string; reasoning_content?: unknown }> })
      if (calls === 1) return jsonResponse({ error: { message: 'unsupported endpoint' } }, 404)
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), {
      accountPool: pool, fetchFn,
      reasoningSeed: { selection: () => SEED_SELECTION },
    })
    await collect(adapter.stream(seedTurn('seed-fallback')))
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[0])).not.toContain('Practice round 1')
    const assistants = bodies[1]!.messages.filter(message => message.role === 'assistant')
    expect(assistants.map(message => message.reasoning_content)).toEqual(
      REASONING_SEED_EXCHANGES.slice(0, 5).map(exchange => exchange.reasoning),
    )
  })
  it('exposes the configured default effort in resolved model metadata', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credentials(), '主力账号')
    const entry = modelEntry({ id: 'gpt-6.3-astra', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' })
    const adapter = new Sub2ApiAdapter(pool, store(settings({ defaultReasoningEffort: 'high' })), catalog([entry]), { accountPool: pool, fetchFn: async () => { throw new Error('unused') } })
    const resolved = await adapter.resolveModel('sub2api', 'gpt-6.3-astra')
    expect(resolved.reasoning?.defaultEffort).toBe('high')
    expect(resolved.context?.contextWindow).toBe(500_000)
    expect(resolved.defaultMaxTokens).toBe(32_000)
  })

  it('keeps one session on the account that warmed its prefix', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credentials('sk_first'), '第一个')
    await pool.addAccount(credentials('sk_second'), '第二个')
    const keys: string[] = []
    const fetchFn: typeof fetch = async (_input, init) => {
      keys.push((init?.headers as Record<string, string>).authorization)
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog(), { accountPool: pool, fetchFn })
    await collect((await adapter.prepareCall('sub2api', 'claude-sonnet-5')).stream(request()))
    await collect((await adapter.prepareCall('sub2api', 'claude-sonnet-5')).stream(request()))
    expect(keys).toEqual(['Bearer sk_first', 'Bearer sk_first'])
  })

  it('skips an account whose catalog lacks the requested model', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    const first = await pool.addAccount(credentials('sk_first'), '第一个')
    const second = await pool.addAccount(credentials('sk_second'), '第二个')
    await pool.setPrimary(second.id)
    const entries = new Map([[first.id, [modelEntry()]], [second.id, []]])
    let current: Sub2ApiModelEntry[] = []
    const perAccountCatalog = {
      restore: async (accountId: string) => { current = entries.get(accountId) ?? []; return current },
      refresh: async (target: { accountId: string }) => { current = entries.get(target.accountId) ?? []; return current },
      warm: async (target: { accountId: string }) => { current = entries.get(target.accountId) ?? []; return current },
      snapshot: () => ({ entries: current, fetchedAt: 1, scope: 'per-account' }),
      startRefresh: () => undefined,
      startWarm: () => undefined,
      dto: () => ({ state: 'ready' as const, fetchedAt: 1, error: null, count: current.length }),
    } as unknown as Sub2ApiCatalogManager
    const keys: string[] = []
    const fetchFn: typeof fetch = async (_input, init) => {
      keys.push((init?.headers as Record<string, string>).authorization)
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), perAccountCatalog, { accountPool: pool, fetchFn })
    await collect(adapter.stream(request()))
    expect(keys).toEqual(['Bearer sk_first'])
  })

  it('keeps the cached prefix stable across two turns and counts both reads', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credentials(), '主力账号')
    const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = []
    const fetchFn: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(requestBodyText(init?.body)) as { messages: Array<{ role: string; content: unknown }> })
      return sse([
        JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4 } } }),
      ])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog(), { accountPool: pool, fetchFn })
    const first = { provider: 'sub2api', model: 'claude-sonnet-5', sessionId: 'session-1', system: 'stable system', messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
    ] } as never
    const second = { provider: 'sub2api', model: 'claude-sonnet-5', sessionId: 'session-1', system: 'stable system', messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ] } as never
    await collect((await adapter.prepareCall('sub2api', 'claude-sonnet-5')).stream(first))
    await collect((await adapter.prepareCall('sub2api', 'claude-sonnet-5')).stream(second))
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.messages[0]).toEqual({ role: 'system', content: 'stable system' })
    expect(bodies[1]?.messages[0]).toEqual(bodies[0]?.messages[0])
    expect(bodies[1]?.messages[1]).toEqual(bodies[0]?.messages[1])
    expect(readSub2ApiCacheStats()).toMatchObject({ requests: 2, cacheReadTokens: 8 })
  })

  it('rotates to another key after 401 or 429 before any output', async () => {
    for (const status of [401, 429]) {
      const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
      await pool.addAccount(credentials('sk_bad_' + status), '失效账号')
      await pool.addAccount(credentials('sk_good_' + status), '健康账号')
      const keys: string[] = []
      const fetchFn: typeof fetch = async (_input, init) => {
        keys.push((init?.headers as Record<string, string>).authorization)
        if (keys.length === 1) return jsonResponse({ error: { message: 'rejected' } }, status)
        return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })])
      }
      const adapter = new Sub2ApiAdapter(pool, store(), catalog(), { accountPool: pool, fetchFn })
      const chunks = await collect((await adapter.prepareCall('sub2api', 'claude-sonnet-5')).stream(request('claude-sonnet-5', 'session-' + status)))
      expect(keys[0]).toBe('Bearer sk_bad_' + status)
      expect(keys[1]).toBe('Bearer sk_good_' + status)
      expect(chunks.some(chunk => (chunk as { type?: string }).type === 'finish')).toBe(true)
      const accounts = (await pool.read()).accounts
      const bad = accounts.find(account => account.credentials.apiKey === 'sk_bad_' + status)!
      if (status === 401) expect(bad.authStatus).toBe('invalid')
      else expect(bad.cooldownUntil).toBeGreaterThan(Date.now())
    }
  })

  it('classifies and redacts upstream refusals', async () => {
    const auth = await classifySub2ApiResponse(new Response(JSON.stringify({ error: { message: 'bad sk_secret' } }), { status: 401 }), 'sk_secret')
    expect(auth.code).toBe('AUTH')
    expect(auth.message).not.toContain('sk_secret')
    const rate = await classifySub2ApiResponse(new Response('slow down', { status: 429 }))
    expect(rate.code).toBe('RATE_LIMIT')
    const server = await classifySub2ApiResponse(new Response('boom', { status: 503 }))
    expect(server.code).toBe('SERVER_ERROR')
  })
})
