import { describe, expect, it } from 'vitest'
import {
  assertSub2ApiStreamComplete,
  buildSub2ApiChatRequest,
  closeSub2ApiChatStream,
  createSub2ApiChatStreamState,
  processSub2ApiStreamLine,
} from '../../../src/host/providers/sub2api/mapper.ts'
import { buildSub2ApiResponsesRequest } from '../../../src/host/providers/sub2api/mapper-responses.ts'
import { insertReasoningSeed, REASONING_SEED_EXCHANGES } from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import { modelEntry, settings } from './helpers.ts'

describe('Sub2API Chat mapper', () => {
  it('sends the known default reasoning effort on Responses and preserves an explicit choice', () => {
    const entry = modelEntry({
      id: 'gpt-6.3-astra',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningEffort: 'medium',
    })
    const base = {
      provider: 'sub2api',
      model: 'gpt-6.3-astra',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }
    const defaults = buildSub2ApiResponsesRequest(base as never, new Map(), entry, settings())
    expect(defaults.reasoning).toEqual({ effort: 'medium' })
    const explicit = buildSub2ApiResponsesRequest({ ...base, reasoningEffort: 'high' } as never, new Map(), entry, settings())
    expect(explicit.reasoning).toEqual({ effort: 'high' })
  })

  it('applies the configured default effort only when the model offers it', () => {
    const entry = modelEntry({
      id: 'gpt-6.3-astra',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    })
    const options = {
      provider: 'sub2api', model: 'gpt-6.3-astra',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }
    const configured = settings({ defaultReasoningEffort: 'high' })
    expect(buildSub2ApiResponsesRequest(options as never, new Map(), entry, configured).reasoning).toEqual({ effort: 'high' })
    expect(buildSub2ApiChatRequest(options as never, new Map(), entry, configured).reasoning_effort).toBe('high')
    // A global level the serving model does not expose falls back to that model's own default.
    expect(buildSub2ApiResponsesRequest(options as never, new Map(), entry, settings({ defaultReasoningEffort: 'max' })).reasoning).toEqual({ effort: 'medium' })
  })

  it('replays only seed reasoning as reasoning_content on the Chat wire', () => {
    const entry = modelEntry({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', vendor: 'deepseek', protocol: 'chat' })
    const messages = insertReasoningSeed([
      { role: 'system', content: [{ type: 'text', text: 'You are concise.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Fix the test.' }] },
    ], 'sub2api', 'deepseek-v4.1-flash')
    const body = buildSub2ApiChatRequest({
      provider: 'sub2api',
      model: 'deepseek-v4.1-flash',
      messages,
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
    } as never, new Map(), entry, settings())
    const assistants = (body.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
    expect(assistants.map(message => message.reasoning_content)).toEqual(
      REASONING_SEED_EXCHANGES.slice(0, 5).map(exchange => exchange.reasoning),
    )
    expect(JSON.stringify(assistants.map(message => message.content))).not.toContain(REASONING_SEED_EXCHANGES[0]!.reasoning)
  })
  it('drops unmarked historical reasoning instead of replaying it', () => {
    const entry = modelEntry({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', vendor: 'deepseek', protocol: 'chat' })
    const body = buildSub2ApiChatRequest({
      provider: 'sub2api',
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'You are concise.' }] },
        { role: 'assistant', content: [{ type: 'reasoning', text: 'unmarked historical thought' }], source: { kind: 'model', provider: 'sub2api', model: 'deepseek-v4.1-flash' } },
        { role: 'user', content: [{ type: 'text', text: 'Continue.' }] },
      ],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
    } as never, new Map(), entry, settings())
    expect(JSON.stringify(body.messages)).not.toContain('unmarked historical thought')
  })
  it('builds a Chat request with system, tools, assistant tool calls and tool results', () => {
    const options = {
      provider: 'sub2api',
      model: 'claude-sonnet-5',
      system: 'You are concise.',
      reasoningEffort: 'high',
      maxTokens: 2000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Read the file.' }] },
        { role: 'assistant', content: [
          { type: 'text', text: 'Reading.' },
          { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'hello' }] }] },
      ],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } }],
    } as never
    const body = buildSub2ApiChatRequest(options, new Map(), modelEntry(), settings())
    expect(body).toMatchObject({
      model: 'claude-sonnet-5',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 2000,
      reasoning_effort: 'high',
    })
    expect(body.messages).toEqual([
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: [{ type: 'text', text: 'Read the file.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Reading.' }], tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'hello' },
    ])
    expect(body.tools).toHaveLength(1)
    expect(body).not.toHaveProperty('prompt_cache_key')
    expect(body).not.toHaveProperty('cache_control')
  })

  it('parses text, reasoning, tool calls, cache usage and terminal state', () => {
    const state = createSub2ApiChatStreamState()
    const chunks = [
      ...processSub2ApiStreamLine('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}', state),
      ...processSub2ApiStreamLine('data: {"choices":[{"delta":{"content":"Hel"}}]}', state),
      ...processSub2ApiStreamLine('data: {"choices":[{"delta":{"content":"lo"}}]}', state),
      ...processSub2ApiStreamLine('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a\\"}"}}]},"finish_reason":"tool_calls"}]}', state),
      ...processSub2ApiStreamLine('data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":9,"prompt_tokens_details":{"cached_tokens":3,"cache_write_tokens":2},"completion_tokens_details":{"reasoning_tokens":4}}}', state),
      ...processSub2ApiStreamLine('data: [DONE]', state),
    ]
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('Hello')
    expect(chunks.some(chunk => chunk.type === 'reasoning-delta' && chunk.text === 'think')).toBe(true)
    expect(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' && chunk.block.name === 'read_file')).toBe(true)
    expect(chunks.find(chunk => chunk.type === 'usage')?.usage).toEqual({
      inputTokens: 95, outputTokens: 9, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 4,
    })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(() => assertSub2ApiStreamComplete(state)).not.toThrow()
  })

  it('rejects an incomplete or malformed stream instead of inventing a finish', () => {
    const state = createSub2ApiChatStreamState()
    expect(() => processSub2ApiStreamLine('data: {not-json}', state)).toThrow(/malformed streaming JSON/)
    const incomplete = createSub2ApiChatStreamState()
    expect(() => assertSub2ApiStreamComplete(incomplete)).toThrow(/terminal event/)
    closeSub2ApiChatStream(incomplete)
    expect(incomplete.finished).toBe(true)
  })

  it('renders a tool removal so retained declarations are explained', () => {
    const body = buildSub2ApiChatRequest({
      provider: 'sub2api',
      model: 'claude-sonnet-5',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Start.' }] },
        { role: 'developer', content: [{ type: 'tool-removal', toolName: 'read_file' }, { type: 'text', text: 'Continue.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Next.' }] },
      ],
    } as never, new Map(), modelEntry(), settings())
    const text = JSON.stringify(body.messages)
    expect(text).toContain('read_file')
    expect(text).toContain('no longer available')
    expect(text).toContain('Continue.')
  })

  it('renders a tool removal on the Responses wire too', () => {
    const body = buildSub2ApiResponsesRequest({
      provider: 'sub2api',
      model: 'gpt-6.3-astra',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Start.' }] },
        { role: 'developer', content: [{ type: 'tool-removal', toolName: 'read_file' }, { type: 'text', text: 'Continue.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Next.' }] },
      ],
    } as never, new Map(), modelEntry({ id: 'gpt-6.3-astra' }), settings())
    const text = JSON.stringify(body)
    expect(text).toContain('read_file')
    expect(text).toContain('no longer available')
    expect(text).toContain('Continue.')
  })
})
