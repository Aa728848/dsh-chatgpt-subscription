import { gunzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { OPENCODE_GO_REQUEST_COMPRESSION_ENV, OpenCodeGoRequestCompressor, fetchWithOpenCodeGoRequestCompression, isOpenCodeGoCompressionEndpoint } from '../../../src/host/providers/opencode-go/request-compression.ts'
import { OPENCODE_ZEN_REQUEST_COMPRESSION_ENV, OpenCodeZenRequestCompressor, fetchWithOpenCodeZenRequestCompression, isOpenCodeZenCompressionEndpoint } from '../../../src/host/providers/opencode-zen/request-compression.ts'

const BIG_BODY = JSON.stringify({ messages: Array.from({ length: 500 }, (_, i) => '条目 ' + i + ': 工具结果与缓存前缀 ' + Math.imul(i, 2654435761)) })
const GO_TARGETS = [
  'https://opencode.ai/inference/go/openai/v1/chat/completions',
  'https://opencode.ai/inference/go/openai/v1/responses',
  'https://opencode.ai/inference/go/anthropic/v1/messages',
  'https://opencode.ai/inference/go/google/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse',
]
const ZEN_TARGETS = [
  'https://opencode.ai/zen/v1/chat/completions',
  'https://opencode.ai/zen/v1/responses',
  'https://opencode.ai/zen/messages',
]

describe('OpenCode 托管端点 gzip 请求压缩发送层', () => {
  it('Go 只压缩已部署的四个模型入口，其它主机和路径保持原文', async () => {
    for (const url of GO_TARGETS) expect(isOpenCodeGoCompressionEndpoint(url)).toBe(true)
    for (const url of ['https://opencode.ai/zen/v1/chat/completions', 'https://proxy.example/inference/go/openai/v1/responses', 'https://opencode.ai/inference/go/v1/models', 'https://opencode.ai/inference/go/openai/v1/responses/extra']) expect(isOpenCodeGoCompressionEndpoint(url)).toBe(false)
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithOpenCodeGoRequestCompression(fetchFn, new OpenCodeGoRequestCompressor({ env: {} }))
    for (const url of GO_TARGETS) {
      const init: RequestInit = { method: 'POST', headers: { 'content-length': '999', authorization: 'Bearer secret' }, body: BIG_BODY }
      await wrapped(url, init)
      const sent = fetchFn.mock.calls.at(-1)![1]!
      expect(new Headers(sent.headers).get('content-encoding')).toBe('gzip')
      expect(new Headers(sent.headers).has('content-length')).toBe(false)
      expect(gunzipSync(sent.body as Uint8Array).toString('utf8')).toBe(BIG_BODY)
      expect(new Headers(init.headers).has('content-encoding')).toBe(false)
    }
    const getInit: RequestInit = { method: 'GET' }
    await wrapped(GO_TARGETS[0]!, getInit)
    expect(fetchFn.mock.calls.at(-1)![1]).toBe(getInit)
    const otherInit: RequestInit = { method: 'POST', body: BIG_BODY }
    await wrapped('https://opencode.ai/inference/go/openai/v1/models', otherInit)
    expect(fetchFn.mock.calls.at(-1)![1]).toBe(otherInit)
  })

  it('Zen 只压缩三个模型入口；415 回退与开关/失败兜底有效', async () => {
    for (const url of ZEN_TARGETS) expect(isOpenCodeZenCompressionEndpoint(url)).toBe(true)
    for (const url of ['https://opencode.ai/inference/go/openai/v1/chat/completions', 'https://proxy.example/zen/v1/chat/completions', 'https://opencode.ai/zen/v1/models', 'https://opencode.ai/zen/v1/chat/completions/extra']) expect(isOpenCodeZenCompressionEndpoint(url)).toBe(false)
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Unsupported Content-Encoding: gzip' } }), { status: 415 }))
      .mockResolvedValue(new Response('ok'))
    const wrapped = fetchWithOpenCodeZenRequestCompression(fetchFn, new OpenCodeZenRequestCompressor({ env: {} }))
    const init: RequestInit = { method: 'POST', body: BIG_BODY }
    expect((await wrapped(ZEN_TARGETS[0]!, init)).status).toBe(200)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(new Headers(fetchFn.mock.calls[0]![1]!.headers).get('content-encoding')).toBe('gzip')
    expect(fetchFn.mock.calls[1]![1]).toBe(init)
    await wrapped(ZEN_TARGETS[0]!, init)
    expect(new Headers(fetchFn.mock.calls[2]![1]!.headers).get('content-encoding')).toBeNull()

    const disabledFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const disabled = fetchWithOpenCodeGoRequestCompression(disabledFetch, new OpenCodeGoRequestCompressor({ env: { [OPENCODE_GO_REQUEST_COMPRESSION_ENV]: '0' } }))
    await disabled(GO_TARGETS[0]!, init)
    expect(disabledFetch.mock.calls[0]![1]).toBe(init)
    const disabledZen = fetchWithOpenCodeZenRequestCompression(disabledFetch, new OpenCodeZenRequestCompressor({ env: { [OPENCODE_ZEN_REQUEST_COMPRESSION_ENV]: '0' } }))
    await disabledZen(ZEN_TARGETS[0]!, init)
    expect(disabledFetch.mock.calls[1]![1]).toBe(init)
    const failedFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const failed = fetchWithOpenCodeGoRequestCompression(failedFetch, new OpenCodeGoRequestCompressor({ env: {}, compress: async () => { throw new Error('gzip failed') } }))
    await failed(GO_TARGETS[0]!, init)
    expect(failedFetch.mock.calls[0]![1]).toBe(init)
  })
})
