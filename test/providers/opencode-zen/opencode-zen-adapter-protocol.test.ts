import { gunzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { LlmError, type StreamChunk } from '../../../src/host/common/llm-compat.ts'
import { OpenCodeZenAdapter } from '../../../src/host/providers/opencode-zen/adapter.ts'
import type { OpenCodeZenModelEntry } from '../../../src/host/providers/opencode-zen/model-catalog.ts'
import { defaultOpenCodeZenSettings, type OpenCodeZenSettings } from '../../../src/host/providers/opencode-zen/token-store.ts'
import { OPENCODE_ZEN_CHAT_URL, OPENCODE_ZEN_MESSAGES_URL, OPENCODE_ZEN_RESPONSES_URL } from '../../../src/host/providers/opencode-zen/types.ts'
import type { OpenCodeZenProtocol } from '../../../src/shared/opencode-zen-contracts.ts'

function modelEntry(overrides: Partial<OpenCodeZenModelEntry> = {}): OpenCodeZenModelEntry {
  return {
    id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', description: null, canonicalId: null,
    contextWindow: 400_000, maxOutputTokens: 32_000, reasoningEfforts: ['low', 'high'],
    supportsTools: true, supportsImages: true, free: false, protocol: 'responses',
    ...overrides,
  }
}

function request(model = 'gpt-5.6-terra'): GenerateOptions {
  return {
    provider: 'opencode-zen', model, sessionId: 'zen-protocol-test', system: 'Be precise',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], maxTokens: 64,
  } as unknown as GenerateOptions
}

function adapter(protocol: OpenCodeZenSettings['protocol'], entry: OpenCodeZenModelEntry, fetchFn: typeof fetch): OpenCodeZenAdapter {
  const settings = { ...defaultOpenCodeZenSettings(), protocol }
  return new OpenCodeZenAdapter(
    { read: async () => ({ apiKey: 'sk-zen-secret', authenticatedAt: 1 }) } as never,
    { read: async () => settings } as never,
    { fetchFn, catalog: { entriesNow: () => [entry] } as never },
  )
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function sse(events: unknown[]): Response {
  return new Response(events.map(event => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n').join(''), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
}

function unsupportedProtocol(status = 404): Response {
  return Response.json({ type: 'error', error: { type: 'unsupported_api', message: 'unsupported api protocol' } }, { status })
}

function chatStream(): Response {
  return sse([
    { choices: [{ delta: { content: 'fallback ok' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } },
    '[DONE]',
  ])
}

describe('OpenCode Zen line protocol selection', () => {
  it('strictly refuses fallback and performs only one request when upstream rejects the locked protocol', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => unsupportedProtocol(404))
    const failure = await collect(adapter('responses', modelEntry(), fetchMock).stream(request())).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(LlmError)
    const error = failure as LlmError & { code: string }
    expect(error.code).toBe('NOT_FOUND')
    expect(error.message).toContain('API protocol responses was selected manually')
    expect(error.message).toContain('upstream 404')
    expect(error.message).toContain('unsupported api protocol')
    expect(error.message).not.toContain('sk-zen-secret')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]![0])).toBe(OPENCODE_ZEN_RESPONSES_URL)
  })

  it('keeps compatibility fallback to chat only while the line is in automatic mode', async () => {
    const responses = [unsupportedProtocol(404), chatStream()]
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      const next = responses.shift()
      if (next === undefined) throw new Error('unexpected extra Zen request')
      return next
    })
    const chunks = await collect(adapter('auto', modelEntry(), fetchMock).stream(request()))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[0]![0])).toBe(OPENCODE_ZEN_RESPONSES_URL)
    expect(String(fetchMock.mock.calls[1]![0])).toBe(OPENCODE_ZEN_CHAT_URL)
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<string, unknown>
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)) as Record<string, unknown>
    expect(firstBody).toHaveProperty('input')
    expect(secondBody).toHaveProperty('messages')
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'fallback ok' })
    expect(chunks.find(chunk => chunk.type === 'usage')).toMatchObject({ usage: { inputTokens: 8, outputTokens: 5, cacheReadTokens: 4 } })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', replayState: { response: { provider: 'opencode-zen', protocol: 'openai-chat' } } })
  })

  it('uses the selected line protocol for the request, stream parser and reported usage', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => sse([
      { type: 'message_start', message: { id: 'msg_zen', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 12, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'selected ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]))
    const entry = modelEntry({ id: 'claude-sonnet-5-5', name: 'Claude Sonnet', protocol: 'responses' })
    const chunks = await collect(adapter('messages', entry, fetchMock).stream(request('claude-sonnet-5-5')))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]![0])).toBe(OPENCODE_ZEN_MESSAGES_URL)
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'claude-sonnet-5-5', stream: true })
    expect(body).not.toHaveProperty('input')
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'selected ok' })
    expect(chunks.find(chunk => chunk.type === 'usage')).toMatchObject({ usage: { inputTokens: 12, outputTokens: 3 } })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', replayState: { response: { provider: 'opencode-zen', protocol: 'messages' } } })
  })

  it('gzip-compresses large hosted model requests', async () => {
    const text = Array.from({ length: 500 }, (_, i) => '条目 ' + i + ': 工具结果与缓存前缀 ' + Math.imul(i, 2654435761)).join('\n')
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => sse([
      { type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed', response: { output: [], usage: { input_tokens: 12, output_tokens: 3 } } },
    ]))
    const big = { ...request(), messages: [{ role: 'user', content: [{ type: 'text', text }] }] } as unknown as GenerateOptions
    await collect(adapter('responses', modelEntry(), fetchFn).stream(big))
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const init = fetchFn.mock.calls[0]![1]!
    expect(new Headers(init.headers).get('content-encoding')).toBe('gzip')
    expect(new Headers(init.headers).has('content-length')).toBe(false)
    expect(init.body).toBeInstanceOf(Uint8Array)
    expect(gunzipSync(init.body as Uint8Array).toString('utf8')).toContain(JSON.stringify(text))
  })
})
