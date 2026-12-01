import { beforeEach, describe, expect, it } from 'vitest'
import type { GenerateOptions, Message, StreamChunk } from '../../../src/host/common/llm-compat.ts'
import {
  buildXiaomiMimoChatRequest,
  closeXiaomiMimoStream,
  createXiaomiMimoStreamState,
  parseXiaomiMimoUsage,
  processXiaomiMimoStreamLine,
} from '../../../src/host/providers/xiaomi-mimo/mapper.ts'
import { defaultXiaomiMimoSettings } from '../../../src/host/providers/xiaomi-mimo/token-store.ts'
import { PROVIDER_ID } from '../../../src/host/providers/xiaomi-mimo/types.ts'
import { resetXiaomiMimoCacheStats } from '../../../src/host/providers/xiaomi-mimo/cache-stats.ts'

function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: PROVIDER_ID,
    model: 'mimo-v2.6-pro',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] } as Message],
    ...overrides,
  } as GenerateOptions
}
const settings = () => defaultXiaomiMimoSettings()
const frame = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  choices: [{ index: 0, delta, finish_reason: null }], ...extra,
})
beforeEach(() => resetXiaomiMimoCacheStats())

describe('Xiaomi MiMo request mapping', () => {
  it('streams chat completions and sends no field the upstream never documented', () => {
    const built = buildXiaomiMimoChatRequest(options(), undefined, settings())
    expect(built.body.stream).toBe(true)
    expect(built.body.stream_options).toEqual({ include_usage: true })
    expect(built.body.model).toBe('mimo-v2.6-pro')
    for (const field of ['reasoning_effort', 'enable_thinking', 'preserve_thinking', 'thinking_display', 'prompt_cache_options', 'thinking']) {
      expect(built.body).not.toHaveProperty(field)
    }
    expect(built.cacheBreakpoints).toBe(0)
  })

  it('passes sampling, output ceiling and tool declarations through unchanged', () => {
    const built = buildXiaomiMimoChatRequest(options({
      maxTokens: 4_096, temperature: 0.2, stop: ['<end>'],
      tools: [{ name: 'lookup', description: 'find', parameters: { type: 'object', properties: {} } }],
    } as Partial<GenerateOptions>), undefined, settings())
    expect(built.body.max_completion_tokens).toBe(4_096)
    expect(built.body.temperature).toBe(0.2)
    expect(built.body.stop).toEqual(['<end>'])
    expect(built.body.tool_choice).toBe('auto')
    expect(built.body.parallel_tool_calls).toBe(true)
    const tools = built.body.tools as Array<{ function: { name: string } }>
    expect(tools[0]?.function.name).toBe('lookup')
  })

  it('splits fresh, cache-read and cache-write prompt tokens', () => {
    const usage = parseXiaomiMimoUsage({
      prompt_tokens: 10_000, completion_tokens: 20,
      prompt_tokens_details: {
        cached_tokens: 6_000,
        cache_write_tokens: 3_000,
        cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 2_000 },
      },
    })
    expect(usage).toMatchObject({
      inputTokens: 1_000, cacheReadTokens: 6_000, cacheWriteTokens: 3_000,
      cacheWrite5mTokens: 1_000, cacheWrite1hTokens: 2_000, outputTokens: 20,
    })
  })

  it('turns SSE frames into text and a finish chunk', () => {
    const state = createXiaomiMimoStreamState({ model: 'mimo-v2.6-pro' })
    const chunks: StreamChunk[] = [
      ...processXiaomiMimoStreamLine('data: ' + JSON.stringify(frame({ content: '你好' })), state),
      ...processXiaomiMimoStreamLine('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }), state),
      ...closeXiaomiMimoStream(state),
    ]
    expect(chunks.some(chunk => chunk.type === 'text-delta')).toBe(true)
    expect(chunks.some(chunk => chunk.type === 'finish')).toBe(true)
    expect(processXiaomiMimoStreamLine('data: [DONE]', state)).toEqual([])
  })
})
