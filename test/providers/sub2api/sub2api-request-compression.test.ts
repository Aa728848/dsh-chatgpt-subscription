import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { Sub2ApiAdapter } from '../../../src/host/providers/sub2api/adapter.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import type { Sub2ApiSettingsStore } from '../../../src/host/providers/sub2api/token-store.ts'
import {
  fetchWithSub2ApiRequestCompression,
  isSub2ApiLlmEndpoint,
  Sub2ApiRequestCompressor,
  SUB2API_REQUEST_COMPRESSION_MAX_ORIGINAL_BYTES,
  sub2ApiCompressionEndpointKey,
} from '../../../src/host/providers/sub2api/request-compression.ts'
import { BASE_URL, credentials, jsonResponse, memoryBackend, modelEntry, requestBodyText, settings, sse } from './helpers.ts'

const BIG_TEXT = '缓存前缀与工具结果 '.repeat(1_200)
const BIG_BODY = JSON.stringify({
  model: 'claude-sonnet-5',
  messages: [{ role: 'user', content: [{ type: 'text', text: BIG_TEXT }] }],
})
const CHAT_URL = BASE_URL + '/v1/chat/completions'
const MESSAGES_URL = BASE_URL + '/v1/messages'
const RESPONSES_URL = BASE_URL + '/v1/responses'
const GEMINI_URL = BASE_URL + '/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse'
const TARGETS = [CHAT_URL, MESSAGES_URL, RESPONSES_URL, GEMINI_URL]
const decode = async (body: unknown): Promise<string> => {
  expect(body).toBeInstanceOf(Uint8Array)
  return (await promisify(zlib.zstdDecompress)(Buffer.from(body as Uint8Array))).toString('utf8')
}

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

function chatReply(): Response {
  return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })])
}
function messagesReply(): Response {
  return sse([
    JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1 } } }),
    JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }),
    JSON.stringify({ type: 'content_block_stop', index: 0 }),
    JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
    JSON.stringify({ type: 'message_stop' }),
  ])
}
function responsesReply(): Response {
  return sse([
    JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' }),
    JSON.stringify({ type: 'response.completed', response: { output: [], usage: { input_tokens: 2, output_tokens: 1 } } }),
  ])
}
function geminiReply(): Response {
  return sse([JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 5, cachedContentTokenCount: 2, candidatesTokenCount: 1 },
  })])
}

afterEach(() => vi.unstubAllEnvs())

describe('Sub2API 请求体 zstd 压缩', () => {
  it('只把四种模型入口识别为压缩目标，目录、生图和 multipart 不参与', () => {
    for (const url of TARGETS) expect(isSub2ApiLlmEndpoint(url)).toBe(true)
    expect(isSub2ApiLlmEndpoint('https://proxy.example/base/v1/messages?x=1')).toBe(true)
    expect(isSub2ApiLlmEndpoint(BASE_URL + '/v1/models')).toBe(false)
    expect(isSub2ApiLlmEndpoint(BASE_URL + '/v1/images/generations')).toBe(false)
    expect(isSub2ApiLlmEndpoint(BASE_URL + '/v1/images/edits')).toBe(false)
    expect(isSub2ApiLlmEndpoint(BASE_URL + '/v1/responses/extra')).toBe(false)
    expect(sub2ApiCompressionEndpointKey(GEMINI_URL)).toBe(BASE_URL + '/v1beta/models')
    expect(sub2ApiCompressionEndpointKey(BASE_URL + '/v1beta/models/gemini-4:streamGenerateContent?alt=sse'))
      .toBe(BASE_URL + '/v1beta/models')
    expect(sub2ApiCompressionEndpointKey(CHAT_URL)).toBe(CHAT_URL)
  })

  it('四种模型路径的大 JSON 都以 zstd 发送并保持字节不变，其它请求原样放行', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithSub2ApiRequestCompression(fetchFn, new Sub2ApiRequestCompressor({ env: {} }))
    for (const url of TARGETS) {
      const headers = { 'x-test': 'kept' }
      await wrapped(url, { method: 'POST', headers, body: BIG_BODY })
      expect(new Headers(headers).has('content-encoding')).toBe(false)
    }
    expect(fetchFn).toHaveBeenCalledTimes(4)
    for (let index = 0; index < 4; index += 1) {
      const sent = fetchFn.mock.calls[index]![1]!
      expect(new Headers(sent.headers).get('content-encoding')).toBe('zstd')
      expect(new Headers(sent.headers).get('x-test')).toBe('kept')
      expect(new Headers(sent.headers).has('content-length')).toBe(false)
      expect(await decode(sent.body)).toBe(BIG_BODY)
    }

    const listInit: RequestInit = { method: 'GET', headers: { accept: 'application/json' } }
    await wrapped(BASE_URL + '/v1/models', listInit)
    expect(fetchFn.mock.calls[4]![1]).toBe(listInit)
    const imageInit: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' }, body: BIG_BODY }
    await wrapped(BASE_URL + '/v1/images/generations', imageInit)
    expect(fetchFn.mock.calls[5]![1]).toBe(imageInit)
    const form = new FormData()
    form.append('prompt', 'edit')
    const editInit: RequestInit = { method: 'POST', body: form }
    await wrapped(BASE_URL + '/v1/images/edits', editInit)
    expect(fetchFn.mock.calls[6]![1]).toBe(editInit)
    const smallInit: RequestInit = { method: 'POST', body: '{"ok":true}' }
    await wrapped(CHAT_URL, smallInit)
    expect(fetchFn.mock.calls[7]![1]).toBe(smallInit)
  })

  it('环境开关与压缩失败都直接原文发送', async () => {
    const payload = { method: 'POST', body: BIG_BODY } satisfies RequestInit
    const disabledFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const disabled = fetchWithSub2ApiRequestCompression(disabledFetch, new Sub2ApiRequestCompressor({
      env: { DSH_SUB2API_REQUEST_COMPRESSION: '0' },
    }))
    await disabled(CHAT_URL, payload)
    expect(disabledFetch.mock.calls[0]![1]).toBe(payload)

    const failedFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const failed = fetchWithSub2ApiRequestCompression(failedFetch, new Sub2ApiRequestCompressor({
      env: {},
      compress: async () => { throw new Error('zstd unavailable') },
    }))
    await failed(CHAT_URL, payload)
    expect(failedFetch.mock.calls[0]![1]).toBe(payload)
  })

  it('原文超过 Sub2API 解压上限时保持 identity', async () => {
    expect(SUB2API_REQUEST_COMPRESSION_MAX_ORIGINAL_BYTES).toBe(64 * 1024 * 1024)
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithSub2ApiRequestCompression(fetchFn, new Sub2ApiRequestCompressor({
      env: {},
      maxBytes: BIG_BODY.length - 1,
    }))
    const payload = { method: 'POST', body: BIG_BODY } satisfies RequestInit
    await wrapped(RESPONSES_URL, payload)
    expect(fetchFn.mock.calls[0]![1]).toBe(payload)
  })

  it('同一协议入口拒绝后共享冷却，其它协议入口仍可压缩', async () => {
    let now = 1_000
    const compressor = new Sub2ApiRequestCompressor({ env: {}, now: () => now })
    compressor.disable(GEMINI_URL)
    expect(compressor.isDisabled(BASE_URL + '/v1beta/models/gemini-4:streamGenerateContent?alt=sse')).toBe(true)
    expect(compressor.isDisabled(CHAT_URL)).toBe(false)
    now += 30 * 60_000
    expect(compressor.isDisabled(GEMINI_URL)).toBe(false)
  })
})

describe('Sub2API 适配器 zstd 压缩', () => {
  it.each([
    ['chat', 'claude-sonnet-5', modelEntry(), chatReply],
    ['messages', 'claude-sonnet-5', modelEntry(), messagesReply],
    ['responses', 'gpt-5.4', modelEntry({ id: 'gpt-5.4', name: 'GPT 5.4', vendor: 'openai', protocol: 'responses' }), responsesReply],
    ['gemini', 'gemini-3-pro', modelEntry({ id: 'gemini-3-pro', name: 'Gemini 3 Pro', vendor: 'google', protocol: 'chat' }), geminiReply],
  ] as const)('经 %s 入口发送的大请求使用 zstd 且解压后包含完整内容', async (protocol, model, entry, reply) => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol }, '主力账号')
    let sent: RequestInit | undefined
    const fetchFn: typeof fetch = async (_input, init) => { sent = init; return reply() }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    await collect(adapter.stream({
      provider: 'sub2api', model, sessionId: 'zstd-' + protocol,
      messages: [{ role: 'user', content: [{ type: 'text', text: BIG_TEXT }] }],
    } as never))
    expect(sent).toBeDefined()
    const headers = new Headers(sent!.headers)
    expect(headers.get('content-encoding')).toBe('zstd')
    expect(headers.has('content-length')).toBe(false)
    expect(sent!.body).toBeInstanceOf(Uint8Array)
    const wire = await decode(sent!.body)
    expect(wire).toContain(BIG_TEXT.slice(0, 80))
    expect(JSON.parse(wire)).toBeTypeOf('object')
  })

  it('DSH_SUB2API_REQUEST_COMPRESSION=0 时保持原文字符串', async () => {
    vi.stubEnv('DSH_SUB2API_REQUEST_COMPRESSION', '0')
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'chat' }, '主力账号')
    let sent: RequestInit | undefined
    const fetchFn: typeof fetch = async (_input, init) => { sent = init; return chatReply() }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([modelEntry()]), { accountPool: pool, fetchFn })
    await collect(adapter.stream({
      provider: 'sub2api', model: 'claude-sonnet-5', sessionId: 'zstd-env-off',
      messages: [{ role: 'user', content: [{ type: 'text', text: BIG_TEXT }] }],
    } as never))
    expect(new Headers(sent!.headers).get('content-encoding')).toBeNull()
    expect(typeof sent!.body).toBe('string')
    expect(requestBodyText(sent!.body)).toContain(BIG_TEXT.slice(0, 80))
  })

  it('415 时同账号原文重发一次，不记账号故障且后续走原文', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credentials('sk_first'), '主力账号')
    await pool.addAccount(credentials('sk_backup'), '备用账号')
    const calls: Array<{ headers: Headers; body: unknown }> = []
    const fetchFn: typeof fetch = async (_input, init) => {
      calls.push({ headers: new Headers(init?.headers), body: init?.body })
      if (calls.length === 1) return jsonResponse({ error: { message: 'Unsupported Content-Encoding: zstd' } }, 415)
      return chatReply()
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([modelEntry()]), { accountPool: pool, fetchFn })
    const turn = {
      provider: 'sub2api', model: 'claude-sonnet-5', sessionId: 'zstd-415',
      messages: [{ role: 'user', content: [{ type: 'text', text: BIG_TEXT }] }],
    } as never
    await collect(adapter.stream(turn))
    expect(calls).toHaveLength(2)
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer sk_first')
    expect(calls[1]!.headers.get('authorization')).toBe('Bearer sk_first')
    expect(calls[0]!.headers.get('content-encoding')).toBe('zstd')
    expect(calls[1]!.headers.get('content-encoding')).toBeNull()
    const signed = await decode(calls[0]!.body)
    expect(calls[1]!.body).toBe(signed)
    const primary = (await pool.read()).accounts.find(account => account.isPrimary)!
    expect(primary.cooldownUntil).toBeUndefined()
    expect(primary.authStatus).not.toBe('invalid')

    await collect(adapter.stream(turn))
    expect(calls).toHaveLength(3)
    expect(calls[2]!.headers.get('content-encoding')).toBeNull()
    expect(typeof calls[2]!.body).toBe('string')
  })

  it('压缩请求触发预算恢复后重新序列化并再次压缩', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'messages' }, '主力账号')
    const calls: Array<{ headers: Headers; body: unknown }> = []
    let requested = 0
    const fetchFn: typeof fetch = async (_input, init) => {
      calls.push({ headers: new Headers(init?.headers), body: init?.body })
      const wire = typeof init?.body === 'string'
        ? init.body
        : zlib.zstdDecompressSync(Buffer.from(init?.body as Uint8Array)).toString('utf8')
      if (calls.length === 1) {
        requested = JSON.parse(wire).max_tokens
        const prompt = 1_048_576 - requested + 100
        return jsonResponse({ error: { message: 'input length and `max_tokens` exceed context limit: ' + prompt + ' + ' + requested + ' > 1048576' } }, 400)
      }
      return messagesReply()
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([modelEntry()]), { accountPool: pool, fetchFn })
    await collect(adapter.stream({
      provider: 'sub2api', model: 'claude-sonnet-5', sessionId: 'zstd-budget', maxTokens: 8192,
      messages: [{ role: 'user', content: [{ type: 'text', text: BIG_TEXT }] }],
    } as unknown as GenerateOptions))
    expect(calls).toHaveLength(2)
    expect(calls[0]!.headers.get('content-encoding')).toBe('zstd')
    expect(calls[1]!.headers.get('content-encoding')).toBe('zstd')
    const first = JSON.parse(await decode(calls[0]!.body))
    const second = JSON.parse(await decode(calls[1]!.body))
    expect(first.max_tokens).toBe(requested)
    expect(second.max_tokens).toBe(requested - 1124)
    expect(JSON.stringify(second.messages)).toContain(BIG_TEXT.slice(0, 40))
  })

  it('摘要参数被拒后的重发同样压缩，且不会误判为编码拒绝', async () => {
    const entry = modelEntry({ id: 'gpt-5.4', vendor: 'openai', protocol: 'responses', reasoningEfforts: ['high'], defaultReasoningEffort: 'high' })
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'auto' }, '主力账号')
    const calls: Array<{ headers: Headers; body: Record<string, unknown> }> = []
    const fetchFn: typeof fetch = async (_input, init) => {
      calls.push({
        headers: new Headers(init?.headers),
        body: JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>,
      })
      if ((calls.at(-1)!.body.reasoning as { summary?: string } | undefined)?.summary === 'auto') {
        return jsonResponse({ error: { message: 'reasoning.summary is not supported' } }, 400)
      }
      return responsesReply()
    }
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([entry]), { accountPool: pool, fetchFn })
    await collect(adapter.stream({
      provider: 'sub2api', model: 'gpt-5.4', sessionId: 'zstd-summary',
      messages: [{ role: 'user', content: [{ type: 'text', text: BIG_TEXT }] }],
    } as never))
    expect(calls).toHaveLength(2)
    expect(calls[0]!.headers.get('content-encoding')).toBe('zstd')
    expect(calls[1]!.headers.get('content-encoding')).toBe('zstd')
    expect((calls[0]!.body.reasoning as { summary?: string }).summary).toBe('auto')
    expect((calls[1]!.body.reasoning as { summary?: string }).summary).toBeUndefined()
  })
})
