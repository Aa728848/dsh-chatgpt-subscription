import { describe, expect, it } from 'vitest'
import { buildGrokChatRequest, createGrokStreamState, feedGrokChatChunk, parseGrokUsage, processGrokStreamLine } from '../../../src/host/providers/grok/mapper.ts'
import { grokHeaders } from '../../../src/host/providers/grok/types.ts'

describe('Grok wire mapping', () => {
  it('reads cache hits from both documented usage envelopes', () => {
    expect(parseGrokUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } })).toMatchObject({
      inputTokens: 20, cacheReadTokens: 80, outputTokens: 20,
    })
    expect(parseGrokUsage({ input_tokens: 120, output_tokens: 10, input_tokens_details: { cached_tokens: 100 } })).toMatchObject({
      inputTokens: 20, cacheReadTokens: 100, outputTokens: 10,
    })
    expect(parseGrokUsage({ prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cache_write_tokens: 7 } })).toMatchObject({
      cacheWriteTokens: 7,
    })
  })

  it('sends reasoning only for a supported explicit effort', () => {
    const base = { model: 'grok-4.6', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], sessionId: 's1' } as never
    expect(buildGrokChatRequest(base, undefined, { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: 'high' })).toMatchObject({
      model: 'grok-4.6', stream: true, reasoning_effort: 'high',
    })
    const xhighBase = { model: 'grok-4.7', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], sessionId: 's1' } as never
    expect(buildGrokChatRequest(xhighBase, undefined, { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: 'xhigh' })).toMatchObject({
      model: 'grok-4.7', reasoning_effort: 'xhigh',
    })
    expect(buildGrokChatRequest(base, undefined, { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null })).not.toHaveProperty('reasoning_effort')
  })

  it('streams text and usage, and treats cached tokens as a hit', () => {
    const state = createGrokStreamState({ sessionId: 's1', model: 'grok-4.6' })
    expect(feedGrokChatChunk(state, { choices: [{ delta: { content: 'hello' } }] })).toContainEqual({ type: 'text-delta', index: 0, text: 'hello' })
    feedGrokChatChunk(state, {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 64 } },
    })
    const chunks = processGrokStreamLine('data: [DONE]', state)
    expect(chunks.some(chunk => chunk.type === 'finish')).toBe(true)
    expect(state.usage).toMatchObject({ inputTokens: 36, cacheReadTokens: 64, outputTokens: 12 })
  })
})

describe('Grok request headers', () => {
  it('marks a Grok Build subscription and pins conversation affinity', () => {
    expect(grokHeaders({ subscription: true, token: 't', conversationId: 'session-1', model: 'grok-4.6' })).toMatchObject({
      authorization: 'Bearer t',
      'x-xai-token-auth': 'xai-grok-cli',
      'x-grok-conv-id': 'session-1',
      'x-grok-model-override': 'grok-4.6',
    })
  })
  it('does not send Grok Build headers to the public API', () => {
    const headers = grokHeaders({ subscription: false, token: 'xai-key' })
    expect(headers.authorization).toBe('Bearer xai-key')
    expect(headers['x-xai-token-auth']).toBeUndefined()
    expect(headers['x-grok-conv-id']).toBeUndefined()
  })
})
