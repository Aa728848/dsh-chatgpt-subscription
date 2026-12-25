import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { Sub2ApiAdapter } from '../../../src/host/providers/sub2api/adapter.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import type { Sub2ApiSettingsStore } from '../../../src/host/providers/sub2api/token-store.ts'
import { sub2ApiCredentialFingerprint, sub2ApiEffectiveProtocol } from '../../../src/host/providers/sub2api/token-store.ts'
import { readSub2ApiCacheStats, resetSub2ApiCacheStats } from '../../../src/host/providers/sub2api/cache-stats.ts'
import { noteSub2ApiModelProtocol, noteSub2ApiSessionProtocol, resetSub2ApiRemoteCompaction, sub2ApiRemoteCompactionOwns } from '../../../src/host/providers/sub2api/remote-compaction.ts'
import { BASE_URL, credentials, jsonResponse, memoryBackend, modelEntry, settings, requestBodyText, sse } from './helpers.ts'

function catalog(entries: Sub2ApiModelEntry[]): Sub2ApiCatalogManager {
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

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function nativeCredentials(protocol: 'auto' | 'responses' | 'messages' | 'gemini') {
  return { ...credentials(), protocol }
}

describe('Sub2ApiAdapter native protocols', () => {
  beforeEach(() => {
    resetSub2ApiCacheStats()
    resetSub2ApiRemoteCompaction()
  })

  it('retries a summary rejection once, keeping the same Responses route and cache key for later requests', async () => {
    const entry = modelEntry({ id: 'gpt-5.4', vendor: 'openai', protocol: 'responses', reasoningEfforts: ['high'], defaultReasoningEffort: 'high' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('auto'), 'GPT')
    const requests: Array<{ path: string; reasoning: unknown; key: string }> = []
    const fetchFn: typeof fetch = async (url, init) => {
      const body = JSON.parse(requestBodyText(init?.body))
      requests.push({ path: new URL(String(url)).pathname, reasoning: body.reasoning, key: body.prompt_cache_key })
      if (body.reasoning?.summary) return jsonResponse({ error: { message: 'reasoning.summary is not supported' } }, 400)
      return sse([JSON.stringify({ type: 'response.completed', response: { output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'visible' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'ok' }] },
      ], usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 3 } } })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    const turn = {
      provider: 'sub2api', model: entry.id, sessionId: 'test' as GenerateOptions['sessionId'],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as GenerateOptions
    for (let i = 0; i < 2; ++i) {
      expect(await collect(adapter.stream(turn))).toContainEqual({ type: 'reasoning-delta', index: 0, text: 'visible' })
    }
    const key = requests[0]!.key
    expect(key).toBeTypeOf('string')
    expect(requests).toEqual([
      { path: '/v1/responses', reasoning: { effort: 'high', summary: 'auto' }, key },
      { path: '/v1/responses', reasoning: { effort: 'high' }, key },
      { path: '/v1/responses', reasoning: { effort: 'high' }, key },
    ])
    expect(readSub2ApiCacheStats()).toMatchObject({ requests: 2, inputTokens: 40, cacheReadTokens: 160 })
  })

  it('uses Responses with remote-v2 compaction and replays the scoped checkpoint', async () => {
    const entry = modelEntry({ id: 'gpt-6-astra', name: 'GPT 6 Astra', vendor: 'openai', protocol: 'responses' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('responses'), '原生 GPT')
    const bodies: Array<Record<string, unknown>> = []
    const urls: string[] = []
    const headers: Headers[] = []
    const compaction = { type: 'compaction', id: 'cp-sub2api-1', encrypted_content: 'opaque-checkpoint' }
    const fetchFn: typeof fetch = async (input, init) => {
      urls.push(String(input))
      headers.push(new Headers(init?.headers))
      const body = JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const trigger = Array.isArray(body.input) && body.input.at(-1)?.type === 'compaction_trigger'
      const events = trigger
        ? [
            { type: 'response.output_item.done', item: compaction },
            { type: 'response.completed', response: { output: [] } },
          ]
        : [
            { type: 'response.output_text.delta', delta: 'ok' },
            { type: 'response.completed', response: { output: [], usage: { input_tokens: 10, output_tokens: 1, input_tokens_details: { cached_tokens: 4 } } } },
          ]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    }
    let currentSettings = settings({ contextWindowOverrides: { 'gpt-6-astra': 128 } })
    const adapter = new Sub2ApiAdapter(pool, { read: async () => currentSettings } as Sub2ApiSettingsStore, catalog([entry]), { accountPool: pool, fetchFn })
    const turn = {
      provider: 'sub2api', model: 'gpt-6-astra', sessionId: 'resp-session',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(400) }] }],
    } as unknown as GenerateOptions
    const first = await collect(adapter.stream(turn))
    expect(first.filter(chunk => (chunk as { type?: string }).type === 'text-delta')).toHaveLength(1)
    expect(urls).toEqual([BASE_URL + '/v1/responses', BASE_URL + '/v1/responses'])
    expect(headers[0]?.get('x-codex-beta-features')).toBe('remote_compaction_v2')
    expect(headers[1]?.get('x-codex-beta-features')).toBeNull()
    expect(headers[0]?.get('x-session-affinity')).toBe(bodies[0]?.prompt_cache_key)
    expect((bodies[0]?.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[1]?.input).toContainEqual(compaction)
    expect(bodies[1]?.prompt_cache_key).toBeTypeOf('string')
    const finish = first.find(chunk => (chunk as { type?: string }).type === 'finish') as { replayState?: unknown }
    expect(finish.replayState).toMatchObject({ response: { nativeCompaction: { model: 'gpt-6-astra', scope: sub2ApiCredentialFingerprint(nativeCredentials('responses')), item: compaction } } })
    expect(sub2ApiRemoteCompactionOwns('resp-session', 'gpt-6-astra')).toBe(true)
    currentSettings = settings({ contextWindowOverrides: { 'gpt-6-astra': 1_000_000 } })
    const assistant = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', replayState: finish.replayState } }
    const second = await collect(adapter.stream({ ...turn, messages: [...turn.messages, assistant, { role: 'user', content: [{ type: 'text', text: 'next' }] }] } as never))
    expect(urls).toHaveLength(3)
    expect(bodies[2]?.input).toContainEqual(compaction)
    expect(bodies[2]?.input).not.toContainEqual({ type: 'compaction_trigger' })
    const secondFinish = second.find(chunk => (chunk as { type?: string }).type === 'finish') as { replayState?: unknown }
    expect(secondFinish.replayState).not.toHaveProperty('response.nativeCompaction')
    const secondAssistant = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', replayState: finish.replayState } }
    await collect(adapter.stream({ ...turn, messages: [...turn.messages, assistant, { role: 'user', content: [{ type: 'text', text: 'next' }] }, secondAssistant, { role: 'user', content: [{ type: 'text', text: 'after' }] }] } as never))
    expect(urls).toHaveLength(4)
    expect(bodies[3]?.input).toContainEqual(compaction)
    expect(bodies[3]?.input).toContainEqual({ role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] })
    expect(bodies[3]?.input).toContainEqual({ role: 'user', content: [{ type: 'input_text', text: 'after' }] })
    expect(bodies[3]?.input).not.toContainEqual({ type: 'compaction_trigger' })
    expect(readSub2ApiCacheStats()).toMatchObject({ requests: 3, cacheReadTokens: 12 })
  })

  it('forces native compaction for a DSH compaction transaction below the automatic threshold', async () => {
    const entry = modelEntry({ id: 'gpt-6-astra', vendor: 'openai', protocol: 'responses' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('responses'), '原生 GPT')
    const bodies: Array<Record<string, unknown>> = []
    const compaction = { type: 'compaction', id: 'cp-sub2api-forced', encrypted_content: 'opaque-checkpoint' }
    const fetchFn: typeof fetch = async (_input, init) => {
      const body = JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const trigger = Array.isArray(body.input) && body.input.at(-1)?.type === 'compaction_trigger'
      const events = trigger
        ? [
            { type: 'response.output_item.done', item: compaction },
            { type: 'response.completed', response: { output: [] } },
          ]
        : [
            { type: 'response.output_text.delta', delta: 'summary' },
            { type: 'response.completed', response: { output: [], usage: { input_tokens: 100, output_tokens: 2 } } },
          ]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    }
    const configured = settings({ contextWindowOverrides: { 'gpt-6-astra': 1_000_000 } })
    const adapter = new Sub2ApiAdapter(pool, { read: async () => configured } as Sub2ApiSettingsStore, catalog([entry]), { accountPool: pool, fetchFn })
    const summaryRequest = {
      provider: 'sub2api', model: entry.id, sessionId: 'forced-session', purpose: 'compaction',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
    } as unknown as GenerateOptions
    await collect(adapter.stream(summaryRequest))
    expect(bodies).toHaveLength(2)
    expect((bodies[0]?.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[1]?.input).toContainEqual(compaction)

    vi.stubEnv('DSH_SUB2API_REMOTE_COMPACTION', '0')
    bodies.length = 0
    await collect(adapter.stream(summaryRequest))
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]?.input)).not.toContain('compaction_trigger')
    vi.unstubAllEnvs()
  })

  it('schedules remote compaction from the previous server count', async () => {
    const entry = modelEntry({ id: 'gpt-6-astra', vendor: 'openai', protocol: 'responses' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('responses'), '原生 GPT')
    const bodies: Array<Record<string, unknown>> = []
    const compaction = { type: 'compaction', id: 'cp-sub2api-anchor', encrypted_content: 'opaque-checkpoint' }
    const fetchFn: typeof fetch = async (_input, init) => {
      const body = JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const trigger = Array.isArray(body.input) && body.input.at(-1)?.type === 'compaction_trigger'
      const events = trigger
        ? [
            { type: 'response.output_item.done', item: compaction },
            { type: 'response.completed', response: { output: [] } },
          ]
        : [{ type: 'response.completed', response: { output: [], usage: { input_tokens: 2_000, output_tokens: 3 } } }]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    }
    let currentSettings = settings({ contextWindowOverrides: { 'gpt-6-astra': 1_000_000 } })
    const adapter = new Sub2ApiAdapter(pool, { read: async () => currentSettings } as Sub2ApiSettingsStore, catalog([entry]), { accountPool: pool, fetchFn })
    const turn = {
      provider: 'sub2api', model: entry.id, sessionId: 'anchor-session',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(48_000) }] }],
    } as unknown as GenerateOptions
    const first = await collect(adapter.stream(turn))
    const finish = first.find(chunk => (chunk as { type?: string }).type === 'finish') as any
    expect(finish.replayState.response).toMatchObject({
      provider: 'sub2api', model: entry.id,
      contextAnchor: { inputTokens: 2_000, payloadTokens: expect.any(Number) },
    })

    currentSettings = settings({ contextWindowOverrides: { 'gpt-6-astra': 10_000 } })
    const next = (replayState: unknown): GenerateOptions => ({
      ...turn,
      messages: [
        ...turn.messages,
        { role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'sub2api', model: entry.id, replayState } },
        { role: 'user', content: [{ type: 'text', text: 'next task' }] },
      ],
    }) as unknown as GenerateOptions
    bodies.length = 0
    await collect(adapter.stream(next(finish.replayState)))
    expect(bodies).toHaveLength(1)
    expect(bodies[0]!.input).not.toContainEqual({ type: 'compaction_trigger' })

    const { contextAnchor: _dropped, ...withoutAnchor } = finish.replayState.response
    bodies.length = 0
    const compacted = await collect(adapter.stream(next({ response: withoutAnchor })))
    expect(bodies).toHaveLength(2)
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect((compacted.find(chunk => (chunk as { type?: string }).type === 'finish') as any).replayState.response.contextAnchor).toBeUndefined()
  })

  it('uses Anthropic Messages with its version header and usage', async () => {
    const entry = modelEntry()
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('messages'), '原生 Claude')
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(requestBodyText(init?.body)) as Record<string, unknown> })
      return sse([
        JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 3, cache_read_input_tokens: 1 } } }),
        JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }),
        JSON.stringify({ type: 'content_block_stop', index: 0 }),
        JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
        JSON.stringify({ type: 'message_stop' }),
      ])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    const chunks = await collect(adapter.stream({ provider: 'sub2api', model: 'claude-sonnet-5', sessionId: 'msg-session', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never))
    expect(calls[0]?.url).toBe(BASE_URL + '/v1/messages')
    expect(calls[0]?.headers.get('anthropic-version')).toBe('2023-06-01')
    expect(calls[0]?.body.metadata).toMatchObject({ user_id: expect.any(String) })
    expect(calls[0]?.headers.get('x-session-affinity')).toBe((calls[0]?.body.metadata as { user_id: string }).user_id)
    expect(JSON.stringify(chunks)).toContain('hello')
    expect(readSub2ApiCacheStats()).toMatchObject({ requests: 1, cacheReadTokens: 1, outputTokens: 1 })
  })

  it('routes each model by its catalog protocol in auto mode, ignoring the legacy account shape', async () => {
    const entries = [
      modelEntry({ id: 'gpt-6-astra', name: 'GPT 6 Astra', vendor: 'openai', protocol: 'responses' }),
      modelEntry({ id: 'claude-sonnet-5', name: 'Claude Sonnet 5', vendor: 'anthropic', protocol: 'messages' }),
      modelEntry({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', vendor: 'deepseek', protocol: 'chat' }),
    ]
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...nativeCredentials('auto'), resolvedProtocol: 'messages' } as never, '自动协议账号')
    const urls: string[] = []
    const fetchFn: typeof fetch = async input => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith('/v1/responses')) return sse([
        JSON.stringify({ type: 'response.output_text.delta', delta: 'gpt' }),
        JSON.stringify({ type: 'response.completed', response: { output: [], usage: { input_tokens: 1, output_tokens: 1 } } }),
      ])
      if (url.endsWith('/v1/messages')) return sse([
        JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1 } } }),
        JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'claude' } }),
        JSON.stringify({ type: 'content_block_stop', index: 0 }),
        JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
        JSON.stringify({ type: 'message_stop' }),
      ])
      return sse([JSON.stringify({ choices: [{ delta: { content: 'chat' }, finish_reason: 'stop' }] })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog(entries), { accountPool: pool, fetchFn })
    for (const model of entries.map(entry => entry.id)) {
      await collect(adapter.stream({ provider: 'sub2api', model, sessionId: 'auto-' + model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never))
    }
    expect(urls).toEqual([
      BASE_URL + '/v1/responses',
      BASE_URL + '/v1/messages',
      BASE_URL + '/v1/chat/completions',
    ])
  })

  it('does not send the session affinity header for DeepSeek Chat requests', async () => {
    const entry = modelEntry({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', vendor: 'deepseek', protocol: 'chat' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('auto'), 'DeepSeek 分组')
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(requestBodyText(init?.body)) as Record<string, unknown> })
      return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    await collect(adapter.stream({ provider: 'sub2api', model: entry.id, sessionId: 'deepseek-session', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never))
    expect(calls[0]?.url).toBe(BASE_URL + '/v1/chat/completions')
    expect(calls[0]?.body).not.toHaveProperty('prompt_cache_key')
    expect(calls[0]?.headers.get('x-session-affinity')).toBeNull()
  })

  it.each([
    { event: { type: 'error' }, partial: false },
    { event: { type: 'response.failed', response: {} }, partial: true },
    { event: { type: 'error', code: 'server_error', message: 'upstream interrupted' }, partial: true },
    { event: { type: 'error', code: 'upstream_error', message: 'Codex interrupted' }, partial: true },
    { event: { type: 'error', code: 'stream_error', message: 'stream interrupted' }, partial: true },
    { event: { type: 'error', code: 'upstream_stream_read_error', message: 'Upstream response stream was interrupted' }, partial: true },
    { event: { type: 'response.failed', response: { error: { code: 'UPSTREAM_STREAM_READ_ERROR' } } }, partial: false },
  ])('allows bounded retries for interrupted Responses attempts: %j', async ({ event, partial }) => {
    const entry = modelEntry({ id: 'gpt-6.3-astra', vendor: 'openai', protocol: 'responses' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('responses'), 'Responses')
    const fetchFn: typeof fetch = async () => sse([
      ...(partial ? [JSON.stringify({ type: 'response.output_text.delta', delta: 'partial' })] : []),
      JSON.stringify(event),
    ])
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    const chunks: string[] = []
    const run = async () => {
      for await (const chunk of adapter.stream({ provider: 'sub2api', model: entry.id,
        sessionId: 'retry-responses' as GenerateOptions['sessionId'],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      } as GenerateOptions)) chunks.push(chunk.type)
    }
    await expect(run()).rejects.toMatchObject({ code: 'SERVER_ERROR' })
    expect(chunks).toEqual(partial ? ['block-start', 'text-delta'] : [])
    const policy = adapter.providerRetryPolicy()
    if (policy.mode !== 'normal') throw new Error('expected a bounded Sub2API retry policy')
    expect(policy.maxRetries).toBe(3)
    expect(policy.retryableCodes).toContain('SERVER_ERROR')
    expect(policy.retryableCodes).not.toContain('PROVIDER_ERROR')
  })

  it('classifies a Messages stream closed before message_stop as a retryable incomplete response', async () => {
    const entry = modelEntry()
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('messages'), '截断流账号')
    const fetchFn: typeof fetch = async () => sse([
      JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 3 } } }),
      JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_1', name: 'danger', input: {} } }),
      JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }),
      JSON.stringify({ type: 'content_block_stop', index: 0 }),
      JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }),
    ])
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    const chunks: Array<{ type?: string }> = []
    let failure: unknown
    try {
      for await (const chunk of adapter.stream({ provider: 'sub2api', model: 'claude-sonnet-5', sessionId: 'truncated-session', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never)) {
        chunks.push(chunk as { type?: string })
      }
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: 'STREAM_CLOSED' })
    expect(chunks.some(chunk => (chunk as { block?: { type?: string } }).block?.type === 'tool-call')).toBe(true)
    expect(chunks.some(chunk => chunk.type === 'finish')).toBe(false)
    const policy = adapter.providerRetryPolicy()
    if (policy.mode !== 'normal') throw new Error('expected a bounded Sub2API retry policy')
    expect(policy.maxRetries).toBe(3)
    expect(policy.retryableCodes).toContain('STREAM_CLOSED')
  })

  it('uses native Gemini streaming and rewrites its replay provider', async () => {
    const entry = modelEntry({ id: 'gemini-3-pro', name: 'Gemini 3 Pro', vendor: 'google', protocol: 'chat' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('gemini'), '原生 Gemini')
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(requestBodyText(init?.body)) as Record<string, unknown> })
      return sse([JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, cachedContentTokenCount: 2, candidatesTokenCount: 1 },
      })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    const chunks = await collect(adapter.stream({ provider: 'sub2api', model: 'gemini-3-pro', sessionId: 'gem-session', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never))
    expect(calls[0]?.url).toBe(BASE_URL + '/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse')
    expect(calls[0]?.headers.get('x-goog-api-key')).toBe('sk_test')
    expect(calls[0]?.headers.get('x-session-affinity')).toBeTypeOf('string')
    expect(calls[0]?.body).toMatchObject({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })
    const finish = chunks.find(chunk => (chunk as { type?: string }).type === 'finish') as { replayState?: { response?: { provider?: string; protocol?: string } } }
    expect(finish.replayState?.response).toMatchObject({ provider: 'sub2api', protocol: 'gemini' })
    expect(readSub2ApiCacheStats()).toMatchObject({ requests: 1, inputTokens: 3, cacheReadTokens: 2, outputTokens: 1 })
  })

  it('falls back to Chat in auto mode when a native endpoint is not served and remembers the fallback', async () => {
    const entry = modelEntry({ id: 'gpt-6-astra', vendor: 'openai', protocol: 'responses' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('auto'), '回退账号')
    const urls: string[] = []
    const calls: Array<{ headers: Headers; body: Record<string, unknown> }> = []
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input)
      urls.push(url)
      calls.push({ headers: new Headers(init?.headers), body: JSON.parse(requestBodyText(init?.body)) as Record<string, unknown> })
      if (url.endsWith('/v1/responses')) return jsonResponse({ error: { message: 'unsupported endpoint' } }, 404)
      return sse([JSON.stringify({ choices: [{ delta: { content: 'fallback' }, finish_reason: 'stop' }] })])
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    const turn = { provider: 'sub2api', model: 'gpt-6-astra', sessionId: 'fallback-session', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('fallback')
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('fallback')
    expect(urls).toEqual([BASE_URL + '/v1/responses', BASE_URL + '/v1/chat/completions', BASE_URL + '/v1/chat/completions'])
    expect(calls[2]?.body.prompt_cache_key).toBeTypeOf('string')
    expect(calls[2]?.headers.get('x-session-affinity')).toBe(calls[2]?.body.prompt_cache_key)
    expect(sub2ApiRemoteCompactionOwns('fallback-session', 'gpt-6-astra')).toBe(false)
    expect(sub2ApiEffectiveProtocol(settings(), nativeCredentials('responses'), 'acc_1', 'chat')).toMatchObject({ protocol: 'responses', strict: true, source: 'account' })
    expect(sub2ApiEffectiveProtocol(settings(), nativeCredentials('auto'), 'acc_1', 'messages')).toMatchObject({ protocol: 'messages', strict: false, source: 'model' })
  })

  it('releases local compaction only for a session actually served by Responses', () => {
    noteSub2ApiModelProtocol('gpt-6-astra', 'responses')
    expect(sub2ApiRemoteCompactionOwns('preflight-session', 'gpt-6-astra')).toBe(true)
    noteSub2ApiSessionProtocol('preflight-session', 'gpt-6-astra', 'chat')
    expect(sub2ApiRemoteCompactionOwns('preflight-session', 'gpt-6-astra')).toBe(false)
  })

  it('re-enables Responses remote compaction after a session used another protocol', async () => {
    const entry = modelEntry({ id: 'gpt-6-astra', name: 'GPT 6 Astra', vendor: 'openai', protocol: 'responses' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(nativeCredentials('auto'), '协议切换账号')
    const urls: string[] = []
    const bodies: Array<Record<string, unknown>> = []
    const compaction = { type: 'compaction', id: 'cp-sub2api-switch', encrypted_content: 'opaque-checkpoint' }
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input)
      urls.push(url)
      const body = JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (url.endsWith('/v1/chat/completions')) return sse([JSON.stringify({ choices: [{ delta: { content: 'plain' }, finish_reason: 'stop' }] })])
      const trigger = Array.isArray(body.input) && body.input.at(-1)?.type === 'compaction_trigger'
      const events = trigger
        ? [{ type: 'response.output_item.done', item: compaction }, { type: 'response.completed', response: { output: [] } }]
        : [{ type: 'response.output_text.delta', delta: 'compacted' }, { type: 'response.completed', response: { output: [] } }]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    }
    let currentSettings = settings({ protocol: 'chat', contextWindowOverrides: { 'gpt-6-astra': 128 } })
    const adapter = new Sub2ApiAdapter(pool, { read: async () => currentSettings } as Sub2ApiSettingsStore, catalog([entry]), { accountPool: pool, fetchFn })
    const turn = { provider: 'sub2api', model: 'gpt-6-astra', sessionId: 'sub2api-protocol-switch', messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(400) }] }] } as unknown as GenerateOptions
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('plain')
    currentSettings = settings({ protocol: 'responses', contextWindowOverrides: { 'gpt-6-astra': 128 } })
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('compacted')
    expect(urls).toEqual([BASE_URL + '/v1/chat/completions', BASE_URL + '/v1/responses', BASE_URL + '/v1/responses'])
    expect((bodies[1]?.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[2]?.input).toContainEqual(compaction)
    expect(sub2ApiRemoteCompactionOwns('sub2api-protocol-switch', 'gpt-6-astra')).toBe(true)
  })
})
