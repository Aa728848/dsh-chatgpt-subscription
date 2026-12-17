import { gunzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  CLAUDE_REQUEST_COMPRESSION_ENV,
  ClaudeRequestCompressor,
  fetchWithClaudeRequestCompression,
} from '../../../src/host/providers/claude/request-compression.ts'

const MESSAGES_URL = 'https://api.anthropic.com/v1/messages?beta=true'
const BIG_TEXT = '缓存前缀与工具结果 '.repeat(1_200)
const BIG_BODY = JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: BIG_TEXT }] })

describe('Claude 订阅 gzip 请求压缩发送层', () => {
  it('只压缩 Messages POST 的大 JSON，并使用 gzip 编码', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithClaudeRequestCompression(fetchFn, new ClaudeRequestCompressor({ env: {} }))
    const init: RequestInit = { method: 'POST', headers: { authorization: 'Bearer secret', 'content-length': '999' }, body: BIG_BODY }
    await wrapped(MESSAGES_URL, init)
    const sent = fetchFn.mock.calls[0]![1]!
    const headers = new Headers(sent.headers)
    expect(headers.get('content-encoding')).toBe('gzip')
    expect(headers.get('authorization')).toBe('Bearer secret')
    expect(headers.has('content-length')).toBe(false)
    expect(sent.body).toBeInstanceOf(Uint8Array)
    expect(gunzipSync(sent.body as Uint8Array).toString('utf8')).toBe(BIG_BODY)
    expect(new Headers(init.headers).has('content-encoding')).toBe(false)

    const getInit: RequestInit = { method: 'GET' }
    await wrapped(MESSAGES_URL, getInit)
    expect(fetchFn.mock.calls[1]![1]).toBe(getInit)
    const otherInit: RequestInit = { method: 'POST', body: BIG_BODY }
    await wrapped('https://api.anthropic.com/v1/messages/cache_touch', otherInit)
    expect(fetchFn.mock.calls[2]![1]).toBe(otherInit)
    const smallInit: RequestInit = { method: 'POST', body: '{"ok":true}' }
    await wrapped(MESSAGES_URL, smallInit)
    expect(fetchFn.mock.calls[3]![1]).toBe(smallInit)
  })

  it('415 原文重发一次并冷却该端点；环境开关与压缩失败都直接原文', async () => {
    let now = 5_000
    const compressor = new ClaudeRequestCompressor({ env: {}, now: () => now })
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Unsupported Content-Encoding: gzip' } }), { status: 415 }))
      .mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithClaudeRequestCompression(fetchFn, compressor)
    const init: RequestInit = { method: 'POST', body: BIG_BODY }
    const response = await wrapped(MESSAGES_URL, init)
    expect(response.status).toBe(200)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(new Headers(fetchFn.mock.calls[0]![1]!.headers).get('content-encoding')).toBe('gzip')
    expect(fetchFn.mock.calls[1]![1]).toBe(init)
    await wrapped(MESSAGES_URL, init)
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(new Headers(fetchFn.mock.calls[2]![1]!.headers).get('content-encoding')).toBeNull()
    now += 30 * 60_000
    expect(compressor.isDisabled(MESSAGES_URL)).toBe(false)

    const disabledFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const disabled = fetchWithClaudeRequestCompression(disabledFetch, new ClaudeRequestCompressor({ env: { [CLAUDE_REQUEST_COMPRESSION_ENV]: '0' } }))
    await disabled(MESSAGES_URL, init)
    expect(disabledFetch.mock.calls[0]![1]).toBe(init)
    const failedFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const failed = fetchWithClaudeRequestCompression(failedFetch, new ClaudeRequestCompressor({ env: {}, compress: async () => { throw new Error('gzip failed') } }))
    await failed(MESSAGES_URL, init)
    expect(failedFetch.mock.calls[0]![1]).toBe(init)
  })
})
