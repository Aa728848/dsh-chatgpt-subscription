import { describe, expect, it } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '../../../src/host/common/llm-compat.ts'
import { buildOpenCodeGoChatRequest, assertOpenCodeGoStreamComplete, createOpenCodeGoChatStreamState, openCodeGoPlanFromBillingSource, processOpenCodeGoStreamLine } from '../../../src/host/providers/opencode-go/mapper.ts'
import { classifyOpenCodeGoFailure } from '../../../src/host/providers/opencode-go/adapter.ts'
import { opencodeGoSessionId } from '../../../src/host/providers/opencode-go/types.ts'
import { credential, modelEntry, settings, sse } from './helpers.ts'

describe('OpenCode Go request and stream mapping', () => {
  it('maps system text, tools, tool results and reasoning effort', () => {
    const body = buildOpenCodeGoChatRequest({
      provider: 'opencode-go', model: 'deepseek-v4.1-flash', system: 'Be precise',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'call' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'probe', arguments: '{}' }], source: { kind: 'tool' } as never },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'done' }] }] },
      ],
      tools: [{ name: 'probe', description: 'probe', parameters: { type: 'object', $schema: 'remove-me', properties: {} } }],
      reasoningEffort: 'high', maxTokens: 123,
    } as never, new Map(), modelEntry(), settings({ defaultReasoningEffort: 'low' }))
    expect(body.model).toBe('deepseek-v4.1-flash')
    expect(body.reasoning_effort).toBe('high')
    expect(body.max_tokens).toBe(123)
    expect(body.stream_options).toEqual({ include_usage: true })
    const messages = body.messages as Array<Record<string, unknown>>
    expect(messages[0]).toEqual({ role: 'system', content: 'Be precise' })
    expect(messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'done' })
    expect(JSON.stringify(body.tools)).not.toContain('$schema')
  })

  it('forwards images from consecutive tool results in one user message', () => {
    const body = buildOpenCodeGoChatRequest({
      provider: 'opencode-go', model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' },
          { type: 'tool-call', id: 'call_2', name: 'read_image', arguments: '{}' },
        ] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [
          { type: 'text', text: 'first' },
          { type: 'image', attachment: { attachmentId: 'img_1', name: 'a.png', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
        ] }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_2', content: [
          { type: 'tool-result', toolCallId: 'nested', content: [
            { type: 'image', attachment: { attachmentId: 'img_2', name: 'b.jpg', mediaType: 'image/jpeg', bytes: 3, width: 1, height: 1 } },
          ] },
        ] }] },
      ],
    } as never, new Map([
      ['img_1', { kind: 'inline' as const, mediaType: 'image/png', data: 'AQID' }],
      ['img_2', { kind: 'inline' as const, mediaType: 'image/jpeg', data: 'BAUG' }],
    ]), modelEntry(), settings())
    const messages = body.messages as Array<Record<string, unknown>>
    expect(messages.slice(-3)).toEqual([
      { role: 'tool', tool_call_id: 'call_1', content: 'first\n[image: a.png]' },
      { role: 'tool', tool_call_id: 'call_2', content: '[image: b.jpg]' },
      { role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BAUG' } },
      ] },
    ])
  })

  it('keeps an unreadable tool-result image visible as text', () => {
    const body = buildOpenCodeGoChatRequest({
      provider: 'opencode-go', model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [
          { type: 'image', attachment: { attachmentId: 'missing', name: 'a.png', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
        ] }] },
      ],
    } as never, new Map(), modelEntry(), settings())
    const messages = body.messages as Array<Record<string, unknown>>
    expect(messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '[image unavailable: a.png could not be read; ask the user to attach it again if the image is needed]' }],
    })
  })

  it('lifts tool-result images even when the model entry declares no image input', () => {
    const body = buildOpenCodeGoChatRequest({
      provider: 'opencode-go', model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [
          { type: 'image', attachment: { attachmentId: 'img_1', name: 'a.png', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
        ] }] },
      ],
    } as never, new Map([['img_1', { kind: 'inline' as const, mediaType: 'image/png', data: 'AQID' }]]), modelEntry({ supportsImages: false }), settings())
    const messages = body.messages as Array<Record<string, unknown>>
    expect(messages.slice(-2)).toEqual([
      { role: 'tool', tool_call_id: 'call_1', content: '[image: a.png]' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }] },
    ])
  })

  it('replays MiniMax M4 reasoning only for the same line and model', () => {
    const model = 'minimax-m4'
    const assistant = (sourceModel: string) => ({
      role: 'assistant',
      source: { kind: 'model', provider: 'opencode-go', model: sourceModel },
      content: [{ type: 'reasoning', text: 'm4 plan' }, { type: 'text', text: 'ok' }],
    })
    const entry = modelEntry({ id: model, name: 'MiniMax M4' })
    const body = buildOpenCodeGoChatRequest({
      provider: 'opencode-go', model, messages: [assistant(model)],
    } as never, new Map(), entry, settings())
    expect(body.messages).toContainEqual({ role: 'assistant', content: 'ok', reasoning_content: 'm4 plan' })
    const foreign = buildOpenCodeGoChatRequest({
      provider: 'opencode-go', model, messages: [assistant('minimax-m3')],
    } as never, new Map(), entry, settings())
    expect(foreign.messages).toContainEqual({ role: 'assistant', content: 'ok' })
  })

  it('streams text, reasoning, tool calls and OpenCode billing metadata', async () => {
    const state = createOpenCodeGoChatStreamState()
    const response = sse([
      JSON.stringify({ choices: [{ delta: { reasoning_content: 'think', content: 'O' } }] }),
      JSON.stringify({ choices: [{ delta: { content: 'K', tool_calls: [{ index: 0, id: 'call_1', function: { name: 'probe', arguments: '{"value":' } }] } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ok"}' } }] }, finish_reason: 'tool_calls' }] }),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 }, opencode: { billing_source: 'go-plus' } } }),
    ])
    expect(response.body).not.toBeNull()
    const chunks = []
    for (const line of (await response.text()).split('\n')) chunks.push(...processOpenCodeGoStreamLine(line, state))
    expect(chunks.some(chunk => chunk.type === 'reasoning-delta' && chunk.text === 'think')).toBe(true)
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'K')).toBe(true)
    const finish = chunks.find((chunk): chunk is Extract<StreamChunk, { type: 'finish' }> => chunk.type === 'finish')
    expect(finish?.reason).toEqual({ kind: 'tool-calls' })
    expect(finish?.replayState).toMatchObject({ response: { provider: 'opencode-go', billingSource: 'go-plus' } })
    expect(state.tools.get('index:0')?.arguments).toBe('{"value":"ok"}')
    expect(openCodeGoPlanFromBillingSource(state.billingSource)).toBe('Go Plus')
  })

  it('keeps initially nameless tool calls lossless through the DSH accumulator', () => {
    const state = createOpenCodeGoChatStreamState()
    const first = processOpenCodeGoStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { arguments: '{"value":' } }] } }] }), state)
    const firstDelta = first.find((chunk): chunk is Extract<StreamChunk, { type: 'tool-call-delta' }> => chunk.type === 'tool-call-delta')

    const secondPayload = { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'probe', arguments: '"ok"}' } }] } }] }
    const second = processOpenCodeGoStreamLine('data: ' + JSON.stringify(secondPayload), state)
    const secondDelta = second.find((chunk): chunk is Extract<StreamChunk, { type: 'tool-call-delta' }> => chunk.type === 'tool-call-delta')
    expect(secondDelta?.name).toBe('probe')

    const closed = processOpenCodeGoStreamLine('data: [DONE]', state)
    const chunks = [...first, ...second, ...closed]
    const accumulator = new AssistantStreamAccumulator()
    chunks.forEach((chunk, index) => accumulator.push({ time: index + 1, chunk }))
    expect(firstDelta).toBeDefined()
    expect(Object.prototype.hasOwnProperty.call(firstDelta, 'name')).toBe(false)
    expect(chunks.map(chunk => chunk.type)).toEqual(['block-start', 'tool-call-delta', 'tool-call-delta', 'block-end', 'finish'])
    expect(closed.find(chunk => chunk.type === 'block-end')).toMatchObject({ block: { type: 'tool-call', name: 'probe', arguments: '{"value":"ok"}' } })
  })

  it('preserves known tool names across empty argument-delta names', () => {
    const state = createOpenCodeGoChatStreamState()
    const fragments = [
      { name: 'bash', arguments: '' },
      { name: '', arguments: '{"command"' },
      { name: '', arguments: ':"ls"}' },
    ]
    const chunks: StreamChunk[] = []
    fragments.forEach((fn, index) => {
      const payload = {
        choices: [{
          delta: { tool_calls: [{ index: 0, ...(index === 0 ? { id: 'call_00_test' } : {}), function: fn }] },
          ...(index === fragments.length - 1 ? { finish_reason: 'tool_calls' } : {}),
        }],
      }
      chunks.push(...processOpenCodeGoStreamLine('data: ' + JSON.stringify(payload), state))
    })
    chunks.push(...processOpenCodeGoStreamLine('data: [DONE]', state))

    const accumulator = new AssistantStreamAccumulator()
    chunks.forEach((chunk, index) => accumulator.push({ time: index + 1, chunk }))
    const deltas = chunks.filter((chunk): chunk is Extract<StreamChunk, { type: 'tool-call-delta' }> => chunk.type === 'tool-call-delta')
    expect(deltas.map(chunk => chunk.name)).toEqual(['bash', 'bash', 'bash'])
    expect(chunks.find(chunk => chunk.type === 'block-end')).toMatchObject({ block: { type: 'tool-call', name: 'bash', arguments: '{"command":"ls"}' } })
    expect(chunks.find(chunk => chunk.type === 'finish')).toMatchObject({ reason: { kind: 'tool-calls' } })
  })

  it('maps official OpenCode billed cache and reasoning tokens', () => {
    const state = createOpenCodeGoChatStreamState()
    processOpenCodeGoStreamLine('data: ' + JSON.stringify({
      choices: [],
      usage: {
        prompt_tokens: 10, completion_tokens: 4,
        opencode: { tokens: { input: 1, output: 4, reasoning: 2, cache_read: 6, cache_write_5m: 2, cache_write_1h: 1 } },
      },
    }), state)
    const chunks = processOpenCodeGoStreamLine('data: [DONE]', state)
    expect(chunks.find(chunk => chunk.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 1, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 3, reasoningTokens: 2 },
    })
  })

  it('omits tool declarations when an aggregated model declares no tool support', () => {
    const body = buildOpenCodeGoChatRequest({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [{ name: 'probe', description: 'probe', parameters: { type: 'object' } }] } as never, new Map(), modelEntry({ supportsTools: false }), settings())
    expect(body.tools).toBeUndefined()
    expect(body.tool_choice).toBeUndefined()
  })

  it('rejects malformed JSON and early stream termination', () => {
    expect(() => processOpenCodeGoStreamLine('data: {bad json}', createOpenCodeGoChatStreamState())).toThrow(/malformed/)
    expect(() => assertOpenCodeGoStreamComplete(createOpenCodeGoChatStreamState())).toThrow(/terminal event/)
  })

  it('keeps sessions stable per account and isolates different accounts', () => {
    const first = opencodeGoSessionId('session-1', 'acc_1')
    expect(opencodeGoSessionId('session-1', 'acc_1')).toBe(first)
    expect(opencodeGoSessionId('session-1', 'acc_2')).not.toBe(first)
    expect(opencodeGoSessionId('session-2', 'acc_1')).not.toBe(first)
    expect(first).toMatch(/^ses_dsh_/)
  })

  it('classifies auth, permission, quota and server failures distinctly', () => {
    expect(classifyOpenCodeGoFailure(401, 'bad key').code).toBe('INVALID_CREDENTIAL')
    expect(classifyOpenCodeGoFailure(403, 'region').code).toBe('PROVIDER_ERROR')
    expect(classifyOpenCodeGoFailure(429, 'limited').code).toBe('RATE_LIMIT')
    expect(classifyOpenCodeGoFailure(503, 'down').code).toBe('SERVER')
    const overloaded = classifyOpenCodeGoFailure(429, JSON.stringify({ error: { type: 'server_error', message: 'The inference service is overloaded. Please try again later.' } }))
    expect(overloaded.code).toBe('SERVER')
    expect(overloaded.message).toMatch(/overloaded/i)
  })
})
