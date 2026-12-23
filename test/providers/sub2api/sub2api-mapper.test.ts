import { describe, expect, it } from 'vitest'
import {
  assertSub2ApiStreamComplete,
  buildSub2ApiChatRequest,
  closeSub2ApiChatStream,
  createSub2ApiChatStreamState,
  processSub2ApiStreamLine,
} from '../../../src/host/providers/sub2api/mapper.ts'
import { buildSub2ApiResponsesRequest } from '../../../src/host/providers/sub2api/mapper-responses.ts'
import { buildSub2ApiGeminiRequest } from '../../../src/host/providers/sub2api/mapper-gemini.ts'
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
    expect(defaults.reasoning).toEqual({ effort: 'medium', summary: 'auto' })
    const explicit = buildSub2ApiResponsesRequest({ ...base, reasoningEffort: 'high' } as never, new Map(), entry, settings())
    expect(explicit.reasoning).toEqual({ effort: 'high', summary: 'auto' })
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
    expect(buildSub2ApiResponsesRequest(options as never, new Map(), entry, configured).reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(buildSub2ApiChatRequest(options as never, new Map(), entry, configured).reasoning_effort).toBe('high')
    // A global level the serving model does not expose falls back to that model's own default.
    expect(buildSub2ApiResponsesRequest(options as never, new Map(), entry, settings({ defaultReasoningEffort: 'max' })).reasoning).toEqual({ effort: 'medium', summary: 'auto' })
  })

  it.each(['gpt-6.2-astra', 'openai/gpt-6.2-astra'])('keeps the developer prefix cacheable on %s across turns', id => {
    const entry = modelEntry({ id, vendor: 'openai', protocol: 'responses', reasoningEfforts: ['high'], defaultReasoningEffort: 'high' })
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'question' }] }]
    const build = (history: typeof messages) => buildSub2ApiResponsesRequest({
      provider: 'sub2api', model: id, system: 'stable', messages: history,
    } as never, new Map(), entry, settings())
    const first = build(messages)
    const next = build([...messages, { role: 'developer', content: [{ type: 'text', text: 'current' }] }])
    expect(first.model).toBe(id)
    expect(first.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(first.instructions).toBeUndefined()
    expect(first.input).toMatchObject([{ role: 'developer', content: [{ text: 'stable' }] }, { role: 'user' }])
    expect(next.input).toEqual(first.input)
    expect(next.instructions).toBe('current')
  })

  it('selects the GPT-6.3 profile with short progress guidance and no stale batch narration', () => {
    const entry = modelEntry({ id: 'gpt-6.3-astra', vendor: 'openai', protocol: 'responses' })
    const body = buildSub2ApiResponsesRequest({
      provider: 'sub2api', model: 'gpt-6.3-astra', system: 'stable',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
    } as never, new Map(), entry, settings())
    const developer = (body.input as Array<{ role?: string; content?: Array<{ text?: string }> }>)[0]
    const text = developer?.content?.[0]?.text ?? ''
    expect(developer?.role).toBe('developer')
    expect(text).toContain('Follow repository conventions.')
    expect(text).toContain('never bypass permissions, approvals, sandbox restrictions, or explicit user instructions')
    expect(text).toContain('or weaken tests to manufacture success')
    expect(text).toContain('Send the user a 1–2 sentence update before starting and at natural checkpoints')
    expect(text).not.toContain('smallest COMPLETE change')
    expect(text).not.toContain('user-visible assistant text update')
  })
  it.each(['gpt-5.3-codex-spark', 'gpt-6.3-astra:free', 'gpt-6.9-private', 'deepseek-v4-pro', 'custom/gpt-6.3-astra'])('does not infer summary support for %s', id => {
    const body = buildSub2ApiResponsesRequest({ model: id, reasoningEffort: 'high', messages: [] } as never, new Map(), modelEntry({ id }), settings())
    expect(body.reasoning).toEqual({ effort: 'high' })
  })

  it('sends prompt_cache_key only for OpenAI models on the Responses wire', () => {
    const options = { provider: 'sub2api', model: 'deepseek-v4.1-flash', messages: [] }
    const deepseek = buildSub2ApiResponsesRequest(options as never, new Map(), modelEntry({ id: 'deepseek-v4.1-flash', vendor: 'deepseek', protocol: 'responses' }), settings(), undefined, 'cache-key')
    expect(deepseek).not.toHaveProperty('prompt_cache_key')
    const gpt = buildSub2ApiResponsesRequest({ ...options, model: 'gpt-6.3-astra' } as never, new Map(), modelEntry({ id: 'gpt-6.3-astra', vendor: 'openai', protocol: 'responses' }), settings(), undefined, 'cache-key')
    expect(gpt.prompt_cache_key).toBe('cache-key')
  })

  it('does not ask for a summary on auxiliary or non-reasoning requests', () => {
    const entry = modelEntry({ id: 'gpt-5.4', reasoningEfforts: ['medium'], defaultReasoningEffort: 'medium' })
    const build = (extra: object) => buildSub2ApiResponsesRequest({ model: entry.id, messages: [], ...extra } as never, new Map(), entry, settings())
    expect(build({ purpose: 'title' }).reasoning).toEqual({ effort: 'medium' })
    expect(build({ reasoningEffort: 'none' }).reasoning).toBeUndefined()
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

  it('rejects forcing Gemini on a reasoning model instead of silently dropping its effort', () => {
    const entry = modelEntry({ id: 'gpt-6.3-astra', protocol: 'responses', reasoningEfforts: ['low', 'high'] })
    const options = { provider: 'sub2api', model: entry.id, reasoningEffort: 'high', messages: [] }
    expect(() => buildSub2ApiGeminiRequest(options as never, new Map(), entry, settings())).toThrow(/cannot use the Gemini protocol with reasoning effort/)
    const explicitDefault = settings({ defaultReasoningEffort: 'high' })
    expect(() => buildSub2ApiGeminiRequest({ ...options, reasoningEffort: undefined } as never, new Map(), entry, explicitDefault)).toThrow(/cannot use the Gemini protocol/)
  })
})
