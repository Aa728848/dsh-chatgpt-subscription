import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '../../../src/host/common/llm-compat.ts'
import {
  parseOpenCodeZenModelEntries,
  parsePersistedOpenCodeZenModelEntries,
  persistedOpenCodeZenModelEntries,
  type OpenCodeZenModelEntry,
} from '../../../src/host/providers/opencode-zen/model-catalog.ts'
import type { OpenCodeZenSettings } from '../../../src/host/providers/opencode-zen/token-store.ts'
import { buildOpenCodeZenResponsesRequest, streamOpenCodeZenResponses } from '../../../src/host/providers/opencode-zen/mapper-responses.ts'
import { buildOpenCodeZenMessagesRequest, createOpenCodeZenMessagesDriver } from '../../../src/host/providers/opencode-zen/mapper-messages.ts'
import { isOpenCodeZenProtocolUnsupported } from '../../../src/host/providers/opencode-zen/protocol.ts'
import { readOpenCodeZenUsageMetadata } from '../../../src/host/providers/opencode-zen/mapper-shared.ts'

function settings(): OpenCodeZenSettings {
  return { enabled: true, enabledModelIds: null, selectionVersion: 2, contextWindowOverrides: {}, defaultReasoningEffort: null, protocol: 'auto' }
}

function entry(overrides: Partial<OpenCodeZenModelEntry> = {}): OpenCodeZenModelEntry {
  return {
    id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', description: null, canonicalId: null,
    contextWindow: 400_000, maxOutputTokens: 32_000, reasoningEfforts: ['low', 'medium', 'high'],
    supportsTools: true, supportsImages: true, free: false, protocol: 'responses',
    ...overrides,
  }
}

function options(model = 'gpt-5.6-terra', reasoningEffort = 'high'): GenerateOptions {
  return {
    provider: 'opencode-zen', model, sessionId: 'session-1', system: 'Be precise',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'call' }] }],
    tools: [{ name: 'probe', description: 'probe', parameters: { type: 'object', properties: {} } }],
    reasoningEffort, maxTokens: 123,
  } as never
}
function event(value: unknown): string { return 'data: ' + JSON.stringify(value) + '\n\n' }
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('OpenCode Zen wire shapes', () => {
  it('carries every shape its listing can name', () => {
    const entries = parseOpenCodeZenModelEntries([
      { id: 'gpt-x', type: 'chat', api: { responses: {} }, limit: { context: 200_000, output: 8_000 } },
      { id: 'claude-x', type: 'chat', api: { messages: {} } },
      { id: 'dual', type: 'chat', api: { 'chat-completions': {}, responses: {} } },
    ])!
    expect(entries.map(model => [model.id, model.protocol])).toEqual([
      ['gpt-x', 'responses'],
      ['claude-x', 'messages'],
      ['dual', 'chat-completions'],
    ])
    // The writer and the reader are one codec: a snapshot of the new shapes must round-trip.
    expect(parsePersistedOpenCodeZenModelEntries(persistedOpenCodeZenModelEntries(entries))).toEqual(entries)
  })

  it('maps a Responses request from the transcript, not from the model name', () => {
    const body = buildOpenCodeZenResponsesRequest(options(), new Map(), entry(), settings())
    expect(body).toMatchObject({
      model: 'gpt-5.6-terra', stream: true, instructions: 'Be precise',
      max_output_tokens: 123, reasoning: { effort: 'high', summary: 'auto' },
    })
    expect(body.tools).toMatchObject([{ type: 'function', name: 'probe', strict: false }])
    expect(body).not.toHaveProperty('prompt_cache_key')
  })

  it('reads the Responses stream and tags the finish with this line and shape', async () => {
    const response = new Response([
      event({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'probe', arguments: '' } }),
      event({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: JSON.stringify({ x: 1 }) }),
      event({ type: 'response.completed', response: { output: [{ id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'probe', arguments: JSON.stringify({ x: 1 }) }], usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 6 } } } }),
    ].join(''), { status: 200 })
    let usage: ReturnType<typeof readOpenCodeZenUsageMetadata> = null
    const chunks = await collect(streamOpenCodeZenResponses(response, new AbortController().signal, undefined, next => { if (next !== null) usage = next }))
    expect(chunks.some(chunk => chunk.type === 'tool-call-delta' && chunk.argumentsDelta === JSON.stringify({ x: 1 }))).toBe(true)
    expect(chunks.find(chunk => chunk.type === 'finish')).toMatchObject({
      reason: { kind: 'tool-calls' },
      replayState: { response: { provider: 'opencode-zen', protocol: 'responses' } },
    })
    expect(usage).toMatchObject({ inputTokens: 4, outputTokens: 4, cacheReadTokens: 6 })
  })

  it('maps a Messages request with the strict max_tokens the shape requires', () => {
    const body = buildOpenCodeZenMessagesRequest(options('claude-sonnet-5-5'), new Map(), entry({ id: 'claude-sonnet-5-5', protocol: 'messages' }), settings())
    expect(body).toMatchObject({ model: 'claude-sonnet-5-5', stream: true, system: 'Be precise' })
    expect(typeof body.max_tokens).toBe('number')
    expect(body.max_tokens as number).toBeGreaterThan(0)
    expect(body.tools).toMatchObject([{ name: 'probe' }])
  })

  it('preserves Claude 5.6 server-default medium and forwards xhigh/max as adaptive effort', () => {
    const claude = entry({ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', contextWindow: 1_000_000, maxOutputTokens: 128_000, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], protocol: 'messages' })
    const automatic = buildOpenCodeZenMessagesRequest({ ...options('claude-opus-5-6'), reasoningEffort: undefined } as GenerateOptions, new Map(), claude, settings())
    expect(automatic.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(automatic).not.toHaveProperty('output_config')
    expect(automatic).not.toHaveProperty('temperature')
    for (const effort of ['xhigh', 'max'] as const) {
      const explicit = buildOpenCodeZenMessagesRequest(options('claude-opus-5-6', effort), new Map(), claude, settings())
      expect(explicit.output_config, effort).toEqual({ effort })
      expect(explicit.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
      expect(explicit).not.toHaveProperty('temperature')
    }
  })

  it('reads the Messages stream and replays its own tool_use blocks', () => {
    const driver = createOpenCodeZenMessagesDriver()
    const chunks = [
      ...driver.process(event({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_1', name: 'probe', input: {} } }).trim()),
      ...driver.process(event({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ x: 1 }) } }).trim()),
      ...driver.process(event({ type: 'content_block_stop', index: 0 }).trim()),
      ...driver.process(event({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } }).trim()),
      ...driver.process(event({ type: 'message_stop' }).trim()),
    ]
    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish).toMatchObject({
      reason: { kind: 'tool-calls' },
      replayState: { response: { provider: 'opencode-zen', protocol: 'messages' } },
    })
    const continued = buildOpenCodeZenMessagesRequest({
      ...options('claude-sonnet-5-5'),
      messages: [
        { role: 'assistant', content: [], source: { kind: 'model', replayState: finish?.replayState } },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'done' }] }] },
      ],
    } as never, new Map(), entry({ id: 'claude-sonnet-5-5', protocol: 'messages' }), settings())
    expect(continued.messages).toMatchObject([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'probe' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'done' }] },
    ])
  })

  it('counts usage the same way for all three envelopes', () => {
    expect(readOpenCodeZenUsageMetadata({ prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 6 } }))
      .toMatchObject({ inputTokens: 4, outputTokens: 4, cacheReadTokens: 6 })
    expect(readOpenCodeZenUsageMetadata({ input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 }))
      .toMatchObject({ inputTokens: 5, outputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 3 })
    // Absent is not zero: a body with no usage at all must read as unmeasured.
    expect(readOpenCodeZenUsageMetadata({})).toBeNull()
  })

  it('falls back to chat only when the shape itself is refused', () => {
    expect(isOpenCodeZenProtocolUnsupported(404, 'unknown endpoint')).toBe(true)
    expect(isOpenCodeZenProtocolUnsupported(405, '')).toBe(true)
    expect(isOpenCodeZenProtocolUnsupported(400, 'unsupported api')).toBe(true)
    // A context-length refusal belongs to the caller: retrying it on another shape would hide it.
    expect(isOpenCodeZenProtocolUnsupported(400, 'maximum context length is 128000 tokens')).toBe(false)
    expect(isOpenCodeZenProtocolUnsupported(404, 'model not found')).toBe(false)
    expect(isOpenCodeZenProtocolUnsupported(429, '')).toBe(false)
  })
})
