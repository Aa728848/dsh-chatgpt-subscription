import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  CODEX_REQUEST_COMPRESSION_ENV,
  CodexRequestCompressor,
  fetchWithCodexRequestCompression,
} from '../../../src/host/providers/codex-chatgpt/request-compression.ts'

const TARGET = 'https://chatgpt.com/backend-api/codex/responses'
const BIG_BODY = JSON.stringify({ input: Array.from({ length: 500 }, (_, i) => '条目 ' + i + ': 工具结果与缓存前缀 ' + Math.imul(i, 2654435761)) })
const decode = (body: unknown): string => zstdDecompressSync(body as Uint8Array).toString('utf8')

describe('Codex 后端 zstd 请求压缩发送层', () => {
  it('只压缩 Codex Responses POST 的大 JSON；其它路径、GET、小请求和高倍率体保持原文', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithCodexRequestCompression(fetchFn, new CodexRequestCompressor({ env: {} }))
    const init: RequestInit = { method: 'POST', headers: { 'content-length': '999' }, body: BIG_BODY }
    await wrapped(TARGET, init)
    const sent = fetchFn.mock.calls[0]![1]!
    const headers = new Headers(sent.headers)
    expect(headers.get('content-encoding')).toBe('zstd')
    expect(headers.has('content-length')).toBe(false)
    expect(decode(sent.body)).toBe(BIG_BODY)
    expect(new Headers(init.headers).has('content-encoding')).toBe(false)

    const passthroughs: Array<[string, RequestInit]> = [
      ['https://chatgpt.com/backend-api/codex/responses/extra', { method: 'POST', body: BIG_BODY }],
      ['https://chatgpt.com/backend-api/codex/images/generations', { method: 'POST', body: BIG_BODY }],
      [TARGET, { method: 'GET' }],
      [TARGET, { method: 'POST', body: '{"ok":true}' }],
      [TARGET, { method: 'POST', body: 'a'.repeat(20_000) }],
    ]
    for (const [url, candidate] of passthroughs) {
      await wrapped(url, candidate)
      expect(fetchFn.mock.calls.at(-1)![1]).toBe(candidate)
    }
  })

  it('400 明确拒绝编码时原文重发一次并冷却；环境开关与压缩失败直接原文', async () => {
    let now = 5_000
    const compressor = new CodexRequestCompressor({ env: {}, now: () => now })
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Unsupported content encoding: zstd' } }), { status: 400 }))
      .mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithCodexRequestCompression(fetchFn, compressor)
    const init: RequestInit = { method: 'POST', body: BIG_BODY }
    expect((await wrapped(TARGET, init)).status).toBe(200)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(new Headers(fetchFn.mock.calls[0]![1]!.headers).get('content-encoding')).toBe('zstd')
    expect(fetchFn.mock.calls[1]![1]).toBe(init)
    await wrapped(TARGET, init)
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(new Headers(fetchFn.mock.calls[2]![1]!.headers).get('content-encoding')).toBeNull()
    now += 30 * 60_000
    expect(compressor.isDisabled(TARGET)).toBe(false)

    const disabledFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const disabled = fetchWithCodexRequestCompression(disabledFetch, new CodexRequestCompressor({ env: { [CODEX_REQUEST_COMPRESSION_ENV]: '0' } }))
    await disabled(TARGET, init)
    expect(disabledFetch.mock.calls[0]![1]).toBe(init)
    const failedFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const failed = fetchWithCodexRequestCompression(failedFetch, new CodexRequestCompressor({ env: {}, compress: async () => { throw new Error('zstd failed') } }))
    await failed(TARGET, init)
    expect(failedFetch.mock.calls[0]![1]).toBe(init)
  })
})
