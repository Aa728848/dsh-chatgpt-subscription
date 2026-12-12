import { describe, expect, it } from 'vitest'
import {
  buildOpenCodeZenChatRequest,
  classifyOpenCodeZenFailure,
  closeOpenCodeZenStream,
  createOpenCodeZenStreamState,
  feedOpenCodeZenChatPayload,
  openCodeZenErrorDetail,
  processOpenCodeZenStreamLine,
  readOpenCodeZenCacheUsage,
} from '../../../src/host/providers/opencode-zen/mapper.ts'
import type { OpenCodeZenModelEntry } from '../../../src/host/providers/opencode-zen/model-catalog.ts'
import { defaultOpenCodeZenSettings } from '../../../src/host/providers/opencode-zen/token-store.ts'

const entry: OpenCodeZenModelEntry = {
  id: 'big-pickle', name: 'Big Pickle', description: null, canonicalId: null,
  contextWindow: 200_000, maxOutputTokens: 32_000, reasoningEfforts: ['low', 'high'],
  supportsTools: true, supportsImages: true, free: true, protocol: 'chat-completions',
}

describe('opencode-zen chat mapper', () => {
  it('sends tools, images and only the declared effort', () => {
    const settings = { ...defaultOpenCodeZenSettings(), defaultReasoningEffort: 'medium' as const }
    const options = {
      model: 'big-pickle',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } }],
      system: 'be brief',
    }
    const body = buildOpenCodeZenChatRequest(options as never, new Map(), entry, settings)
    expect(body.stream).toBe(true)
    expect(Array.isArray(body.tools)).toBe(true)
    expect(body.reasoning_effort).toBeUndefined()
    const withEffort = buildOpenCodeZenChatRequest({ ...options, reasoningEffort: 'high' } as never, new Map(), entry, settings)
    expect(withEffort.reasoning_effort).toBe('high')
  })

  it('streams text, a tool call and usage, then closes with a finish chunk', () => {
    const state = createOpenCodeZenStreamState()
    const chunks = [
      ...processOpenCodeZenStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { content: 'he' } }] }), state),
      ...processOpenCodeZenStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { content: 'llo' } }] }), state),
      ...processOpenCodeZenStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"pa' } }] } }] }), state),
      ...processOpenCodeZenStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } }] }), state),
      ...processOpenCodeZenStreamLine('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } }), state),
      ...processOpenCodeZenStreamLine('data: [DONE]', state),
    ]
    expect(chunks.some(chunk => chunk.type === 'text-delta')).toBe(true)
    expect(chunks.some(chunk => chunk.type === 'tool-call-delta')).toBe(true)
    expect(chunks.some(chunk => chunk.type === 'usage')).toBe(true)
    expect(chunks[chunks.length - 1]?.type).toBe('finish')
    expect(readOpenCodeZenCacheUsage(state)).toMatchObject({ inputTokens: 8, outputTokens: 5, cacheReadTokens: 4 })
  })

  it('reports an in-band error instead of a silent empty stream', () => {
    const state = createOpenCodeZenStreamState()
    expect(() => feedOpenCodeZenChatPayload(state, { error: { type: 'FreeUsageLimitError', message: 'limit reached' } })).toThrow(/limit reached/)
  })

  it('turns an in-band free-tier refusal into the message the card shows', () => {
    const detail = openCodeZenErrorDetail(JSON.stringify({ type: 'error', error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached.' } }))
    expect(detail).toBe('FreeUsageLimitError: Free usage limit reached.')
    expect(classifyOpenCodeZenFailure(429, JSON.stringify({ type: 'error', error: { message: 'slow down' } })).code).toBe('RATE_LIMIT')
    expect(classifyOpenCodeZenFailure(401, 'nope').code).toBe('INVALID_CREDENTIAL')
    expect(classifyOpenCodeZenFailure(503, 'bad gateway').code).toBe('SERVER')
  })

  it('closes an unfinished stream rather than hanging on it', () => {
    const state = createOpenCodeZenStreamState()
    feedOpenCodeZenChatPayload(state, { choices: [{ delta: { content: 'partial' } }] })
    expect(closeOpenCodeZenStream(state).at(-1)?.type).toBe('finish')
  })

  it('renders a tool removal so retained declarations are explained', () => {
    const options = {
      model: 'big-pickle',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Start.' }] },
        { role: 'developer', content: [{ type: 'tool-removal', toolName: 'read' }, { type: 'text', text: 'Continue.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Next.' }] },
      ],
    }
    const body = buildOpenCodeZenChatRequest(options as never, new Map(), entry, defaultOpenCodeZenSettings())
    const text = JSON.stringify(body.messages)
    expect(text).toContain('read')
    expect(text).toContain('no longer available')
    expect(text).toContain('Continue.')
  })
})
