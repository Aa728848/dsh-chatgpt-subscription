import { describe, expect, it } from 'vitest'
import {
  buildTokenHubChatRequest,
  classifyTokenHubFailure,
  createTokenHubStreamState,
  processTokenHubStreamLine,
} from '../../../src/host/providers/tencent-tokenhub/mapper.ts'
import { defaultTokenHubSettings } from '../../../src/host/providers/tencent-tokenhub/token-store.ts'

const base = { model: 'glm-5.3', messages: [] as unknown[] }
const settings = defaultTokenHubSettings()

describe('TokenHub request mapping', () => {
  it('sends no thinking field when the user never chose one', () => {
    const built = buildTokenHubChatRequest({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never, undefined, settings)
    expect(built.thinkingSent).toBe(false)
    expect(built.body).not.toHaveProperty('thinking')
    expect(built.body.model).toBe('glm-5.3')
    expect(built.body.stream).toBe(true)
  })
  it('sends the switch the plan endpoints take when an effort is chosen', () => {
    const on = buildTokenHubChatRequest({ ...base, reasoningEffort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never, undefined, settings)
    expect(on.thinkingSent).toBe(true)
    expect(on.body.thinking).toEqual({ type: 'enabled' })
    const off = buildTokenHubChatRequest({ ...base, reasoningEffort: 'none', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never, undefined, settings)
    expect(off.body.thinking).toEqual({ type: 'disabled' })
  })
  it('hoists the leading system prompt and keeps tool declarations', () => {
    const built = buildTokenHubChatRequest({
      ...base,
      system: 'be terse',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ name: 'lookup', description: 'find', parameters: { type: 'object', properties: {} } }],
    } as never, undefined, settings)
    const body = built.body as Record<string, unknown>
    const messages = body.messages as Array<Record<string, unknown>>
    expect(messages[0]).toMatchObject({ role: 'system', content: 'be terse' })
    expect(Array.isArray(body.tools)).toBe(true)
    expect(body.tool_choice).toBe('auto')
  })
})

describe('TokenHub stream mapping', () => {
  it('turns text deltas and the terminal usage into chunks', () => {
    const state = createTokenHubStreamState({ model: 'glm-5.3' })
    const chunks = [
      ...processTokenHubStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { content: '你好' } }] }), state),
      ...processTokenHubStreamLine('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } }), state),
      ...processTokenHubStreamLine('data: [DONE]', state),
    ]
    const text = chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
    expect(text).toBe('你好')
    const usage = chunks.find(chunk => chunk.type === 'usage')
    expect(usage).toMatchObject({ type: 'usage', usage: { inputTokens: 6, outputTokens: 3, cacheReadTokens: 4 } })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })
  it('raises the upstream error rather than ending silently', () => {
    const state = createTokenHubStreamState({ model: 'glm-5.3' })
    expect(() => processTokenHubStreamLine('data: ' + JSON.stringify({ error: { message: 'rate limited', code: 'rate_limit' } }), state)).toThrow()
  })
  it('marks an upstream refusal with the code the harness retries on', () => {
    expect(classifyTokenHubFailure(429, 'slow down').code).toBe('RATE_LIMIT')
    expect(classifyTokenHubFailure(401, 'nope').code).toBe('INVALID_CREDENTIAL')
    expect(classifyTokenHubFailure(503, 'down').code).toBe('SERVER')
  })
})