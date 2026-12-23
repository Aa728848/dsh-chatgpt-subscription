import { describe, expect, it } from 'vitest'
import type { GenerateOptions, Message, StreamChunk } from '../../../src/host/common/llm-compat.ts'
import {
  buildCodeartsChatRequest, classifyCodeartsFailure, closeCodeartsStream, createCodeartsStreamState,
  deriveCodeartsChatId, feedCodeartsPayload, parseCodeartsUsage, processCodeartsStreamLine,
} from '../../../src/host/providers/codearts/mapper.ts'
import { PROVIDER_ID } from '../../../src/host/providers/codearts/types.ts'

function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: PROVIDER_ID, model: 'GLM-5.2',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] } as Message],
    ...overrides,
  } as GenerateOptions
}
const model = { id: 'GLM-5.2', contextWindow: 128_000, maxOutputTokens: 8_000, supportsImages: true }
const frame = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  choices: [{ index: 0, delta, finish_reason: null }], ...extra,
})

describe('CodeArts request mapping', () => {
  it('maps system instructions, developer roles, tools and max_tokens without OpenAI-only strict', () => {
    const built = buildCodeartsChatRequest(options({
      system: 'stable system',
      maxTokens: 99_999,
      temperature: 0.2,
      tools: [{ name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {}, strict: true } }] as NonNullable<GenerateOptions['tools']>,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'leading' }] } as Message,
        { role: 'developer', content: [{ type: 'text', text: 'reminder' }] } as Message,
        { role: 'user', content: [{ type: 'text', text: 'hello' }] } as Message,
      ],
    }), model)
    expect(built.body).toMatchObject({ model: 'GLM-5.2', stream: true, max_tokens: 8_000, chat_id: built.chatId, prompt_cache_key: built.chatId, tool_stream: true })
    expect(built.chatId).toMatch(/^[0-9a-f]{32}$/); expect(built.sessionId).toMatch(/^[0-9a-f]{32}$/)
    expect(built.body.messages).toEqual([
      { role: 'system', content: 'stable system\n\nleading\n\nreminder' },
      { role: 'user', content: 'hello' },
    ])
    expect((built.body.tools as Array<{ function: Record<string, unknown> }>)[0]?.function).not.toHaveProperty('strict')
    expect(built.body).not.toHaveProperty('max_completion_tokens')
  })
  it('ignores concise-thinking seed turns when deriving the conversation chat id', () => {
    const live = options()
    const seeded = options({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'seed question' }], source: { kind: 'reasoning-seed' } } as Message,
        { role: 'assistant', content: [{ type: 'reasoning', text: 'seed reasoning' }], source: { kind: 'reasoning-seed' } } as Message,
        ...live.messages,
      ],
    })
    expect(deriveCodeartsChatId(seeded)).toBe(deriveCodeartsChatId(live))
  })
  it('derives one stable chat id for the same conversation and separates tool-bearing turns', () => {
    const first = deriveCodeartsChatId(options())
    expect(deriveCodeartsChatId(options())).toBe(first)
    expect(deriveCodeartsChatId(options({ tools: [{ name: 'lookup', description: '', parameters: {} }] }))).not.toBe(first)
  })
  it('forwards readable images even when the selected catalog row still says text-only', () => {
    const built = buildCodeartsChatRequest(options({
      messages: [{ role: 'user', content: [{ type: 'image', data: 'aGVsbG8=', mediaType: 'image/png' }, { type: 'text', text: 'describe' }] } as unknown as Message],
    }), { ...model, supportsImages: false })
    const serialized = JSON.stringify(built.body)
    expect(serialized).toContain('image_url')
    expect(serialized).toContain('data:image/png;base64,aGVsbG8=')
    expect(serialized).not.toContain('image omitted')
  })
})

describe('CodeArts SSE mapping', () => {
  it('streams reasoning, text and tool calls, then emits usage before finish', () => {
    const state = createCodeartsStreamState('GLM-5.2')
    const chunks: StreamChunk[] = []
    chunks.push(...processCodeartsStreamLine('data: ' + JSON.stringify(frame({ reasoning_content: 'think' })), state))
    chunks.push(...processCodeartsStreamLine('data: ' + JSON.stringify(frame({ content: 'ans' })), state))
    chunks.push(...processCodeartsStreamLine('data: ' + JSON.stringify(frame({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"q":' } }] })), state))
    chunks.push(...processCodeartsStreamLine('data: ' + JSON.stringify(frame({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] })), state))
    chunks.push(...processCodeartsStreamLine('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 5 } } }), state))
    chunks.push(...processCodeartsStreamLine('data: [DONE]', state))
    expect(chunks.filter(chunk => chunk.type === 'reasoning-delta')).toHaveLength(1)
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toHaveLength(1)
    const tool = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    expect(tool).toMatchObject({ block: { name: 'lookup', arguments: '{"q":"x"}' } })
    expect(chunks.find(chunk => chunk.type === 'usage')).toMatchObject({ usage: { inputTokens: 60, cacheReadTokens: 40, outputTokens: 20, reasoningTokens: 5 } })
    expect(chunks.find(chunk => chunk.type === 'finish')).toMatchObject({ reason: { kind: 'tool-calls' } })
    expect(state.finished).toBe(true)
  })
  it('accepts the legacy cumulative text frames without duplicating prefixes', () => {
    const state = createCodeartsStreamState('GLM-5.2')
    const first = processCodeartsStreamLine('data: ' + JSON.stringify({ text: 'hello' }), state)
    const second = processCodeartsStreamLine('data: ' + JSON.stringify({ text: 'hello world' }), state)
    expect(first.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '')).toEqual(['hello'])
    expect(second.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '')).toEqual([' world'])
  })
  it('surfaces upstream error frames and classifies auth, rate and context failures', () => {
    const state = createCodeartsStreamState('GLM-5.2')
    expect(() => feedCodeartsPayload(state, { error_code: 'TM.00001050', error_msg: 'credit exhausted' })).toThrow(/credit exhausted/)
    expect(classifyCodeartsFailure(401, 'bad').code).toBe('INVALID_CREDENTIAL')
    expect(classifyCodeartsFailure(429, 'slow').code).toBe('RATE_LIMIT')
    expect(classifyCodeartsFailure(400, JSON.stringify({ error_code: 'TM.00001041', error_msg: '并发会话数已达上限(3个)' })).code).toBe('RATE_LIMIT')
    try {
      feedCodeartsPayload(createCodeartsStreamState('GLM-5.2'), { error_code: 'TM.00001041', error_msg: '并发会话数已达上限(3个)' })
    } catch (error) {
      expect(error).toMatchObject({ code: 'RATE_LIMIT' })
    }
    expect(classifyCodeartsFailure(400, 'maximum context length exceeded').code).toBe('CONTEXT_WINDOW_EXCEEDED')
  })
  it('closes a completed stream once and parses usage disjointly', () => {
    const state = createCodeartsStreamState('GLM-5.2')
    expect(parseCodeartsUsage({ prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } })).toMatchObject({ inputTokens: 6, cacheReadTokens: 4 })
    state.sawUsage = true
    state.usage = { promptTokens: 10, inputTokens: 6, outputTokens: 3, cacheReadTokens: 4, reasoningTokens: 0 }
    const closed = closeCodeartsStream(state)
    expect(closed.map(chunk => chunk.type)).toEqual(['usage', 'finish'])
    expect(closeCodeartsStream(state)).toEqual([])
  })
})

