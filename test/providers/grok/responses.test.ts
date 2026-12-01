import { describe, expect, it } from 'vitest'
import { buildGrokResponsesRequest } from '../../../src/host/providers/grok/responses.ts'
import { parseResponsesStream } from '../../../src/host/providers/codex-chatgpt/responses-client.ts'
import { grokResponsesUrl } from '../../../src/host/providers/grok/types.ts'

describe('Grok Responses mapping', () => {
  it('maps tool calls and outputs into Responses input items', () => {
    const request = buildGrokResponsesRequest({
      model: 'grok-4.6',
      system: 'You are Grok.',
      sessionId: 'session-1',
      maxTokens: 4096,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'read it' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'checking' }, { type: 'tool-call', id: 'call_1', name: 'read', arguments: { path: 'a.txt' } }] },
        { role: 'user', source: { kind: 'tool' }, content: [{ type: 'text', text: 'contents', toolCallId: 'call_1' }] },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ],
      tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } }],
    } as never, undefined, { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: 'high' })
    expect(request).toMatchObject({
      model: 'grok-4.6', stream: true, store: false, instructions: 'You are Grok.', prompt_cache_key: 'session-1', max_output_tokens: 4096,
      reasoning: { effort: 'high' },
      tool_choice: 'auto', parallel_tool_calls: true,
    })
    expect(request.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'read it' }] },
      { role: 'assistant', content: 'checking' },
      { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"path":"a.txt"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'contents' },
      { role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
    ])
    expect(request.tools).toEqual([
      { type: 'function', name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} }, strict: false },
    ])
  })

  it('accepts the standard Responses SSE events that xAI returns', async () => {
    const body = [
      'data: {"type":"response.output_text.delta","delta":"hello","output_index":0,"item_id":"msg_1"}',
      '',
      'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"hello"}]}],"usage":{"input_tokens":10,"output_tokens":2,"input_tokens_details":{"cached_tokens":4}}}}',
      '',
      ''
    ].join('\n')
    const chunks = []
    for await (const chunk of parseResponsesStream(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))) chunks.push(chunk)
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hello')).toBe(true)
    expect(chunks.find(chunk => chunk.type === 'usage')).toMatchObject({
      usage: { inputTokens: 6, cacheReadTokens: 4, outputTokens: 2 },
    })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('uses the Responses endpoint on both upstreams', () => {
    expect(grokResponsesUrl(true)).toBe('https://cli-chat-proxy.grok.com/v1/responses')
    expect(grokResponsesUrl(false)).toBe('https://api.x.ai/v1/responses')
  })
})
