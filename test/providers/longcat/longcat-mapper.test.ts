import { describe, expect, it } from 'vitest'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'
import {
  assertLongcatStreamComplete,
  buildLongcatChatRequest,
  classifyLongcatFailure,
  closeLongcatStream,
  createLongcatStreamState,
  parseLongcatUsage,
  processLongcatStreamLine,
} from '../../../src/host/providers/longcat/mapper.ts'
import { defaultLongcatSettings } from '../../../src/host/providers/longcat/token-store.ts'

const image = { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'shot.png' } as const

function options(overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    model: 'LongCat-2.5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...overrides,
  } as unknown as GenerateOptions
}

describe('LongCat request build', () => {
  it('sends no thinking field by default, so the upstream default stands', () => {
    const built = buildLongcatChatRequest(options())
    expect(built.thinkingSent).toBe(false)
    expect(Object.keys(built.body)).not.toContain('thinking')
  })
  it('sends the switch only when a state is chosen', () => {
    const off = buildLongcatChatRequest(options(), undefined, { ...defaultLongcatSettings(), defaultReasoningEffort: 'none' })
    expect(off.body.thinking).toEqual({ type: 'disabled' })
    const on = buildLongcatChatRequest(options({ reasoningEffort: 'high' }))
    expect(on.body.thinking).toEqual({ type: 'enabled' })
  })
  it('keeps tools and asks for parallel tool calls on a tool-capable model', () => {
    const built = buildLongcatChatRequest(options({
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } }],
    }))
    expect(Array.isArray(built.body.tools)).toBe(true)
    expect(built.body.tool_choice).toBe('auto')
    expect(built.body.parallel_tool_calls).toBe(true)
  })
  it('inlines images for every model regardless of the legacy catalog flag', () => {
    const withImage = options({ messages: [{ role: 'user', content: [image] }] })
    const seen = buildLongcatChatRequest(withImage) as unknown as { body: { messages: Array<{ content: Array<Record<string, unknown>> }> } }
    expect(JSON.stringify(seen.body.messages)).toContain('image_url')
    const legacyTextRow = buildLongcatChatRequest({ ...options({ messages: [{ role: 'user', content: [image] }] }), model: 'LongCat-2.0' })
    expect(JSON.stringify(legacyTextRow.body.messages)).toContain('image_url')
    expect(JSON.stringify(legacyTextRow.body.messages)).not.toContain('image omitted')
  })
})

describe('LongCat usage and failures', () => {
  it('subtracts cached tokens from the prompt total', () => {
    const usage = parseLongcatUsage({ prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 5 } })
    expect(usage).toEqual({ promptTokens: 1000, inputTokens: 200, outputTokens: 20, cacheReadTokens: 800, reasoningTokens: 5 })
  })
  it('classifies auth, rate limit and overflow distinctly', () => {
    expect(classifyLongcatFailure(401, 'nope').code).toBe('INVALID_CREDENTIAL')
    expect(classifyLongcatFailure(429, 'slow down').code).toBe('RATE_LIMIT')
    expect(classifyLongcatFailure(400, 'maximum context length exceeded').code).toBe('CONTEXT_WINDOW_EXCEEDED')
  })
})

describe('LongCat stream assembly', () => {
  it('streams reasoning and text, then finishes with usage', () => {
    const state = createLongcatStreamState({ model: 'LongCat-2.5' })
    const chunks = [
      ...processLongcatStreamLine('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}', state),
      ...processLongcatStreamLine('data: {"choices":[{"delta":{"content":"hello"}}]}', state),
      ...processLongcatStreamLine('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}', state),
      ...processLongcatStreamLine('data: [DONE]', state),
    ]
    const kinds = chunks.map(chunk => chunk.type)
    expect(kinds).toContain('reasoning-delta')
    expect(kinds).toContain('text-delta')
    expect(kinds).toContain('finish')
    expect(state.finished).toBe(true)
    expect(() => assertLongcatStreamComplete(state)).not.toThrow()
  })
  it('refuses a stream that ended without a terminal event', () => {
    const state = createLongcatStreamState({ model: 'LongCat-2.5' })
    expect(() => assertLongcatStreamComplete(state)).toThrow(/ended before its terminal event/)
    expect(closeLongcatStream(state).map(chunk => chunk.type)).toContain('finish')
  })
})

