import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import os from 'node:os'
import path from 'node:path'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '../../../src/host/common/llm-compat.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import { ChatGptApiAccountPool, type ChatGptApiPoolAccount } from '../../../src/host/providers/chatgpt-api/account-pool.ts'
import { ChatGptApiAdapter, resetChatGptApiServerCompactionLatch } from '../../../src/host/providers/chatgpt-api/adapter.ts'
import { ChatGptApiCacheStats } from '../../../src/host/providers/chatgpt-api/cache-stats.ts'
import { ChatGptApiAffinityStore } from '../../../src/host/providers/chatgpt-api/affinity-store.ts'
import { ChatGptApiCatalogManager } from '../../../src/host/providers/chatgpt-api/catalog-manager.ts'
import { ChatGptApiSettingsStore, defaultChatGptApiSettings } from '../../../src/host/providers/chatgpt-api/token-store.ts'
import { MAX_REQUEST_IMAGE_BYTES } from '../../../src/host/common/request-images.ts'

const MODEL = 'gpt-6.2-sol'
let home = ''
let settingsStore: ChatGptApiSettingsStore
let pool: ChatGptApiAccountPool
let catalog: ChatGptApiCatalogManager

function memoryPool(): ChatGptApiAccountPool {
  let data: PoolData<ChatGptApiPoolAccount> = { version: 1, rotationStrategy: 'sequential', accounts: [] }
  const backend: CredentialStore<PoolData<ChatGptApiPoolAccount>> = {
    load: async () => structuredClone(data),
    save: async value => { data = structuredClone(value) },
    clear: async () => { data = { version: 1, rotationStrategy: 'sequential', accounts: [] } },
  }
  return new ChatGptApiAccountPool({ backend })
}

function options(): GenerateOptions {
  return {
    provider: 'chatgpt-api', model: MODEL,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  } as GenerateOptions
}
function sse(text = 'ok'): Response {
  const frames = [
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 2, output_tokens: 1, input_tokens_details: { cached_tokens: 1 } } } },
  ]
  return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = []
  for await (const chunk of stream) result.push(chunk)
  return result
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chatgpt-api-'))
  process.env.DSH_HOME = home
  settingsStore = new ChatGptApiSettingsStore(path.join(home, 'settings.json'))
  await settingsStore.write(defaultChatGptApiSettings())
  pool = memoryPool()
  catalog = new ChatGptApiCatalogManager(pool, settingsStore, { fetchFn: vi.fn() as unknown as typeof fetch })
  resetChatGptApiServerCompactionLatch()
})
afterEach(async () => {
  delete process.env.DSH_HOME
  await fs.unlink(path.join(home, 'settings.json')).catch(() => undefined)
  await fs.unlink(path.join(home, 'affinity.json')).catch(() => undefined)
  await fs.rmdir(home).catch(() => undefined)
})

describe('ChatGPT API adapter', () => {
  it('posts to the versioned Responses endpoint with bearer auth and compaction control', async () => {
    await pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-one' })
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => sse('hello'))
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, { fetchFn: fetchFn as unknown as typeof fetch })
    const chunks = await collect(adapter.stream(options()))
    expect(chunks.some(chunk => chunk.type === 'finish')).toBe(true)
    const [url, init] = fetchFn.mock.calls[0]!
    expect(String(url)).toBe('https://api.openai.com/v1/responses')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-one')
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    expect(body.model).toBe(MODEL)
    expect(body.stream).toBe(true)
    expect(body.store).toBe(false)
    expect(body.context_management).toEqual([{ type: 'compaction', compact_threshold: 450_000 }])
  })

  it('derives a bounded version before enforcing the image budget', async () => {
    await pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-one' })
    const ref = {
      attachmentId: 'byte-heavy', mediaType: 'image/png',
      bytes: MAX_REQUEST_IMAGE_BYTES, width: 800, height: 600,
    }
    const attachments = {
      readImage: vi.fn(),
      readImageRequest: vi.fn(async () => ({ mediaType: 'image/webp', data: new Uint8Array([1, 2, 3]), width: 800, height: 600 })),
    }
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => sse('ok'))
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, {
      fetchFn: fetchFn as unknown as typeof fetch, attachments: attachments as never,
    })
    await collect(adapter.stream({ ...options(), messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }] } as unknown as GenerateOptions))
    const body = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(attachments.readImageRequest).toHaveBeenCalledWith(ref, expect.objectContaining({ width: 800, height: 600 }), expect.any(AbortSignal))
    expect(attachments.readImage).not.toHaveBeenCalled()
    expect(JSON.stringify(body.input)).toContain('data:image/webp;base64,AQID')
    expect(JSON.stringify(body.input)).not.toContain('image omitted')
  })

  it('uses the same overridden window for DSH and the server compaction threshold', async () => {
    await pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-one' })
    await settingsStore.write({ ...defaultChatGptApiSettings(), contextWindowOverrides: { [MODEL]: 872_000 } })
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => sse('hello'))
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, { fetchFn: fetchFn as unknown as typeof fetch })
    expect((await adapter.resolveModel('chatgpt-api', MODEL)).context?.contextWindow).toBe(872_000)
    await collect(adapter.stream(options()))
    const body = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body.context_management).toEqual([{ type: 'compaction', compact_threshold: 784_800 }])
  })

  it('answers a role-tool result with function_call_output instead of forwarding the role', async () => {
    await pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-one' })
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => sse('ok'))
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, { fetchFn: fetchFn as unknown as typeof fetch })
    await collect(adapter.stream({
      ...options(),
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'read a.ts' }] },
        { id: 'm2', role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{}' }], source: { kind: 'model', provider: 'chatgpt-api', model: MODEL } },
        { id: 'm3', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'file body' }], source: { kind: 'tool', callId: 'call_1' } },
      ],
    } as unknown as GenerateOptions))
    const body = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)) as { input: Array<Record<string, unknown>> }
    expect(body.input).toContainEqual({ type: 'function_call_output', call_id: 'call_1', output: 'file body' })
    expect(body.input.some(item => item.role === 'tool')).toBe(false)
  })

  it('resolves a GPT model at the Codex-scale window and planning reservation', async () => {
    await pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-one' })
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, { fetchFn: vi.fn() as unknown as typeof fetch })
    const resolved = await adapter.resolveModel('chatgpt-api', MODEL)
    expect(resolved.context?.contextWindow).toBe(500_000)
    expect(resolved.defaultMaxTokens).toBe(32_768)
  })

  it('retries once without context_management when the endpoint refuses compaction', async () => {
    await pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-one' })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'context_management is not supported' } }), { status: 400 }))
      .mockResolvedValueOnce(sse('after fallback'))
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, { fetchFn: fetchFn as unknown as typeof fetch })
    const chunks = await collect(adapter.stream(options()))
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const second = JSON.parse(String(fetchFn.mock.calls[1]?.[1]?.body)) as Record<string, unknown>
    expect(second.context_management).toBeUndefined()
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'after fallback')).toBe(true)
  })

  it('keeps one session on the account that warmed its prefix cache', async () => {
    await pool.saveAccount({ baseUrl: 'https://first.example', apiKey: 'sk-first' })
    await pool.saveAccount({ baseUrl: 'https://second.example', apiKey: 'sk-second' })
    await pool.setStrategy('round-robin')
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => sse('cached'))
    const affinityPath = path.join(home, 'affinity.json')
    const affinity = new ChatGptApiAffinityStore(affinityPath)
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, {
      fetchFn: fetchFn as unknown as typeof fetch,
      affinityStore: affinity,
    })
    const sessionOptions = { ...options(), sessionId: 'session-a' } as GenerateOptions
    await collect(adapter.stream(sessionOptions))
    await affinity.flush()
    const restarted = new ChatGptApiAdapter(pool, settingsStore, catalog, {
      fetchFn: fetchFn as unknown as typeof fetch,
      affinityStore: new ChatGptApiAffinityStore(affinityPath),
    })
    await collect(restarted.stream(sessionOptions))
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe('https://first.example/v1/responses')
    expect(String(fetchFn.mock.calls[1]?.[0])).toBe('https://first.example/v1/responses')
  })

  it('records cache read and write counters from usage', async () => {
    await pool.saveAccount({ baseUrl: 'https://first.example', apiKey: 'sk-first' })
    const cacheStats = new ChatGptApiCacheStats()
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, {
      fetchFn: (async () => sse('cached')) as unknown as typeof fetch,
      cacheStats,
    })
    await collect(adapter.stream(options()))
    expect(cacheStats.snapshot()).toMatchObject({ requests: 1, measuredRequests: 1, cachedTokens: 1, cacheWriteTokens: 0, measuredInputTokens: 2 })
  })

  it('fails over to the next account with that account endpoint and key', async () => {
    await pool.saveAccount({ baseUrl: 'https://first.example', apiKey: 'sk-first' })
    await pool.saveAccount({ baseUrl: 'https://second.example', apiKey: 'sk-second' })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 }))
      .mockResolvedValueOnce(sse('second'))
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, { fetchFn: fetchFn as unknown as typeof fetch })
    await collect(adapter.stream(options()))
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe('https://first.example/v1/responses')
    expect(String(fetchFn.mock.calls[1]?.[0])).toBe('https://second.example/v1/responses')
    expect(new Headers(fetchFn.mock.calls[1]?.[1]?.headers).get('authorization')).toBe('Bearer sk-second')
  })

  it('zstd-compresses large official Responses bodies and recompresses the compaction retry', async () => {
    await pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-one' })
    const text = Array.from({ length: 500 }, (_, i) => '条目 ' + i + ': 工具结果与缓存前缀 ' + Math.imul(i, 2654435761)).join('\n')
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (fetchFn.mock.calls.length === 1) return new Response(JSON.stringify({ error: { message: 'context_management is not supported' } }), { status: 400 })
      return sse('ok')
    })
    const adapter = new ChatGptApiAdapter(pool, settingsStore, catalog, { fetchFn: fetchFn as unknown as typeof fetch })
    await collect(adapter.stream({ ...options(), messages: [{ role: 'user', content: [{ type: 'text', text }] }] } as GenerateOptions))
    expect(fetchFn).toHaveBeenCalledTimes(2)
    for (let index = 0; index < 2; index += 1) {
      const init = fetchFn.mock.calls[index]?.[1]
      expect(new Headers(init?.headers).get('content-encoding')).toBe('zstd')
      expect(init?.body).toBeInstanceOf(Uint8Array)
      const wire = zstdDecompressSync(init?.body as Uint8Array).toString('utf8')
      expect(wire).toContain(JSON.stringify(text))
      if (index === 1) expect((JSON.parse(wire) as Record<string, unknown>).context_management).toBeUndefined()
    }
  })
})
