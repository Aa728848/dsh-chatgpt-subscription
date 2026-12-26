import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CODEX_RESPONSES_URL, PLUGIN_VERSION } from '../../../src/compat.ts'
import { CodexChatGptAdapter } from '../../../src/host/providers/codex-chatgpt/adapter.ts'
import { PrefixRequestCoordinator } from '../../../src/host/common/prefix-request-coordinator.ts'
import { OAuthService } from '../../../src/host/providers/codex-chatgpt/oauth-service.ts'
import { ResponsesClient, parseResponsesStream } from '../../../src/host/providers/codex-chatgpt/responses-client.ts'
import { MemoryTokenStore } from '../../../src/host/infra/storage/token-store.ts'

describe('Codex cold prefix coordination', () => {
  it('groups the actual developer prefix without session ids, including Lite tool declarations', async () => {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'test-token', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 })
    const fetchFn = vi.fn<typeof fetch>(async () => sse([{ type: 'response.completed', response: {} }]))
    const client = new ResponsesClient(new OAuthService(store), { readImage: async () => { throw new Error('unused') } }, { fetchFn })
    const acquire = vi.spyOn(PrefixRequestCoordinator.prototype, 'acquire')
    const key = async (sessionId: string, useResponsesLite: boolean, toolName = 'lookup', system = 'base instructions') => {
      await collect(client.stream({
        provider: 'codex-chatgpt', model: 'gpt-6.2-sol', system, sessionId,
        messages: [{ role: 'user', content: [{ type: 'text', text: sessionId }] }],
        tools: [{ name: toolName, description: 'Look up details', parameters: { type: 'object' } }],
      } as unknown as GenerateOptions, () => ({ useResponsesLite, contextWindow: null, autoCompactTokenLimit: null, compHash: null })))
      return acquire.mock.lastCall?.[0]
    }
    try {
      const standard = await key('standard-a', false)
      expect(standard).toEqual(expect.any(String))
      expect(await key('standard-b', false)).toBe(standard)
      expect(await key('standard-c', false, 'lookup', 'different base')).not.toBe(standard)
      const lite = await key('lite-a', true)
      expect(lite).toEqual(expect.any(String))
      expect(lite).not.toBe(standard)
      expect(await key('lite-b', true)).toBe(lite)
      expect(await key('lite-c', true, 'other_tool')).not.toBe(lite)
    } finally {
      acquire.mockRestore()
    }
  })
})

describe('user-agent version', () => {
  it('reports the version package.json ships', () => {
    // The constant is hand-maintained, so nothing but this assertion keeps it from
    // reporting a release that never existed.
    const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version?: string }
    expect(PLUGIN_VERSION).toBe(manifest.version)
  })
})

describe('Responses streaming', () => {
  it.each([
    ['server_error', 'SERVER_ERROR'],
    ['upstream_stream_read_error', 'SERVER_ERROR'],
    ['UPSTREAM_STREAM_READ_ERROR', 'SERVER_ERROR'],
    ['rate_limit_exceeded', 'RATE_LIMIT'],
    ['context_length_exceeded', 'CONTEXT_WINDOW_EXCEEDED'],
    ['invalid_request_error', 'INVALID_REQUEST_ERROR'],
    ['invalid_api_key', 'INVALID_API_KEY'],
  ])('preserves a top-level %s error instead of replacing it with a generic failure', async (code, expected) => {
    await expect(collect(parseResponsesStream(sse([
      { type: 'error', code, message: 'service detail' },
    ])))).rejects.toMatchObject({ code: expected, message: 'service detail' })
  })

  it('does not settle a pending tool call after an upstream read interruption', async () => {
    const chunks: StreamChunk[] = []
    const run = async () => {
      for await (const chunk of parseResponsesStream(sse([
        { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc', call_id: 'call', name: 'lookup', arguments: '{}' } },
        { type: 'response.failed', response: { error: { code: 'upstream_stream_read_error', message: 'Upstream response stream was interrupted' } } },
      ]))) chunks.push(chunk)
    }
    await expect(run()).rejects.toMatchObject({ code: 'SERVER_ERROR' })
    expect(chunks.some(c => c.type === 'block-end' || c.type === 'finish')).toBe(false)
  })

  it('prioritizes explicit nested rejection and does not retry unknown message-only errors', async () => {
    await expect(collect(parseResponsesStream(sse([
      { type: 'response.failed', code: 'server_error', response: { error: { code: 'invalid_request', message: 'invalid input' } } },
    ])))).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'invalid input' })
    await expect(collect(parseResponsesStream(sse([
      { type: 'error', message: 'bad request' },
    ])))).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'bad request' })
  })

  it.each(['response.failed', 'error'])('normalizes context overflow in %s', async type => {
    const error = { code: 'context_length_exceeded', message: 'input rejected' }
    await expect(collect(parseResponsesStream(sse([
      type === 'error' ? { type, error } : { type, response: { error } },
    ])))).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' })
  })

  it('assembles text, reasoning, usage and a JSON-safe tool call', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.reasoning_summary_text.delta', delta: 'think' },
      { type: 'response.output_text.delta', delta: 'hello' },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"path":' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '"a"}' },
      { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 1, arguments: '{"path":"a"}' },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' } },
      { type: 'response.completed', response: { usage: { input_tokens: 12, input_tokens_details: { cached_tokens: 2 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } } } },
    ])))
    expect(chunks).toContainEqual({ type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' } })
    expect(chunks).toContainEqual({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, reasoningTokens: 3 } })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('reconstructs replay data when the stream omits a completed output item', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_partial', call_id: 'call_partial', name: 'shell', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_partial', output_index: 0, delta: '{"command":"pwd"}' },
      { type: 'response.completed', response: {} },
    ])))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      replayState: {
        response: {
          outputItems: [{ type: 'function_call', call_id: 'call_partial', name: 'shell', arguments: '{"command":"pwd"}' }],
        },
      },
    })
  })

  it('merges tool deltas by output_index when item ids are omitted or inconsistent', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.added', output_index: 4,
        item: { type: 'function_call', id: 'fc_added', call_id: 'call_added', name: 'bash', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', output_index: 4, delta: '{"command":' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_stale', output_index: 4, delta: '"p' },
      { type: 'response.function_call_arguments.delta', call_id: 'call_added', delta: 'wd"}' },
      { type: 'response.completed', response: {} },
    ])))

    const call = { type: 'tool-call', id: 'call_added', name: 'bash', arguments: '{"command":"pwd"}' }
    expect(chunks.filter((chunk) => chunk.type === 'block-start' && chunk.blockType === 'tool-call')).toHaveLength(1)
    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([{ type: 'block-end', index: 0, block: call }])
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'tool-calls' },
      replayState: { response: { outputItems: [{ type: 'function_call', call_id: 'call_added', name: 'bash', arguments: '{"command":"pwd"}' }] } },
    })
  })

  it('adopts a late output item into the index-only slot its arguments already opened', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"x":1}' },
      {
        type: 'response.output_item.added', output_index: 2,
        item: { type: 'function_call', id: 'fc_late', call_id: 'call_late', name: 'lookup', arguments: '' },
      },
      { type: 'response.completed', response: {} },
    ])))

    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_late', name: 'lookup', arguments: '{"x":1}' } },
    ])
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'tool-calls' } })
  })

  it('prefers the response output slot over a conflicting call_id on a delta', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_file', arguments: '{"path":"a"}' },
      },
      {
        type: 'response.output_item.added', output_index: 1,
        item: { type: 'function_call', id: 'fc_bash', call_id: 'call_bash', name: 'bash', arguments: '' },
      },
      {
        type: 'response.function_call_arguments.delta', item_id: 'fc_stale', call_id: 'call_read',
        output_index: 1, delta: '{"command":"pwd"}',
      },
      { type: 'response.completed', response: {} },
    ])))

    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_read', name: 'read_file', arguments: '{"path":"a"}' } },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_bash', name: 'bash', arguments: '{"command":"pwd"}' } },
    ])
  })

  it('keeps arguments in their bound output slots when item ids cross over on deltas', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_file', arguments: '' },
      },
      {
        type: 'response.output_item.added', output_index: 1,
        item: { type: 'function_call', id: 'fc_bash', call_id: 'call_bash', name: 'bash', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_bash', output_index: 0, delta: '{"path":"a"}' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_read', output_index: 1, delta: '{"command":"pwd"}' },
      { type: 'response.completed', response: {} },
    ])))

    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_read', name: 'read_file', arguments: '{"path":"a"}' } },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_bash', name: 'bash', arguments: '{"command":"pwd"}' } },
    ])
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'tool-calls' },
      replayState: { response: { outputItems: [
        { type: 'function_call', call_id: 'call_read', name: 'read_file', arguments: '{"path":"a"}' },
        { type: 'function_call', call_id: 'call_bash', name: 'bash', arguments: '{"command":"pwd"}' },
      ] } },
    })
  })

  it('opens a separate slot when a new output index reuses a bound call item id', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_file', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_read', output_index: 0, delta: '{"path":"a"}' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_read', output_index: 1, delta: '{"command":' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_bash', output_index: 1, delta: '"pwd"}' },
      {
        type: 'response.output_item.done', output_index: 1,
        item: { type: 'function_call', id: 'fc_bash', call_id: 'call_bash', name: 'bash', arguments: '{"command":"pwd"}' },
      },
      { type: 'response.completed', response: {} },
    ])))

    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_read', name: 'read_file', arguments: '{"path":"a"}' } },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_bash', name: 'bash', arguments: '{"command":"pwd"}' } },
    ])
    const finish = chunks.at(-1)
    expect(finish).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    const outputItems = (finish as { replayState: { response: { outputItems: unknown[] } } }).replayState.response.outputItems
    expect(outputItems).toHaveLength(2)
    expect(outputItems).toEqual(expect.arrayContaining([
      { type: 'function_call', call_id: 'call_read', name: 'read_file', arguments: '{"path":"a"}' },
      { type: 'function_call', id: 'fc_bash', call_id: 'call_bash', name: 'bash', arguments: '{"command":"pwd"}' },
    ]))
  })

  it('keeps a valid call in replay when an invalid slot reuses its call id', async () => {
    const metadata = { type: 'reasoning', id: 'rs_terminal', summary: [] }
    const validItem = {
      type: 'function_call', id: 'fc_good', call_id: 'call_shared', name: 'bash', arguments: '{"command":"pwd"}',
    }
    const invalidItem = {
      type: 'function_call', id: 'fc_junk', call_id: 'call_shared', name: '', arguments: '{bad',
    }
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'fc_good', call_id: 'call_shared', name: 'bash', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_good', output_index: 0, delta: '{"command":"pwd"}' },
      {
        type: 'response.function_call_arguments.delta', item_id: 'fc_junk', call_id: 'call_shared',
        output_index: 1, delta: '{bad',
      },
      { type: 'response.output_item.done', output_index: 1, item: invalidItem },
      { type: 'response.completed', response: { output: [metadata, validItem, invalidItem] } },
    ])))

    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_shared', name: 'bash', arguments: '{"command":"pwd"}' } },
    ])
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'tool-calls' },
      replayState: { response: { outputItems: [metadata, validItem] } },
    })
  })

  it('does not replay an invalid item that reuses a valid item id with its own call id', async () => {
    const metadata = { type: 'reasoning', id: 'rs_reused_id', summary: [] }
    const validItem = {
      type: 'function_call', id: 'fc_good', call_id: 'call_good', name: 'bash', arguments: '{"command":"pwd"}',
    }
    const invalidItem = {
      type: 'function_call', id: 'fc_good', call_id: 'call_junk', name: '', arguments: '{bad',
    }
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'fc_good', call_id: 'call_good', name: 'bash', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_good', output_index: 0, delta: '{"command":"pwd"}' },
      {
        type: 'response.function_call_arguments.delta', item_id: 'fc_good', call_id: 'call_junk',
        output_index: 1, delta: '{bad',
      },
      { type: 'response.output_item.done', output_index: 1, item: invalidItem },
      { type: 'response.completed', response: { output: [metadata, validItem, invalidItem] } },
    ])))

    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_good', name: 'bash', arguments: '{"command":"pwd"}' } },
    ])
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'tool-calls' },
      replayState: { response: { outputItems: [metadata, validItem] } },
    })
  })

  it('drops an unnamed invalid slot while keeping a valid parallel call and its replay', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'fc_good', call_id: 'call_good', name: 'bash', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_good', output_index: 0, delta: '{"command":"pwd"}' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_junk', output_index: 9, delta: '{"broken":' },
      {
        type: 'response.output_item.done', output_index: 9,
        item: { type: 'function_call', id: 'fc_junk', name: '', arguments: '{"broken":' },
      },
      { type: 'response.completed', response: {} },
    ])))

    const call = { type: 'tool-call', id: 'call_good', name: 'bash', arguments: '{"command":"pwd"}' }
    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([{ type: 'block-end', index: 0, block: call }])
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'tool-calls' },
      replayState: { response: { outputItems: [{ type: 'function_call', call_id: 'call_good', name: 'bash', arguments: '{"command":"pwd"}' }] } },
    })
  })

  it('drops a malformed parallel tool slot without losing the valid call', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'fc_good', call_id: 'call_good', name: 'read_file', arguments: '{"path":"a"}' },
      },
      {
        type: 'response.output_item.added', output_index: 1,
        item: { type: 'function_call', id: 'fc_bad', call_id: 'call_bad', name: 'shell', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_bad', output_index: 1, delta: '{"command":' },
      { type: 'response.completed', response: {} },
    ])))

    expect(chunks.filter((chunk) => chunk.type === 'block-end')).toEqual([
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_good', name: 'read_file', arguments: '{"path":"a"}' } },
    ])
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'tool-calls' } })
  })

  it('reports bounded slot diagnostics when an unnamed tool is the only call', async () => {
    const failure = await collect(parseResponsesStream(sse([
      { type: 'response.function_call_arguments.delta', item_id: 'fc_bad', output_index: 2, delta: '{bad' },
      { type: 'response.completed', response: {} },
    ]))).catch((error: unknown) => error)

    expect(failure).toMatchObject({ code: 'INVALID_TOOL_ARGUMENTS' })
    const message = (failure as Error).message
    expect(message).toContain('tool (unnamed)')
    expect(message).toContain('output_index 2')
    expect(message).toContain('arguments length 4 chars')
    expect(message).not.toContain('{bad')
  })

  it('streams Linux bash tool calls without changing their name or arguments', async () => {
    const argumentsJson = '{"command":"pwd && uname -s","description":"Inspect Linux host"}'
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.done', output_index: 0,
        item: { type: 'function_call', id: 'fc_bash', call_id: 'call_bash', name: 'bash', arguments: argumentsJson },
      },
      { type: 'response.completed', response: {} },
    ])))

    expect(chunks).toContainEqual({
      type: 'block-end', index: 0,
      block: { type: 'tool-call', id: 'call_bash', name: 'bash', arguments: argumentsJson },
    })
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'tool-calls' } })
  })
  it('preserves native sandbox controls despite legacy hidden-name arguments', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      {
        type: 'response.output_item.done', output_index: 0,
        item: {
          type: 'function_call', id: 'fc_pwsh', call_id: 'call_pwsh', name: 'pwsh',
          arguments: '{"command":"git status","description":"Show status","sandbox_permissions":"workspace-write","justification":""}',
        },
      },
      { type: 'response.completed', response: {} },
    ]), undefined, new Set(['pwsh'])))
    const argumentsJson = '{"command":"git status","description":"Show status","sandbox_permissions":"workspace-write","justification":""}'
    expect(chunks).toContainEqual({
      type: 'block-end', index: 0,
      block: { type: 'tool-call', id: 'call_pwsh', name: 'pwsh', arguments: argumentsJson },
    })
    expect(chunks.at(-1)).toMatchObject({
      replayState: {
        response: {
          outputItems: [{ type: 'function_call', call_id: 'call_pwsh', name: 'pwsh', arguments: argumentsJson }],
        },
      },
    })
  })

  it('never emits a completed tool call for malformed JSON arguments', async () => {
    const emitted: StreamChunk[] = []
    await expect((async () => {
      for await (const chunk of parseResponsesStream(sse([
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_bad', call_id: 'call_bad', name: 'shell', arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_bad', output_index: 0, delta: '{bad' },
        { type: 'response.completed', response: {} },
      ]))) emitted.push(chunk)
    })()).rejects.toMatchObject({ code: 'INVALID_TOOL_ARGUMENTS' })
    expect(emitted.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')).toBe(false)
  })

  it('handles SSE JSON split across byte chunks and ignores unknown events', async () => {
    const body = 'data: {"type":"unknown.event"}\n\ndata: {"type":"response.output_text.delta","delta":"split"}\n\ndata: {"type":"response.completed","response":{}}\n\n'
    const bytes = new TextEncoder().encode(body)
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 57))
        controller.enqueue(bytes.slice(57, 91))
        controller.enqueue(bytes.slice(91))
        controller.close()
      },
    }))
    const chunks = await collect(parseResponsesStream(response))
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'split' })
  })

  it('publishes the first visible summary before ordinary text without waiting for the batch threshold', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.reasoning_summary_text.delta', delta: '' },
      { type: 'response.reasoning_summary_text.delta', delta: 'first' },
      { type: 'response.output_text.delta', delta: 'answer' },
      { type: 'response.completed', response: {} },
    ])))
    expect(chunks.filter(c => c.type === 'reasoning-delta' || c.type === 'text-delta').map(c => c.text)).toEqual(['first', 'answer'])
  })

  it('adopts summary text from any completion layer, once per part, even after a partial delta', async () => {
    const part = { type: 'summary_text', text: 'first' }
    const item = { type: 'reasoning', id: 'rs_1', summary: [part], encrypted_content: 'opaque' }
    const events = [
      { type: 'response.reasoning_summary_text.delta', item_id: item.id, delta: 'fir' },
      { type: 'response.reasoning_summary_text.done', item_id: item.id, text: part.text },
      { type: 'response.reasoning_summary_part.done', item_id: item.id, part },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { output: [item] } },
    ]
    for (let mask = 0; mask < 32; mask++) {
      const frames = events.filter((_, index) => mask & (1 << index))
      if (!(mask & 16)) frames.push({ type: 'response.completed', response: { output: [] } })
      const chunks = await collect(parseResponsesStream(sse(frames)))
      const expected = mask === 0 ? '' : mask === 1 ? 'fir' : 'first'
      expect(chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join(''), String(mask)).toBe(expected)
      expect(chunks.filter(c => c.type === 'block-end').map(c => c.block)).toEqual(expected ? [{ type: 'reasoning', text: expected }] : [])
    }
  })

  it('keeps distinct summary parts, ignores private content, and caps terminal-only summaries', async () => {
    const item = { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'two' }, { type: 'summary_text', text: 'three' }] }
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, delta: 'one' },
      { type: 'response.reasoning_summary_text.done', item_id: 'rs_2', output_index: 1, summary_index: 0, text: 'two' },
      { type: 'response.output_item.done', output_index: 1, item },
      { type: 'response.completed', response: { output: [
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'one' }] }, item,
        { type: 'reasoning', encrypted_content: 'opaque', content: [{ type: 'reasoning_text', text: 'private' }], summary: [{ type: 'summary_text', text: 'z'.repeat(20_000) }] },
      ] } },
    ])))
    const text = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
    expect(text.replace(/\s/g, '')).toMatch(/^onetwothreezz/)
    expect(text).not.toMatch(/opaque|private/)
    expect(text).toContain('Reasoning summary truncated')
    expect(text.length).toBeLessThan(12_100)
  })

  it('throttles and truncates large reasoning streams before they reach the UI', async () => {
    const events = Array.from({ length: 120 }, () => ({
      type: 'response.reasoning_summary_text.delta',
      delta: 'x'.repeat(200),
    }))
    const chunks = await collect(parseResponsesStream(sse([
      ...events,
      { type: 'response.completed', response: {} },
    ])))
    const deltas = chunks.filter((chunk) => chunk.type === 'reasoning-delta')
    const end = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'reasoning')

    expect(deltas.length).toBeLessThan(40)
    expect(end).toBeDefined()
    expect(end?.type === 'block-end' && end.block.type === 'reasoning' ? end.block.text : '').toContain('Reasoning summary truncated')
    expect(end?.type === 'block-end' && end.block.type === 'reasoning' ? end.block.text.length : 0).toBeLessThan(12_100)
  })

  it('rejects provider failures, premature EOF, and cancellation', async () => {
    await expect(collect(parseResponsesStream(sse([{ type: 'response.failed', response: { error: { code: 'bad', message: 'failed upstream' } } }])))).rejects.toThrow('failed upstream')
    await expect(collect(parseResponsesStream(sse([{ type: 'response.output_text.delta', delta: 'partial' }])))).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' })
    const controller = new AbortController()
    controller.abort(new DOMException('cancelled', 'AbortError'))
    await expect(collect(parseResponsesStream(sse([]), controller.signal))).rejects.toMatchObject({ name: 'AbortError' })
  })

  it.each(['gpt-5.6-sol', 'gpt-6-astra'])('uses the fixed backend, refreshes once on 401, and preserves %s', async (model) => {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'old', refreshToken: 'refresh', accountId: 'acct', expiresAt: Date.now() + 3_600_000 })
    const tokenFetch = vi.fn(async () => Response.json({ access_token: 'fresh', refresh_token: 'refresh', expires_in: 3600 }))
    const oauth = new OAuthService(store, { fetchFn: tokenFetch as typeof fetch })
    const responseFetch = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(sse([{ type: 'response.completed', response: { usage: { input_tokens: 0, output_tokens: 0 } } }]))
    const client = new ResponsesClient(oauth, { readImage: async () => { throw new Error('unused') } }, { fetchFn: responseFetch as typeof fetch })
    await collect(client.stream({ provider: 'codex-chatgpt', model, messages: [], sessionId: 'session-a' } as unknown as GenerateOptions))
    expect(responseFetch).toHaveBeenCalledTimes(2)
    expect(tokenFetch).toHaveBeenCalledTimes(1)
    expect(responseFetch.mock.calls[0]?.[0]).toBe(CODEX_RESPONSES_URL)
    const second = responseFetch.mock.calls[1]?.[1] as RequestInit
    expect(JSON.parse(String(second.body)).model).toBe(model)
    expect(second.headers).toMatchObject({ authorization: 'Bearer fresh', 'chatgpt-account-id': 'acct', originator: 'codex_cli_rs' })
    expect((second.headers as Record<string, string>)['session-id']).toMatch(/^dsh-[a-f0-9]{32}$/)
    expect((second.headers as Record<string, string>)['user-agent']).toContain(`dsh-chatgpt-subscription/${PLUGIN_VERSION}`)
    oauth.dispose()
  })

  it('does not retry a second 401 and cannot use credentials after logout', async () => {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'old', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 })
    const oauth = new OAuthService(store, {
      fetchFn: async () => Response.json({ access_token: 'fresh', refresh_token: 'refresh', expires_in: 3600 }),
    })
    const responseFetch = vi.fn(async () => new Response('', { status: 401 }))
    const client = new ResponsesClient(oauth, { readImage: async () => { throw new Error('unused') } }, { fetchFn: responseFetch as typeof fetch })
    const options = { provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions
    await expect(collect(client.stream(options))).rejects.toMatchObject({ code: 'AUTH' })
    expect(responseFetch).toHaveBeenCalledTimes(2)
    await oauth.logout()
    responseFetch.mockClear()
    await expect(collect(client.stream(options))).rejects.toMatchObject({ code: 'not-authenticated' })
    expect(responseFetch).not.toHaveBeenCalled()
    oauth.dispose()
  })

  it('retries a pre-TLS disconnect before any request reaches ChatGPT', async () => {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 })
    const oauth = new OAuthService(store)
    let calls = 0
    const responseFetch = vi.fn(async () => {
      calls += 1
      if (calls <= 2) {
        throw new TypeError('fetch failed', {
          cause: new Error('Client network socket disconnected before secure TLS connection was established'),
        })
      }
      return sse([{ type: 'response.completed', response: { usage: { input_tokens: 0, output_tokens: 0 } } }])
    })
    const client = new ResponsesClient(oauth, { readImage: async () => { throw new Error('unused') } }, { fetchFn: responseFetch as typeof fetch })

    const chunks = await collect(client.stream({ provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions))

    expect(responseFetch).toHaveBeenCalledTimes(3)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    oauth.dispose()
  })

  it('caps pre-connection retries and reports the proxy/TLS checkpoint', async () => {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 })
    const oauth = new OAuthService(store)
    const responseFetch = vi.fn(async () => {
      throw new TypeError('fetch failed', {
        cause: new Error('Client network socket disconnected before secure TLS connection was established'),
      })
    })
    const client = new ResponsesClient(oauth, { readImage: async () => { throw new Error('unused') } }, { fetchFn: responseFetch as typeof fetch })

    await expect(collect(client.stream({ provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions)))
      .rejects.toMatchObject({
        code: 'NETWORK',
        message: expect.stringContaining('The request never reached ChatGPT. Check the network, proxy/VPN/TUN'),
      })
    expect(responseFetch).toHaveBeenCalledTimes(3)
    oauth.dispose()
  })

  it('does not replay an ambiguous failure that may have reached ChatGPT', async () => {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 })
    const oauth = new OAuthService(store)
    const responseFetch = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: new Error('other side closed') })
    })
    const client = new ResponsesClient(oauth, { readImage: async () => { throw new Error('unused') } }, { fetchFn: responseFetch as typeof fetch })

    await expect(collect(client.stream({ provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions)))
      .rejects.toMatchObject({ code: 'NETWORK' })
    expect(responseFetch).toHaveBeenCalledTimes(1)
    oauth.dispose()
  })

  it('sends service_tier priority when fastMode option returns true', async () => {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'test-token', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 })
    const oauth = new OAuthService(store, { fetchFn: vi.fn() as typeof fetch })
    const responseFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(body.service_tier).toBe('priority')
      return sse([{ type: 'response.completed', response: { usage: { input_tokens: 0, output_tokens: 0 } } }])
    })
    const client = new ResponsesClient(
      oauth,
      { readImage: async () => { throw new Error('unused') } },
      { fetchFn: responseFetch as typeof fetch, fastMode: () => true },
    )
    await collect(client.stream({ provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions))
    expect(responseFetch).toHaveBeenCalledTimes(1)
    oauth.dispose()
  })

  it('correctly handles interleaved progress text followed by a tool call in the same turn', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.output_text.delta', delta: '我会按刚才的优先级执行：先修改文件...' },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_edit', call_id: 'call_edit', name: 'edit_file', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_edit', output_index: 1, delta: '{"path":"src/index.ts"}' },
      { type: 'response.function_call_arguments.done', item_id: 'fc_edit', output_index: 1, arguments: '{"path":"src/index.ts"}' },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_edit', call_id: 'call_edit', name: 'edit_file', arguments: '{"path":"src/index.ts"}' } },
      { type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 30 } } },
    ])))

    expect(chunks).toContainEqual({ type: 'block-start', index: 0, blockType: 'text' })
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: '我会按刚才的优先级执行：先修改文件...' })
    expect(chunks).toContainEqual({ type: 'block-end', index: 0, block: { type: 'text', text: '我会按刚才的优先级执行：先修改文件...' } })
    expect(chunks).toContainEqual({ type: 'block-start', index: 1, blockType: 'tool-call' })
    expect(chunks).toContainEqual({ type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_edit', name: 'edit_file', arguments: '{"path":"src/index.ts"}' } })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('preserves established tool identity across empty or null delta events', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"path":' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, call_id: '', name: null, delta: '"src/index.ts"}' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: null, name: '', arguments: '{"path":"src/index.ts"}' } },
      { type: 'response.completed', response: {} },
    ])))

    expect(chunks).toContainEqual({
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"src/index.ts"}' },
    })
  })

  it('maps server overloaded error stream events to SERVER_ERROR code', async () => {
    await expect((async () => {
      for await (const chunk of parseResponsesStream(sse([
        { type: 'response.failed', response: { error: { message: 'Our servers are currently overloaded. Please try again later.' } } },
      ]))) {
        expect(chunk).toBeDefined()
      }
    })()).rejects.toMatchObject({
      code: 'SERVER_ERROR',
      message: expect.stringContaining('overloaded'),
    })
  })

  it('falls back to candidate model when original model returns 404', async () => {
    const store = new MemoryTokenStore()
    await store.save({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    })
    const oauth = new OAuthService(store)
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []

    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      calls.push({ url: String(url), body })
      if (body.model === 'gpt-5.6-sol') {
        return new Response('model not found', { status: 404 })
      }
      return sse([
        { type: 'response.output_text.delta', delta: 'fallback hello' },
        { type: 'response.completed', response: {} },
      ])
    })

    const client = new ResponsesClient(oauth, { readImage: async () => { throw new Error('unused') } }, { fetchFn })
    const chunks = await collect(client.stream({
      provider: 'codex-chatgpt',
      model: 'gpt-5.6-sol',
      messages: [],
    } as unknown as GenerateOptions))

    expect(calls).toHaveLength(2)
    expect(calls[0].body.model).toBe('gpt-5.6-sol')
    expect(calls[1].body.model).toBe('gpt-5.6-terra')
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'fallback hello' })
  })
})

describe('Codex incomplete responses', () => {
  it('maps a budget-exhausted incomplete response to max-tokens and drops its complete and truncated tool calls', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_full', call_id: 'call_full', name: 'read_file', arguments: '{"path":"a"}' } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_partial', call_id: 'call_partial', name: 'shell', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_partial', output_index: 1, delta: '{"command":"pwd' },
      {
        type: 'response.incomplete',
        response: {
          incomplete_details: { reason: 'max_output_tokens' },
          output: [{ type: 'function_call', call_id: 'call_full', name: 'read_file', arguments: '{"path":"a"}' }],
        },
      },
    ])))
    // A truncated tool call must not even fail the turn on its invalid JSON:
    // the answer was cut short, so the call is unanswered and simply dropped.
    expect(chunks.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')).toBe(false)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
    expect(chunks.at(-1)).toMatchObject({ replayState: { response: { outputItems: [] } } })
  })

  it('maps max_messages to a max-tokens finish', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_messages' } } },
    ])))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it.each([
    ['no incomplete_details', {}],
    ['a null incomplete_details', { incomplete_details: null }],
    ['a null reason', { incomplete_details: { reason: null } }],
  ])('maps %s to a max-tokens finish', async (_label, response) => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.incomplete', response },
    ])))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('finishes a steered incomplete response as a stop without executing or replaying its tool call', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_steer', call_id: 'call_steer', name: 'read_file', arguments: '{"path":"a"}' } },
      {
        type: 'response.incomplete',
        response: {
          incomplete_details: { reason: 'steered' },
          output: [{ type: 'function_call', call_id: 'call_steer', name: 'read_file', arguments: '{"path":"a"}' }],
        },
      },
    ])))
    expect(chunks.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')).toBe(false)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(chunks.at(-1)).toMatchObject({ replayState: { response: { outputItems: [] } } })
  })

  it('reports a content-filtered incomplete response with the provider code', async () => {
    await expect(collect(parseResponsesStream(sse([
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' }, error: { message: 'blocked by policy' } } },
    ])))).rejects.toMatchObject({ code: 'CONTENT_FILTER' })
  })

  it('reports an unknown incomplete reason with the raw reason and message preserved', async () => {
    const failure = await collect(parseResponsesStream(sse([
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'server_busy' }, error: { message: 'upstream said no' } } },
    ]))).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'PROVIDER_INCOMPLETE' })
    expect((failure as Error).message).toContain('server_busy')
    expect((failure as Error).message).toContain('upstream said no')
  })

  it('leaves a completed response untouched', async () => {
    const chunks = await collect(parseResponsesStream(sse([
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_ok', call_id: 'call_ok', name: 'read_file', arguments: '{"path":"a"}' } },
      { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'call_ok', name: 'read_file', arguments: '{"path":"a"}' }] } },
    ])))
    expect(chunks).toContainEqual({
      type: 'block-end', index: 0,
      block: { type: 'tool-call', id: 'call_ok', name: 'read_file', arguments: '{"path":"a"}' },
    })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(chunks.at(-1)).toMatchObject({
      replayState: {
        response: {
          outputItems: [{ type: 'function_call', call_id: 'call_ok', name: 'read_file', arguments: '{"path":"a"}' }],
        },
      },
    })
  })
})

describe('Responses conversation continuity', () => {
  it('sends a stable prompt cache key and replays turn state on the next turn', async () => {
    // Both are the backend's own continuation mechanisms: the cache key lets it
    // reuse the prompt prefix, and the turn state lets it resume the turn
    // instead of re-ingesting the whole history. Neither is a correctness
    // input, so a backend that stops sending turn state must simply stop the
    // replay rather than have a stale value sent.
    const store = new MemoryTokenStore()
    await store.save({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    })
    const oauth = new OAuthService(store)
    const seen: Array<{ body: Record<string, unknown>; turnState: string | null }> = []

    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      seen.push({
        body: JSON.parse(String(init?.body)),
        turnState: headers.get('x-codex-turn-state'),
      })
      return new Response(
        'data: ' + JSON.stringify({ type: 'response.completed', response: {} }) + '\n\n',
        { headers: { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'turn-abc' } },
      )
    })

    const client = new ResponsesClient(
      oauth,
      { readImage: async () => { throw new Error('unused') } },
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
    const options = {
      provider: 'codex-chatgpt',
      model: 'gpt-6-sol',
      sessionId: 'conversation-1',
      messages: [{ role: 'user', content: 'hi' }],
    } as unknown as GenerateOptions

    await collect(client.stream(options))
    await collect(client.stream(options))

    // Routing state is scoped to one turn, so a later turn never receives the
    // previous turn's token; the cache key is the per-conversation part.
    expect(seen[0]!.turnState).toBeNull()
    expect(seen[1]!.turnState).toBeNull()
    // A cache key is present on both turns and identical across them, which is
    // what makes the prefix reusable.
    expect(typeof seen[0]!.body.prompt_cache_key).toBe('string')
    expect(seen[1]!.body.prompt_cache_key).toBe(seen[0]!.body.prompt_cache_key)
  })

  it('stops replaying turn state once the backend stops sending it', async () => {
    const store = new MemoryTokenStore()
    await store.save({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    })
    const oauth = new OAuthService(store)
    const turnStates: Array<string | null> = []
    let call = 0

    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      call += 1
      turnStates.push(new Headers(init?.headers).get('x-codex-turn-state'))
      return new Response(
        'data: ' + JSON.stringify({ type: 'response.completed', response: {} }) + '\n\n',
        {
          headers: {
            'content-type': 'text/event-stream',
            // Only the first response carries the header.
            ...(call === 1 ? { 'x-codex-turn-state': 'turn-abc' } : {}),
          },
        },
      )
    })

    const client = new ResponsesClient(
      oauth,
      { readImage: async () => { throw new Error('unused') } },
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
    const options = {
      provider: 'codex-chatgpt',
      model: 'gpt-6-sol',
      sessionId: 'conversation-1',
      messages: [{ role: 'user', content: 'hi' }],
    } as unknown as GenerateOptions

    await collect(client.stream(options))
    await collect(client.stream(options))
    await collect(client.stream(options))

    // With nothing left to replay, a later turn simply sends no token: the old
    // cross-turn carry-over is gone, so only the opt-in retry path can resend it.
    expect(turnStates).toEqual([null, null, null])
  })
})

describe('Codex stream failure classification', () => {
  function severedStream(cause: unknown, events: unknown[] = [], onSevered?: () => void): Response {
    const encoder = new TextEncoder()
    let sent = 0
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent < events.length) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[sent++]!)}\n\n`))
          return
        }
        onSevered?.()
        controller.error(new TypeError('terminated', { cause }))
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  }

  it('classifies severed shared streams and never reopens a settled response', async () => {
    await expect(collect(parseResponsesStream(severedStream('socket')))).rejects.toMatchObject({ code: 'TRANSPORT' })
    const chunks = await collect(parseResponsesStream(severedStream('socket', [
      { type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed', response: {} },
    ])))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    await expect(collect(parseResponsesStream(sse([
      { type: 'response.completed', response: { status: 'failed', error: { code: 'upstream_stream_read_error' } } },
    ])))).rejects.toMatchObject({ code: 'SERVER_ERROR' })
  })

  it('resumes a dropped background response from the last stored event without duplicating output', async () => {
    const observedIds: string[] = []
    let settled = 0
    const resume = vi.fn(async (responseId: string, after: number) => {
      expect(responseId).toBe('resp_background')
      expect(after).toBe(2)
      return sse([
        { type: 'response.output_text.delta', delta: ' world', sequence_number: 5 },
        { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello world' }] }] }, sequence_number: 6 },
      ])
    })
    const chunks = await collect(parseResponsesStream(severedStream('socket', [
      { type: 'response.created', response: { id: 'resp_background' }, sequence_number: 0 },
      { type: 'keepalive', sequence_number: 1 },
      { type: 'response.output_text.delta', delta: 'hello', sequence_number: 2 },
    ]), undefined, new Set(), undefined, undefined, {
      onResponseId: id => { observedIds.push(id) },
      onResponseSettled: () => { settled += 1 },
      resumeResponseStream: resume,
    }))
    expect(resume).toHaveBeenCalledTimes(1)
    expect(observedIds).toEqual(['resp_background'])
    expect(settled).toBe(1)
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '').join('')).toBe('hello world')
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  async function codexClient(response: Response): Promise<ResponsesClient> {
    const store = new MemoryTokenStore()
    await store.save({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    })
    const fetchFn = vi.fn(async () => response)
    return new ResponsesClient(
      new OAuthService(store),
      { readImage: async () => { throw new Error('unused') } },
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
  }

  function requestOptions(signal?: AbortSignal): GenerateOptions {
    return {
      provider: 'codex-chatgpt',
      model: 'gpt-6-sol',
      sessionId: 'conversation-1',
      messages: [{ role: 'user', content: 'hi' }],
      ...(signal === undefined ? {} : { signal }),
    } as unknown as GenerateOptions
  }

  it('reports a severed response body as a transport failure that keeps its cause', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    const client = await codexClient(severedStream(reset, [{ type: 'response.output_text.delta', delta: 'partial' }]))

    const emitted: StreamChunk[] = []
    // The delta reaches the caller first, so the connection dies with output
    // already on the wire — the shape a long turn actually fails in.
    const failure = await collectFailure(async () => {
      for await (const chunk of client.stream(requestOptions())) emitted.push(chunk)
    })

    expect(emitted).toContainEqual({ type: 'text-delta', index: 0, text: 'partial' })
    // TRANSPORT, not UNKNOWN: UNKNOWN is absent from this route's retryable
    // codes, which is what let one dropped connection end the turn outright.
    expect(failure).toMatchObject({ code: 'TRANSPORT' })
    // The cause survives into the persisted message, so the report says what
    // happened instead of only that the body ended.
    expect(failure.message).toContain('terminated')
    expect(failure.message).toContain('ECONNRESET')
  })

  it('keeps a severed body retryable under the policy this route declares', async () => {
    const closed = new Error('other side closed')
    const client = await codexClient(severedStream(closed))

    const failure = await collectFailure(async () => {
      for await (const chunk of client.stream(requestOptions())) expect(chunk).toBeDefined()
    })

    const policy = new CodexChatGptAdapter({ stream: () => { throw new Error('unused') } } as never)
      .providerRetryPolicy()
    expect(policy.mode === 'normal' && policy.retryableCodes.includes(failure.code)).toBe(true)
  })

  it('keeps an audio service outage retryable under the policy this route declares', async () => {
    const message = 'Audio processing is temporarily unavailable. Please try again.'
    const client = await codexClient(sse([
      { type: 'response.created', response: { id: 'resp_audio', status: 'in_progress' } },
      { type: 'response.failed', response: { id: 'resp_audio', status: 'failed', error: { code: 'audio_processing_unavailable', message } } },
    ]))

    const failure = await collectFailure(async () => {
      for await (const chunk of client.stream(requestOptions())) expect(chunk).toBeDefined()
    })

    const policy = new CodexChatGptAdapter({ stream: () => { throw new Error('unused') } } as never)
      .providerRetryPolicy()
    expect(policy.mode === 'normal' && policy.retryableCodes.includes(failure.code)).toBe(true)
    // Once the retries run out, the report still says what failed.
    expect(failure.message).toBe(message)
  })

  it('leaves a caller abort reported as an abort rather than a transport fault', async () => {
    const caller = new AbortController()
    const aborted = new DOMException('This operation was aborted', 'AbortError')
    const client = await codexClient(severedStream(
      aborted,
      [{ type: 'response.output_text.delta', delta: 'partial' }],
      () => caller.abort(),
    ))

    const failure = await collectFailure(async () => {
      for await (const chunk of client.stream(requestOptions(caller.signal))) expect(chunk).toBeDefined()
    })

    expect(failure.code).toBe('ABORTED')
  })

  it('passes an in-band provider verdict through with the code the stream gave it', async () => {
    const client = await codexClient(sse([
      { type: 'response.failed', response: { error: { message: 'Rate limit reached for this model.', code: 'rate_limit' } } },
    ]))

    const failure = await collectFailure(async () => {
      for await (const chunk of client.stream(requestOptions())) expect(chunk).toBeDefined()
    })

    expect(failure.code).toBe('RATE_LIMIT')
  })
})

/** The `LlmError` one failing stream rejected with, with the chunks beside it. */
async function collectFailure(run: () => Promise<void>): Promise<{ code: string; message: string }> {
  try {
    await run()
  } catch (error) {
    return error as { code: string; message: string }
  }
  throw new Error('the stream was expected to fail')
}

function sse(events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = []
  for await (const chunk of iterable) result.push(chunk)
  return result
}

describe('Codex idle watchdog counts transport activity', () => {
  const IDLE_BUDGET_MS = 250
  const FRAME_GAP_MS = 60

  /** 把若干 SSE 帧按固定间隔推入，第一帧立即到达，之后每帧间隔远小于阈值。 */
  function pacedStream(frames: string[], gapMs: number = FRAME_GAP_MS): Response {
    const encoder = new TextEncoder()
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const [index, frame] of frames.entries()) {
          if (index > 0) await new Promise((resolve) => setTimeout(resolve, gapMs))
          controller.enqueue(encoder.encode(frame))
        }
        controller.close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  }

  function frame(event: unknown): string {
    return `data: ${JSON.stringify(event)}\n\n`
  }

  async function clientFor(response: Response): Promise<ResponsesClient> {
    const store = new MemoryTokenStore()
    await store.save({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    })
    const fetchFn = vi.fn(async () => response)
    return new ResponsesClient(
      new OAuthService(store),
      { readImage: async () => { throw new Error('unused') } },
      { fetchFn: fetchFn as unknown as typeof fetch, codexStreamIdleTimeoutMs: IDLE_BUDGET_MS },
    )
  }

  function requestOptions(): GenerateOptions {
    return {
      provider: 'codex-chatgpt',
      model: 'gpt-6-sol',
      sessionId: 'conversation-1',
      messages: [{ role: 'user', content: 'hi' }],
    } as unknown as GenerateOptions
  }

  it('finishes normally when only status frames arrive and nothing is displayable', async () => {
    const frames = Array.from({ length: 8 }, () => frame({ type: 'response.in_progress' }))
    frames.push(frame({ type: 'response.completed', response: {} }))
    const client = await clientFor(pacedStream(frames))

    const chunks = await collect(client.stream(requestOptions()))

    // 整个流的时长（约 480ms）超过阈值，但每一帧都证明连接活着。
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('finishes normally when reasoning was truncated and summaries keep arriving', async () => {
    const frames = [frame({ type: 'response.reasoning_summary_text.delta', delta: 'x'.repeat(13_000) })]
    // 截断之后每个 delta 都不再产出可见 chunk，只有 block-end 才有内容。
    for (let index = 0; index < 6; index += 1) {
      frames.push(frame({ type: 'response.reasoning_summary_text.delta', delta: 'y'.repeat(200) }))
    }
    frames.push(frame({ type: 'response.in_progress' }))
    frames.push(frame({ type: 'response.completed', response: {} }))
    const client = await clientFor(pacedStream(frames))

    const chunks = await collect(client.stream(requestOptions()))

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    // 证明修的是「接收层活动」而不是去掉摘要上限：截断行为原样保留。
    const end = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    const text = end?.type === 'block-end' && end.block.type === 'reasoning' ? end.block.text : ''
    expect(text).toContain('Reasoning summary truncated')
    expect(text.length).toBeLessThan(12_100)
  })

  it('still reports TIMEOUT when no frame arrives at all', async () => {
    // 反向护栏：连接真的死了就必须超时，不能因为放宽计时而永远挂着。
    const silent = new Response(new ReadableStream<Uint8Array>({ start() { /* 什么都不发，也不关闭 */ } }), {
      headers: { 'content-type': 'text/event-stream' },
    })
    const client = await clientFor(silent)

    const failure = await collectFailure(async () => {
      for await (const chunk of client.stream(requestOptions())) expect(chunk).toBeDefined()
    })

    expect(failure.code).toBe('TIMEOUT')
    expect(failure.message).toContain(`stream idle timeout after ${IDLE_BUDGET_MS}ms`)
  })
})
