import { describe, expect, it } from 'vitest'
import { assertCopilotStreamComplete, buildCopilotChatRequest, classifyCopilotFailure, copilotUsage, createCopilotStreamState, processCopilotStreamLine, projectDshMessages } from '../../../src/host/providers/copilot/mapper.ts'
import { PROVIDER_NAME } from '../../../src/host/providers/copilot/types.ts'
import { t } from '../../../src/host/common/i18n/index.ts'

const messages = [
  { role: 'system' as const, content: 'You are helpful.' },
  { role: 'user' as const, content: [{ type: 'text' as const, text: 'what is this?' }, { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAA' } }] },
]

describe('Copilot request mapping', () => {
  it('sends reasoning effort only for a model that declares support', () => {
    const supported = buildCopilotChatRequest({ model: 'gpt-5.6-sol', messages, supportedEfforts: ['low', 'medium', 'high'], reasoningEffort: 'high' })
    expect(supported.body.reasoning_effort).toBe('high')
    expect(supported.sentReasoningEffort).toBe('high')

    const unsupported = buildCopilotChatRequest({ model: 'claude-sonnet-5', messages, supportedEfforts: [], reasoningEffort: 'high' })
    expect(unsupported.body.reasoning_effort).toBeUndefined()
    expect(unsupported.sentReasoningEffort).toBeNull()

    for (const effort of ['xhigh', 'max'] as const) {
      const high = buildCopilotChatRequest({ model: 'claude-opus-5-6', messages, supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], reasoningEffort: effort })
      expect(high.body.reasoning_effort).toBe(effort)
      expect(high.sentReasoningEffort).toBe(effort)
    }
    const undeclared = buildCopilotChatRequest({ model: 'claude-opus-5-6', messages, supportedEfforts: ['low', 'medium', 'high'], reasoningEffort: 'max' })
    expect(undeclared.body.reasoning_effort).toBeUndefined()
    // A previous-generation selection must not carry an effort that model did not declare.
    const previous = buildCopilotChatRequest({ model: 'claude-opus-5-5', messages, supportedEfforts: ['low', 'medium', 'high'], reasoningEffort: 'xhigh' })
    expect(previous.body.reasoning_effort).toBeUndefined()
    expect(previous.sentReasoningEffort).toBeNull()
  })

  it('carries tools as function specs beside the image parts', () => {
    const built = buildCopilotChatRequest({
      model: 'gpt-5.6-sol',
      messages,
      tools: [{ name: 'read_file', description: 'read a file', parameters: { type: 'object', properties: {} } }],
    })
    expect(built.body.tool_choice).toBe('auto')
    expect(built.body.tools).toEqual([{ type: 'function', function: { name: 'read_file', description: 'read a file', parameters: { type: 'object', properties: {} } } }])
    expect(built.body.stream).toBe(true)
    const [, user] = built.body.messages as Array<Record<string, unknown>>
    expect(user.content).toEqual([{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }])
  })

  it('drops empty rows and refuses an empty request', () => {
    const built = buildCopilotChatRequest({ model: 'gpt-5.6-sol', messages: [{ role: 'assistant', content: '  ' }, { role: 'user', content: 'hi' }] })
    expect(built.body.messages).toEqual([{ role: 'user', content: 'hi' }])
    // The refusal is localized, so the assertion names the key rather than one language's text.
    expect(() => buildCopilotChatRequest({ model: 'gpt-5.6-sol', messages: [] })).toThrow(t('copilot.nothingToSend', { provider: PROVIDER_NAME }))
  })

  it('omits an explicit output cap unless the caller states one', () => {
    expect(buildCopilotChatRequest({ model: 'm', messages }).body.max_tokens).toBeUndefined()
    expect(buildCopilotChatRequest({ model: 'm', messages, maxOutputTokens: 4096 }).body.max_tokens).toBe(4096)
  })

  it('keeps a tool removal as a system notice instead of dropping it', () => {
    const [message] = projectDshMessages([{
      role: 'developer',
      content: [{ type: 'tool-removal', toolName: 'read_file' }, { type: 'text', text: 'Continue.' }],
    }])
    const content = message!.content as Array<{ type: string; text: string }>
    expect(message!.role).toBe('system')
    expect(content[0]?.text).toContain('read_file')
    expect(content[0]?.text).toContain('no longer available')
    expect(content[1]).toEqual({ type: 'text', text: 'Continue.' })
  })
})

describe('Copilot stream parsing', () => {
  it('turns text, reasoning, tool calls and usage into chunks', () => {
    const state = createCopilotStreamState()
    const first = processCopilotStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'think' } }] }), state)
    expect(first[0]).toEqual({ type: 'block-start', index: 0, blockType: 'reasoning' })
    expect(first[1]).toEqual({ type: 'reasoning-delta', index: 0, text: 'think' })

    const second = processCopilotStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hello' } }] }), state)
    expect(second[0]).toEqual({ type: 'block-start', index: 1, blockType: 'text' })
    expect(second[1]).toEqual({ type: 'text-delta', index: 1, text: 'hello' })

    const third = processCopilotStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"p":' } }] } }] }), state)
    expect(third[0]).toEqual({ type: 'block-start', index: 2, blockType: 'tool-call' })
    expect(third[1]).toMatchObject({ type: 'tool-call-delta', id: 'call_1', name: 'read_file', argumentsDelta: '{"p":' })

    const final = processCopilotStreamLine('data: ' + JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 800 } },
    }), state)
    expect(final[0]).toEqual({ type: 'usage', usage: { inputTokens: 200, outputTokens: 20, totalTokens: 1020, cacheReadTokens: 800 } })
    expect(final[1]).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(state.finished).toBe(true)
  })

  it('ignores keep-alives and ends on [DONE]', () => {
    const state = createCopilotStreamState()
    expect(processCopilotStreamLine(': ping', state)).toEqual([])
    expect(processCopilotStreamLine('', state)).toEqual([])
    expect(processCopilotStreamLine('data: not-json', state)).toEqual([])
    expect(processCopilotStreamLine('data: [DONE]', state)).toEqual([{ type: 'finish', reason: { kind: 'stop' } }])
    expect(() => assertCopilotStreamComplete(state)).not.toThrow()
  })

  it('flags a stream that ended without a finish', () => {
    const state = createCopilotStreamState()
    processCopilotStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { content: 'half' } }] }), state)
    expect(() => assertCopilotStreamComplete(state)).toThrow(/without finishing/i)
  })

  it('classifies failures by what the caller must do', () => {
    expect(classifyCopilotFailure(401, '').code).toBe('AUTH')
    expect(classifyCopilotFailure(403, 'nope').code).toBe('AUTH')
    expect(classifyCopilotFailure(429, '').code).toBe('RATE_LIMIT')
    expect(classifyCopilotFailure(502, '').code).toBe('SERVER')
  })

  it('reads usage with cache fields already subtracted out of the prompt count', () => {
    expect(copilotUsage({ prompt_tokens: 500, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 400 }, completion_tokens_details: { reasoning_tokens: 4 } }))
      .toEqual({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 400, reasoningTokens: 4 })
    expect(copilotUsage(undefined)).toBeNull()
  })
})
