import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  CLAUDE_API_COMPRESSION_DISABLE_MS,
  CLAUDE_API_COMPRESSION_MIN_BYTES,
  ClaudeApiRequestCompressor,
  fetchWithClaudeApiRequestCompression,
  isClaudeApiCompressionRejection,
} from '../../../src/host/providers/claude-api/request-compression.ts'

const URL = 'https://gateway.example/v1/messages'
const BIG_BODY = JSON.stringify({
  model: 'claude-haiku-5-5',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'zstd request body '.repeat(2_000) }] }],
})
const decode = async (body: unknown): Promise<string> => {
  expect(body).toBeInstanceOf(Uint8Array)
  const restored = await promisify(zlib.zstdDecompress)(Buffer.from(body as Uint8Array))
  return restored.toString('utf8')
}

describe('Claude API 请求体 zstd 压缩', () => {
  it('小请求保持 identity，大请求压成 zstd 且解压后逐字节一致', async () => {
    const compressor = new ClaudeApiRequestCompressor({ env: {} })
    const small = 'a'.repeat(CLAUDE_API_COMPRESSION_MIN_BYTES - 1)
    expect(await compressor.encode(small, URL)).toMatchObject({ body: small, compressed: false })

    const wire = await compressor.encode(BIG_BODY, URL)
    expect(wire.compressed).toBe(true)
    expect(wire.sentBytes).toBeLessThan(wire.originalBytes)
    expect(wire.sentBytes).toBeLessThan(BIG_BODY.length)
    expect(await decode(wire.body)).toBe(BIG_BODY)
  })

  it('环境开关关闭或压缩器失败时原文直传，不放大请求体', async () => {
    const disabled = new ClaudeApiRequestCompressor({ env: { DSH_CLAUDE_API_REQUEST_COMPRESSION: '0' } })
    expect(await disabled.encode(BIG_BODY, URL)).toMatchObject({ body: BIG_BODY, compressed: false })

    const failed = new ClaudeApiRequestCompressor({ env: {}, compress: async () => { throw new Error('zstd unavailable') } })
    expect(await failed.encode(BIG_BODY, URL)).toMatchObject({ body: BIG_BODY, compressed: false })

    const unchanged = new ClaudeApiRequestCompressor({ env: {}, compress: async input => input })
    expect(await unchanged.encode(BIG_BODY, URL)).toMatchObject({ body: BIG_BODY, compressed: false })
  })

  it('拒绝后按端点冷却 30 分钟，查询串不影响端点归属，其它端点仍可压缩', async () => {
    let now = 1_000
    const compressor = new ClaudeApiRequestCompressor({ env: {}, now: () => now })
    expect((await compressor.encode(BIG_BODY, URL)).compressed).toBe(true)
    compressor.disable(URL)
    expect(await compressor.encode(BIG_BODY, URL + '?beta=true')).toMatchObject({ body: BIG_BODY, compressed: false })
    expect((await compressor.encode(BIG_BODY, 'https://other.example/v1/messages')).compressed).toBe(true)

    now += CLAUDE_API_COMPRESSION_DISABLE_MS - 1
    expect((await compressor.encode(BIG_BODY, URL)).compressed).toBe(false)
    now += 1
    expect((await compressor.encode(BIG_BODY, URL)).compressed).toBe(true)
  })

  it('只把编码协商错误认成压缩拒绝，不吞账号或请求内容错误', () => {
    expect(isClaudeApiCompressionRejection(415, '')).toBe(true)
    expect(isClaudeApiCompressionRejection(400, 'Unsupported Content-Encoding: zstd')).toBe(true)
    expect(isClaudeApiCompressionRejection(400, 'Unsupported encoding: zstd')).toBe(true)
    expect(isClaudeApiCompressionRejection(400, 'zstd is not supported by this gateway')).toBe(true)
    expect(isClaudeApiCompressionRejection(400, 'gateway does not support zstd')).toBe(true)
    expect(isClaudeApiCompressionRejection(400, 'invalid model')).toBe(false)
    expect(isClaudeApiCompressionRejection(400, 'invalid model zstd')).toBe(false)
    expect(isClaudeApiCompressionRejection(400, 'input length exceeds limit; zstd echoed')).toBe(false)
    expect(isClaudeApiCompressionRejection(401, 'content-encoding unsupported')).toBe(false)
    expect(isClaudeApiCompressionRejection(500, 'zstd unavailable')).toBe(false)
  })
})

describe('Claude API 压缩发送层', () => {
  it('只在 Messages POST 发送压缩体，解压后是原签名字符串且不设 Content-Length', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithClaudeApiRequestCompression(fetchFn, new ClaudeApiRequestCompressor({ env: {} }))
    const signal = new AbortController().signal
    const headers = { 'x-test': 'signed' }
    const init: RequestInit = { method: 'POST', headers, body: BIG_BODY, signal }
    expect((await wrapped(URL, init)).ok).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const sent = fetchFn.mock.calls[0]![1]!
    expect(new Headers(sent.headers).get('content-encoding')).toBe('zstd')
    expect(new Headers(sent.headers).get('x-test')).toBe('signed')
    expect(new Headers(sent.headers).has('content-length')).toBe(false)
    expect(new Headers(headers).has('content-encoding')).toBe(false)
    expect(sent.signal).toBe(signal)
    expect(await decode(sent.body)).toBe(BIG_BODY)
  })

  it('小请求、GET 模型列表与其它 POST 路径原样放行', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithClaudeApiRequestCompression(fetchFn, new ClaudeApiRequestCompressor({ env: {} }))
    const small = '{"ok":true}'
    const smallInit: RequestInit = { method: 'POST', body: small }
    await wrapped(URL, smallInit)
    expect(fetchFn.mock.calls[0]![1]).toBe(smallInit)

    const listingInit: RequestInit = { method: 'GET', headers: { accept: 'application/json' } }
    await wrapped('https://gateway.example/v1/models?limit=1000', listingInit)
    expect(fetchFn.mock.calls[1]![1]).toBe(listingInit)

    const otherInit: RequestInit = { method: 'POST', body: BIG_BODY }
    await wrapped('https://gateway.example/v1/other', otherInit)
    expect(fetchFn.mock.calls[2]![1]).toBe(otherInit)
  })

  it('415 时同参数原文重发一次，之后该端点走原文且其它端点仍压缩', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    fetchFn.mockResolvedValueOnce(Response.json({ error: { message: 'Unsupported Content-Encoding: zstd' } }, { status: 415 }))
    fetchFn.mockResolvedValueOnce(new Response('ok'))
    fetchFn.mockImplementation(async () => new Response('ok'))
    const wrapped = fetchWithClaudeApiRequestCompression(fetchFn, new ClaudeApiRequestCompressor({ env: {} }))
    const signal = new AbortController().signal
    const headers = { 'x-test': 'signed' }
    const init: RequestInit = { method: 'POST', headers, body: BIG_BODY, signal }
    expect((await wrapped(URL, init)).ok).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const retry = fetchFn.mock.calls[1]![1]!
    expect(retry.body).toBe(BIG_BODY)
    expect(new Headers(retry.headers).has('content-encoding')).toBe(false)
    expect(retry.signal).toBe(signal)
    expect(await decode(fetchFn.mock.calls[0]![1]!.body)).toBe(BIG_BODY)

    await wrapped(URL, init)
    expect(fetchFn.mock.calls[2]![1]!.body).toBe(BIG_BODY)
    expect(new Headers(fetchFn.mock.calls[2]![1]!.headers).has('content-encoding')).toBe(false)

    await wrapped('https://other.example/v1/messages', init)
    expect(fetchFn.mock.calls[3]![1]!.body).toBeInstanceOf(Uint8Array)
    expect(new Headers(fetchFn.mock.calls[3]![1]!.headers).get('content-encoding')).toBe('zstd')
  })

  it('400 明确拒绝编码时也回退一次；普通 400 不重发也不禁用压缩', async () => {
    const encodingFetch = vi.fn<typeof fetch>()
    encodingFetch.mockResolvedValueOnce(Response.json({ error: { message: 'Unsupported encoding: zstd' } }, { status: 400 }))
    encodingFetch.mockResolvedValueOnce(new Response('ok'))
    const wrappedEncoding = fetchWithClaudeApiRequestCompression(encodingFetch, new ClaudeApiRequestCompressor({ env: {} }))
    const init: RequestInit = { method: 'POST', headers: { 'x-test': 'signed' }, body: BIG_BODY }
    expect((await wrappedEncoding(URL, init)).ok).toBe(true)
    expect(encodingFetch).toHaveBeenCalledTimes(2)
    expect(encodingFetch.mock.calls[1]![1]!.body).toBe(BIG_BODY)

    const refusal = Response.json({ error: { message: 'invalid model zstd' } }, { status: 400 })
    const contentFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(refusal).mockResolvedValue(new Response('ok'))
    const wrappedContent = fetchWithClaudeApiRequestCompression(contentFetch, new ClaudeApiRequestCompressor({ env: {} }))
    expect(await wrappedContent(URL, init)).toBe(refusal)
    expect(await refusal.json()).toEqual({ error: { message: 'invalid model zstd' } })
    expect(contentFetch).toHaveBeenCalledTimes(1)
    await wrappedContent(URL, init)
    expect(contentFetch.mock.calls[1]![1]!.body).toBeInstanceOf(Uint8Array)
    expect(new Headers(contentFetch.mock.calls[1]![1]!.headers).get('content-encoding')).toBe('zstd')
  })

  it('网络异常不自动重发原文，避免重复提交生成请求', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error('socket closed'))
    const wrapped = fetchWithClaudeApiRequestCompression(fetchFn, new ClaudeApiRequestCompressor({ env: {} }))
    await expect(wrapped(URL, { method: 'POST', body: BIG_BODY })).rejects.toThrow('socket closed')
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
})
