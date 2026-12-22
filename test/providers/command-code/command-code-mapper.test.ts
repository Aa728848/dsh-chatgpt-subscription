import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { toToolCallId as ToolCallId } from '../../../src/host/common/brand-compat.ts'
import type { GenerateOptions, StreamChunk } from '../../../src/host/common/llm-compat.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND, normalizeGenerateOptions } from '../../../src/host/common/llm-compat.ts'
import {
  assertStreamComplete,
  buildAnthropicRequest,
  buildOpenAIRequest,
  buildRequest,
  buildResponsesRequest,
  closeStream,
  createStreamState,
  offloadOldestRequestImages,
  processAnthropicStreamLine,
  processOpenAIStreamLine,
  stripMetaSchema,
  thinkingBudgetFor,
} from '../../../src/host/providers/command-code/mapper.ts'

/** One SSE frame, encoded the way a real provider sends it. */
function frame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}`
}

function options(overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    provider: 'command-code',
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [
      // The harness MessageSourceMap has no catch-all `plugin` kind any more;
      // this package declares its own, and this contribution declares no form.
      { role: 'system', source: { kind: PLUGIN_MESSAGE_SOURCE_KIND }, content: [{ type: 'text', text: 'You are DSH.' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
    ],
    ...overrides,
  } as unknown as GenerateOptions
}

describe('Command Code request mapping', () => {
  it('builds an OpenAI chat-completions body with tools, stop, and reasoning effort', () => {
    const body = buildOpenAIRequest(options({
      reasoningEffort: 'max' as never,
      maxTokens: 4096,
      temperature: 0.2,
      stop: ['\n\n'],
      tools: [{ name: 'run_code', description: 'run', parameters: { $schema: 'x', type: 'object', properties: {} } }],
    }) as unknown as GenerateOptions)

    expect(body.model).toBe('deepseek/deepseek-v4.1-flash')
    expect(body.stream).toBe(true)
    expect(body.stream_options).toEqual({ include_usage: true })
    expect(body.max_tokens).toBe(4096)
    expect(body.max_completion_tokens).toBeUndefined()
    expect(body.reasoning_effort).toBe('max')
    expect(body.temperature).toBe(0.2)
    expect(body.stop).toEqual(['\n\n'])
    expect(body.messages).toEqual([
      { role: 'system', content: 'You are DSH.' },
      { role: 'user', content: 'hello' },
    ])
    expect((body.tools as Array<Record<string, unknown>>)[0]).toEqual({
      type: 'function',
      function: { name: 'run_code', description: 'run', parameters: { type: 'object', properties: {} } },
    })
    expect(body.tool_choice).toBe('auto')
  })

  it('uses max_completion_tokens for GPT-5 family models', () => {
    const body = buildOpenAIRequest(options({ model: 'gpt-5.6-sol', maxTokens: 4096 }) as unknown as GenerateOptions)
    expect(body.max_completion_tokens).toBe(4096)
    expect(body.max_tokens).toBeUndefined()
  })

  it('sends no output cap when the official registry declares none', () => {
    // The official registry declares a cap for ten of its models only. For the
    // rest it says the provider decides, so the request carries no cap at all:
    // a number invented here would either truncate the answer or be refused by
    // the provider.
    const body = buildOpenAIRequest(options({ model: 'deepseek/deepseek-v4.1-flash' }) as unknown as GenerateOptions)
    expect('max_tokens' in body).toBe(false)
    expect('max_completion_tokens' in body).toBe(false)
  })

  it('sends the output cap the official registry declares', () => {
    const body = buildOpenAIRequest(options({ model: 'z-ai/glm-5.3-flash' }) as unknown as GenerateOptions)
    expect(body.max_tokens).toBe(131_072)
    expect(body.max_completion_tokens).toBeUndefined()
  })

  it('sends an explicit output cap exactly as it was given', () => {
    const body = buildOpenAIRequest(options({ model: 'z-ai/glm-5.3-flash', maxTokens: 4096 }) as unknown as GenerateOptions)
    expect(body.max_tokens).toBe(4096)
  })

  it('leaves the Responses wire without a cap when none is declared', () => {
    const body = buildResponsesRequest(options({ model: 'deepseek/deepseek-v4.1-flash' }) as unknown as GenerateOptions)
    expect('max_output_tokens' in body).toBe(false)
  })

  it('projects tool results and assistant tool calls onto the OpenAI wire', () => {
    const body = buildOpenAIRequest(options({
      messages: [
        { role: 'assistant', source: { kind: 'model', provider: 'command-code', model: 'm' }, content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'let me look' },
          { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
        ] },
        { role: 'user', source: { kind: 'tool', callId: 'call_1' }, content: [
          { type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'contents' }] },
        ] },
      ],
    }) as unknown as GenerateOptions)

    expect(body.messages).toEqual([
      { role: 'assistant', content: 'let me look', tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_1', content: 'contents' },
    ])
  })

  it('builds an Anthropic messages body with a top-level system prompt', () => {
    const body = buildAnthropicRequest(options({
      model: 'claude-sonnet-4-6',
      temperature: 0.4,
      maxTokens: 8192,
      tools: [{ name: 'run_code', description: 'run', parameters: { type: 'object', properties: {} } }],
    }) as unknown as GenerateOptions)

    expect(body.model).toBe('claude-sonnet-4-6')
    expect(body.system).toEqual([
      { type: 'text', text: 'You are DSH.', cache_control: { type: 'ephemeral' } },
    ])
    expect(body.max_tokens).toBe(8192)
    expect(body.temperature).toBe(0.4)
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }])
    expect((body.tools as Array<Record<string, unknown>>)[0]).toEqual({
      name: 'run_code',
      description: 'run',
      input_schema: { type: 'object', properties: {} },
    })
    expect(body.thinking).toBeUndefined()
  })

  it('maps Anthropic tool results and tool calls onto content blocks and merges same-role turns', () => {
    const body = buildAnthropicRequest(options({
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'assistant', source: { kind: 'model', provider: 'command-code', model: 'm' }, content: [{ type: 'tool-call', id: 'toolu_1', name: 'read_file', arguments: '{"path":"a"}' }] },
        { role: 'user', source: { kind: 'tool', callId: 'toolu_1' }, content: [
          { type: 'tool-result', toolCallId: 'toolu_1', content: [{ type: 'text', text: 'contents' }] },
        ] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'and now?' }] },
      ],
    }) as unknown as GenerateOptions)

    expect(body.messages).toEqual([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a' } }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'contents' },
        { type: 'text', text: 'and now?' },
      ] },
    ])
  })

  it('projects a 0.1.7 tool-role result message identically on both wires', () => {
    // The harness now delivers the result as its own `role: 'tool'` message and
    // the adapter normalizes it; both generations must reach this same body.
    const messages = normalizeGenerateOptions({
      provider: 'command-code',
      model: 'deepseek/deepseek-v4.1-flash',
      messages: [
        createAssistantMessage({
          content: [{ type: 'tool-call', id: ToolCallId('call_1'), name: 'read_file', arguments: '{"path":"a"}' }],
          source: { provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' },
        }),
        createToolResultMessage({
          callId: ToolCallId('call_1'),
          content: [{ type: 'text', text: 'contents' }],
          isError: false,
        }),
      ],
    }).messages

    const openai = buildOpenAIRequest({ provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash', messages }) as unknown as GenerateOptions
    expect(openai.messages).toEqual([
      { role: 'assistant', content: '', tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_1', content: 'contents' },
    ])

    const anthropic = buildAnthropicRequest({ provider: 'command-code', model: 'claude-sonnet-4-6', messages }) as unknown as GenerateOptions
    expect(anthropic.messages).toEqual([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'contents' }] },
    ])
  })

  it('omits the reasoning field entirely when thinking is disabled', () => {
    // Command Code has no `none`/`off` level on either wire: the disabled level
    // is expressed by sending no reasoning field at all, which is what the
    // official CLI does for its own `off`. Sending the literal value would be
    // rejected, and on the Anthropic wire a thinking block must not appear.
    const openai = buildOpenAIRequest(options({
      reasoningEffort: 'none' as never,
    }) as unknown as GenerateOptions)
    expect(openai.reasoning_effort).toBeUndefined()
    expect('reasoning_effort' in openai).toBe(false)

    const anthropic = buildAnthropicRequest(options({
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'none' as never,
      maxTokens: 8192,
    }) as unknown as GenerateOptions)
    expect(anthropic.thinking).toBeUndefined()
    expect('thinking' in anthropic).toBe(false)
  })

  it('still sends an explicit level the model advertises', () => {
    // The guard above must not swallow real levels: `low` and `max` are both
    // part of the registry's ladder for this model.
    expect(buildOpenAIRequest(options({ reasoningEffort: 'low' as never }) as unknown as GenerateOptions).reasoning_effort).toBe('low')
    expect(buildOpenAIRequest(options({ reasoningEffort: 'max' as never }) as unknown as GenerateOptions).reasoning_effort).toBe('max')
    expect(buildAnthropicRequest(options({
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high' as never,
      maxTokens: 8192,
    }) as unknown as GenerateOptions).thinking).toEqual({ type: 'enabled', budget_tokens: 7168 })
  })

  it('keeps the visible answer its room under the cap', () => {
    // The budget is the one the level asks for, trimmed to leave the visible
    // answer its room under the cap, and never below the wire's own minimum.
    expect(thinkingBudgetFor('high', 8192)).toBe(7168)
    expect(thinkingBudgetFor('high', 2048)).toBe(1024)
    expect(thinkingBudgetFor('high', 1500)).toBeUndefined()
    expect(thinkingBudgetFor('max', 64_000)).toBe(32_768)
    expect(thinkingBudgetFor(undefined, 64_000)).toBeUndefined()
    // No cap means no budget: there is nothing to fit one into.
    expect(thinkingBudgetFor('high', undefined)).toBeUndefined()

    // The boundaries: a cap that cannot hold both the minimum budget and the
    // answer room gets no thinking at all, and one token short of the room is
    // already too small.
    expect(thinkingBudgetFor('high', 2047)).toBeUndefined()
    expect(thinkingBudgetFor('high', 1024)).toBeUndefined()

    // A large cap leaves the level's own budget untouched.
    expect(thinkingBudgetFor('high', 64_000)).toBe(16_384)
    expect(thinkingBudgetFor('max', 64_000)).toBe(32_768)

    // Whatever the cap, the answer keeps its room: a small cap must not leave
    // the visible answer a single token.
    for (const cap of [2048, 4096, 8192, 64_000]) {
      const budget = thinkingBudgetFor('high', cap)!
      expect(cap - budget).toBeGreaterThanOrEqual(1024)
    }

    const withThinking = buildAnthropicRequest(options({
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high' as never,
      maxTokens: 8192,
      temperature: 0.9,
    }) as unknown as GenerateOptions)
    expect(withThinking.thinking).toEqual({ type: 'enabled', budget_tokens: 7168 })
    // Thinking and an explicit temperature are mutually exclusive on this wire.
    expect(withThinking.temperature).toBeUndefined()
  })

  it('routes each model to the endpoint its format requires', () => {
    const openai = buildRequest(options(), 'openai')
    const anthropic = buildRequest(options({ model: 'claude-sonnet-4-6' }) as unknown as GenerateOptions, 'anthropic')
    expect(openai.messages).toBeDefined()
    expect(openai.system).toBeUndefined()
    expect(anthropic.system).toEqual([
      { type: 'text', text: 'You are DSH.', cache_control: { type: 'ephemeral' } },
    ])
    expect(anthropic.messages).toBeDefined()
  })

  it('marks the Anthropic system prompt cacheable and leaves the OpenAI wire alone', () => {
    // The official CLI sends its system prompt as an array of text blocks and
    // marks the cacheable one with `cache_control: { type: 'ephemeral' }`,
    // which is what puts the prompt into Anthropic's prompt cache. The
    // OpenAI-compatible wire keeps the plain system message: it has no
    // `prompt_cache_key` here, on purpose.
    const anthropic = buildAnthropicRequest(options({ model: 'claude-sonnet-4-6' }) as unknown as GenerateOptions)
    expect(anthropic.system).toEqual([
      { type: 'text', text: 'You are DSH.', cache_control: { type: 'ephemeral' } },
    ])

    const openai = buildOpenAIRequest(options({}) as unknown as GenerateOptions)
    expect('prompt_cache_key' in openai).toBe(false)
    expect(openai.messages).toEqual([
      { role: 'system', content: 'You are DSH.' },
      { role: 'user', content: 'hello' },
    ])
  })

  it('keeps the Anthropic wire within the output cap the format requires', () => {
    // The Anthropic Messages format requires `max_tokens`, so this wire cannot
    // leave the field out the way the OpenAI-compatible wire does. No Claude
    // model declares a cap, so the official default (64000) is what they are
    // called with, and the thinking budget is measured against it.
    const body = buildAnthropicRequest(options({ model: 'claude-sonnet-4-6' }) as unknown as GenerateOptions)
    expect(body.max_tokens).toBe(64_000)
    expect(buildAnthropicRequest(options({
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high' as never,
    }) as unknown as GenerateOptions).thinking).toEqual({ type: 'enabled', budget_tokens: 16_384 })
    // The answer keeps its room under that cap too.
    expect(64_000 - 16_384).toBeGreaterThanOrEqual(1024)
  })

  it('drops only the $schema keyword from a tool schema', () => {
    expect(stripMetaSchema({ $schema: 'x', type: 'object', required: ['a'] })).toEqual({ type: 'object', required: ['a'] })
  })
})

describe('Command Code image projection', () => {
  const imageOptions = {
    provider: 'command-code',
    model: 'claude-sonnet-4-6',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [
      { type: 'text', text: 'look' },
      { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 100 } },
    ] }],
  } as unknown as GenerateOptions

  it('inlines resolved images as data URLs on the OpenAI wire', () => {
    const images = new Map([['att-1', { kind: 'inline' as const, mediaType: 'image/png', data: 'AAAA' }]])
    const body = buildOpenAIRequest(imageOptions, images)
    expect(body.messages).toEqual([{ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] }])
  })

  it('inlines resolved images as base64 source blocks on the Anthropic wire', () => {
    const images = new Map([['att-1', { kind: 'inline' as const, mediaType: 'image/webp', data: 'BBBB' }]])
    const body = buildAnthropicRequest(imageOptions, images)
    expect(body.messages).toEqual([{ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'BBBB' } },
    ] }])
  })

  it('names an unreadable image instead of dropping it', () => {
    const images = new Map([['att-1', { kind: 'unavailable' as const }]])
    const body = buildAnthropicRequest(imageOptions, images)
    const blocks = (body.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content
    expect(blocks[1]!.type).toBe('text')
    expect(String(blocks[1]!.text)).toContain('image unavailable')
  })

  it('replays MiniMax M4 reasoning only for the same line and model', () => {
    const model = 'minimax/minimax-m4'
    const assistant = (sourceModel: string) => ({
      role: 'assistant',
      source: { kind: 'model', provider: 'command-code', model: sourceModel },
      content: [{ type: 'reasoning', text: 'm4 plan' }, { type: 'text', text: 'ok' }],
    })
    const body = buildOpenAIRequest(options({ model, messages: [assistant(model)] }))
    expect(body.messages).toContainEqual({ role: 'assistant', content: 'ok', reasoning_content: 'm4 plan' })
    const foreign = buildOpenAIRequest(options({ model, messages: [assistant('minimax/minimax-m2.7')] }))
    expect(foreign.messages).toContainEqual({ role: 'assistant', content: 'ok' })
  })

  it('offloads the oldest images once a request exceeds the byte budget', () => {
    const heavy = {
      provider: 'command-code',
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'a', bytes: 9 * 1024 * 1024 } }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'b', bytes: 9 * 1024 * 1024 } }] },
      ],
    } as unknown as GenerateOptions
    const offloaded = offloadOldestRequestImages(heavy)
    expect(offloaded).not.toBe(heavy)
    const first = offloaded.messages[0]!.content[0] as unknown as { type: string; text?: string }
    expect(first.type).toBe('text')
    expect(String(first.text)).toContain('image omitted')
    // Only enough oldest images are dropped to fit the budget; the byte estimate
    // comes from the durable references, so message 1 keeps its image block.
    expect((offloaded.messages[1]!.content[0] as unknown as { type: string }).type).toBe('image')
    expect(offloadOldestRequestImages(options({ messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'a', bytes: 10 } }] },
    ] }))).toBeDefined()
  })
})

describe('Command Code OpenAI stream decoding', () => {
  it('decodes reasoning, text, a tool call, usage, and the terminal finish', () => {
    const state = createStreamState('openai')
    const lines = [
      frame({ choices: [{ delta: { reasoning_content: 'let me think' } }] }),
      frame({ choices: [{ delta: { content: 'Hello' } }] }),
      frame({ choices: [{ delta: { content: ' world' } }] }),
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', function: { name: 'run_code', arguments: '{"code":' } }] } }] }),
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"1"}' } }] } }] }),
      frame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      frame({ choices: [], usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 40 },
        completion_tokens_details: { reasoning_tokens: 5 },
      } }),
      'data: [DONE]',
    ]
    const chunks: StreamChunk[] = []
    for (const line of lines) for (const chunk of processOpenAIStreamLine(line, state)) chunks.push(chunk)

    expect(chunks.filter((chunk) => chunk.type === 'block-start')).toHaveLength(3)
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => (chunk as { text: string }).text).join('')).toBe('Hello world')
    expect(chunks.filter((chunk) => chunk.type === 'reasoning-delta')).toHaveLength(1)
    const toolEnd = chunks.find((chunk) => chunk.type === 'block-end' && (chunk as { block: { type: string } }).block.type === 'tool-call') as { block: { arguments: string; name: string } }
    expect(toolEnd).toBeDefined()
    expect(toolEnd.block.arguments).toBe('{"code":"1"}')
    expect(toolEnd.block.name).toBe('run_code')
    const usage = chunks.find((chunk) => chunk.type === 'usage') as unknown as { usage: Record<string, number> }
    expect(usage.usage).toEqual({ inputTokens: 60, outputTokens: 20, cacheReadTokens: 40, reasoningTokens: 5 })
    expect(chunks[chunks.length - 1]).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(state.done).toBe(true)
  })

  it('splits a second parallel call that reuses index 0 with a different id', () => {
    const state = createStreamState('openai')
    const chunks: StreamChunk[] = []
    for (const line of [
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_00_a', function: { name: 'progress_update', arguments: '{"title":"x"}' } }] } }] }),
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_01_b', function: { name: 'code_run', arguments: '{"code":"1"}' } }] } }] }),
      frame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    ]) {
      for (const chunk of processOpenAIStreamLine(line, state)) chunks.push(chunk)
    }
    const tools = chunks
      .filter((chunk) => chunk.type === 'block-end')
      .map((chunk) => chunk.block)
      .filter((block) => block.type === 'tool-call')
    expect(tools).toHaveLength(2)
    expect(tools).toMatchObject([
      { type: 'tool-call', id: 'call_00_a', name: 'progress_update', arguments: '{"title":"x"}' },
      { type: 'tool-call', id: 'call_01_b', name: 'code_run', arguments: '{"code":"1"}' },
    ])
  })

  it('stops emitting once the stream has finished', () => {
    const state = createStreamState('openai')
    processOpenAIStreamLine(frame({ choices: [{ delta: { content: 'a' }, finish_reason: 'stop' }] }), state)
    expect(state.finished).toBe(false)
    const terminal = processOpenAIStreamLine('data: [DONE]', state)
    expect(terminal[terminal.length - 1]!.type).toBe('finish')
    expect(processOpenAIStreamLine(frame({ choices: [{ delta: { content: 'late' } }] }), state)).toEqual([])
  })

  it('refuses to treat a truncated stream as complete, then flushes it', () => {
    const state = createStreamState('openai')
    processOpenAIStreamLine(frame({ choices: [{ delta: { content: 'partial' } }] }), state)
    expect(() => assertStreamComplete(state)).toThrow(/terminal event/)
    const flushed = closeStream(state)
    expect(flushed[flushed.length - 1]).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })
})

describe('Command Code Anthropic stream decoding', () => {
  it('decodes text, thinking, a tool use, and usage', () => {
    const state = createStreamState('anthropic')
    const lines = [
      frame({ type: 'message_start', message: { usage: { input_tokens: 30, cache_read_input_tokens: 10, output_tokens: 1 } } }),
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }),
      frame({ type: 'content_block_stop', index: 0 }),
      frame({ type: 'content_block_start', index: 1, content_block: { type: 'text' } }),
      frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Answer' } }),
      frame({ type: 'content_block_stop', index: 1 }),
      frame({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'run_code' } }),
      frame({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"code":' } }),
      frame({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"1"}' } }),
      frame({ type: 'content_block_stop', index: 2 }),
      frame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } }),
      frame({ type: 'message_stop' }),
    ]
    const chunks: StreamChunk[] = []
    for (const line of lines) for (const chunk of processAnthropicStreamLine(line, state)) chunks.push(chunk)

    expect(chunks.filter((chunk) => chunk.type === 'block-start')).toHaveLength(3)
    expect(chunks.filter((chunk) => chunk.type === 'text-delta')).toHaveLength(1)
    expect(chunks.filter((chunk) => chunk.type === 'reasoning-delta')).toHaveLength(1)
    const args = chunks
      .filter((chunk) => chunk.type === 'tool-call-delta')
      .map((chunk) => (chunk as { argumentsDelta: string }).argumentsDelta)
      .join('')
    expect(args).toBe('{"code":"1"}')
    const toolEnd = chunks.find((chunk) => chunk.type === 'block-end' && (chunk as { block: { type: string } }).block.type === 'tool-call') as { block: { arguments: string; name: string } }
    expect(toolEnd.block.arguments).toBe('{"code":"1"}')
    expect(toolEnd.block.name).toBe('run_code')
    const usage = chunks.find((chunk) => chunk.type === 'usage') as unknown as { usage: Record<string, number> }
    expect(usage.usage).toEqual({ inputTokens: 30, outputTokens: 42, cacheReadTokens: 10 })
    expect(chunks[chunks.length - 1]).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('ignores non-data lines and surfaces a provider error event', () => {
    const state = createStreamState('anthropic')
    expect(processAnthropicStreamLine('event: message_start', state)).toEqual([])
    expect(processAnthropicStreamLine('', state)).toEqual([])
    expect(processAnthropicStreamLine('data: nonsense', state)).toEqual([])
    expect(() => processAnthropicStreamLine(frame({ type: 'error', error: { message: 'boom' } }), state)).toThrow(/boom/)
  })

  it('maps a length stop reason to max-tokens', () => {
    const state = createStreamState('anthropic')
    expect(processAnthropicStreamLine(frame({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }), state)).toEqual([])
    const terminal = processAnthropicStreamLine(frame({ type: 'message_stop' }), state)
    expect(terminal[terminal.length - 1]).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('ends a plain text block that stopped without a following content block', () => {
    const state = createStreamState('anthropic')
    processAnthropicStreamLine(frame({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }), state)
    const deltas = processAnthropicStreamLine(frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }), state)
    expect(deltas).toContainEqual({ type: 'text-delta', index: 0, text: 'hi' })
    const stopped = processAnthropicStreamLine(frame({ type: 'content_block_stop', index: 0 }), state)
    expect(stopped).toContainEqual({ type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } })
  })
})

describe('command-code 5.6 anthropic stop reasons', () => {
  it('maps schema_enforcement_failed to error beside tool_use and model_context_window_exceeded to max-tokens', async () => {
    const { createStreamState: createState, processAnthropicStreamLine: processLine } = await import('../../../src/host/providers/command-code/mapper.ts')
    const feedAll = (events: unknown[]) => {
      const st = createState('anthropic')
      const out: Array<{ type: string; reason?: { kind?: string } }> = []
      for (const ev of events) out.push(...(processLine('data: ' + JSON.stringify(ev), st) as unknown as typeof out))
      return out.find(c => c.type === 'finish')?.reason
    }
    const base = [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'Bash', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":' } },
    ]
    expect(feedAll([
      ...base,
      { type: 'message_delta', delta: { stop_reason: 'schema_enforcement_failed' } },
      { type: 'message_stop' },
    ])).toMatchObject({ kind: 'error' })
    expect(feedAll([
      { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' } },
      { type: 'message_stop' },
    ])).toEqual({ kind: 'max-tokens' })
  })
})
