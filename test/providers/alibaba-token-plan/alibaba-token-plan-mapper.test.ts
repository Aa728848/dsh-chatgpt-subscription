import { beforeEach, describe, expect, it } from 'vitest'
import type { GenerateOptions, Message, StreamChunk } from '../../../src/host/common/llm-compat.ts'
import {
  buildAtpChatRequest,
  closeAtpStream,
  createAtpStreamState,
  feedAtpChatChunk,
  parseAtpUsage,
  processAtpStreamLine,
} from '../../../src/host/providers/alibaba-token-plan/mapper.ts'
import { defaultAtpSettings } from '../../../src/host/providers/alibaba-token-plan/token-store.ts'
import { ATP_MODEL_CATALOG } from '../../../src/host/providers/alibaba-token-plan/model-catalog.ts'
import { PROVIDER_ID } from '../../../src/host/providers/alibaba-token-plan/types.ts'
import { ATP_REASONING_EFFORTS } from '../../../src/shared/alibaba-token-plan-contracts.ts'
import { readAtpCacheStats, recordAtpCacheUsage, resetAtpCacheStats } from '../../../src/host/providers/alibaba-token-plan/cache-stats.ts'

const effort = (value: string) => value as NonNullable<GenerateOptions['reasoningEffort']>
function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: PROVIDER_ID,
    model: 'qwen3.8-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] } as unknown as Message],
    ...overrides,
  } as GenerateOptions
}
const frame = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  choices: [{ index: 0, delta, finish_reason: null }], ...extra,
})
const finishOf = (chunks: StreamChunk[]) => chunks.find(chunk => chunk.type === 'finish')

beforeEach(() => resetAtpCacheStats())

describe('Atp deployment catalog', () => {
  it('carries exactly the deployment models with the documented image support', () => {
    expect(ATP_MODEL_CATALOG).toHaveLength(16)
    const ids = ATP_MODEL_CATALOG.map(model => model.id)
    expect(ids).toContain('auto')
    expect(ids).toContain('qwen4-max')
    expect(ids).not.toContain('doubao-seed-2.1-turbo')
    expect(ids).not.toContain('kimi-k2.7-code')
    // DeepSeek's V4 (not 4.1) is text-only; the deployment docs never describe glm-5.3.
    expect(ATP_MODEL_CATALOG.find(model => model.id === 'deepseek-v4-pro')?.supportsImages).toBe(false)
    expect(ATP_MODEL_CATALOG.find(model => model.id === 'deepseek-v4.1-flash')?.supportsImages).toBe(true)
    expect(ATP_MODEL_CATALOG.find(model => model.id === 'deepseek-v4.1-flash-1214')?.supportsImages).toBe(true)
    expect(ATP_MODEL_CATALOG.find(model => model.id === 'deepseek-v4.1-flash-1017')?.supportsImages).toBe(true)
    expect(ATP_MODEL_CATALOG.find(model => model.id === 'glm-5.3')?.supportsImages).toBe(false)
  })
})

describe('Atp thinking switch', () => {
  it('sends only the switch and never a graded effort', () => {
    for (const value of ATP_REASONING_EFFORTS) {
      const built = buildAtpChatRequest(options({ reasoningEffort: effort(value) }))
      expect(built.body.enable_thinking).toBe(value !== 'none')
      expect(built.thinkingSent).toBe(true)
      expect(built.body).not.toHaveProperty('reasoning_effort')
      expect(built.body).not.toHaveProperty('thinking_budget')
    }
  })
  it('sends no thinking field at all when neither the call nor the settings ask for one', () => {
    const built = buildAtpChatRequest(options())
    expect(built.body).not.toHaveProperty('enable_thinking')
    expect(built.thinkingSent).toBe(false)
  })
  it('lets a per-call effort win over the configured default', () => {
    const settings = { ...defaultAtpSettings(), defaultReasoningEffort: 'high' as const }
    expect(buildAtpChatRequest(options(), undefined, settings).body.enable_thinking).toBe(true)
    expect(buildAtpChatRequest(options({ reasoningEffort: effort('none') }), undefined, settings).body.enable_thinking).toBe(false)
  })
  it('never sends an explicit cache field, because the deployments publish none', () => {
    const built = buildAtpChatRequest(options({ system: 'stable system' }))
    expect(built.body).not.toHaveProperty('prompt_cache_options')
    expect(JSON.stringify(built.body)).not.toContain('prompt_cache_breakpoint')
  })
})

describe('Atp tools and images', () => {
  it('declares tools with tool_choice and parallel calls, except under dynamic routing', () => {
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const routed = buildAtpChatRequest(options({ tools }))
    expect(routed.body.tools).toBeDefined()
    expect(routed.body).toHaveProperty('tool_choice', 'auto')
    const dynamic = buildAtpChatRequest(options({ model: 'auto', tools }))
    expect(dynamic.body.tools).toBeDefined()
    expect(dynamic.body).not.toHaveProperty('tool_choice')
  })
  it('maps image detail onto image_url and drops images a text-only model cannot take', () => {
    const image = { role: 'user', content: [{ type: 'image', data: 'aGVsbG8=', mediaType: 'image/png' }] } as unknown as Message
    const settings = { ...defaultAtpSettings(), imageDetail: 'high' as const }
    const built = buildAtpChatRequest(options({ messages: [image] }), undefined, settings)
    const user = (built.body.messages as Record<string, unknown>[])[0]
    const block = (user.content as Record<string, unknown>[])[0]
    expect(block.image_url).toMatchObject({ detail: 'high' })
    const textOnly = buildAtpChatRequest(options({ model: 'deepseek-v4-pro', messages: [image] }), undefined, settings)
    const dropped = ((textOnly.body.messages as Record<string, unknown>[])[0].content as Record<string, unknown>[])[0]
    expect(dropped.type).toBe('text')
    expect(String(dropped.text)).toContain('image omitted')
  })
  it('uses max_tokens for the caller output cap', () => {
    const built = buildAtpChatRequest(options({ maxTokens: 8192 }))
    expect(built.body.max_tokens).toBe(8192)
    expect(built.body).not.toHaveProperty('max_completion_tokens')
  })
})

describe('Atp stream and replay', () => {
  it('keeps parallel tool calls in separate blocks and reports the finish reason', () => {
    const state = createAtpStreamState({ model: 'qwen3.8-flash' })
    feedAtpChatChunk(state, frame({ tool_calls: [
      { index: 0, id: 'a', function: { name: 'one', arguments: '{"x":' } },
      { index: 1, id: 'b', function: { name: 'two', arguments: '{"y":' } },
    ] }))
    feedAtpChatChunk(state, frame({ tool_calls: [{ index: 0, function: { arguments: '1}' } }, { index: 1, function: { arguments: '2}' } }] }))
    const chunks = closeAtpStream(state)
    const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    expect(calls.map(call => call.arguments)).toEqual(['{"x":1}', '{"y":2}'])
    expect(finishOf(chunks)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })
  it('replays the same model reasoning_content and drops another model reasoning', () => {
    const state = createAtpStreamState({ model: 'qwen3.8-flash' })
    feedAtpChatChunk(state, frame({ reasoning_content: 'think' }))
    feedAtpChatChunk(state, frame({ content: 'answer' }))
    const finish = finishOf(closeAtpStream(state))
    const replayState = finish?.type === 'finish' ? finish.replayState : undefined
    expect(replayState).toBeDefined()
    const assistant = {
      role: 'assistant',
      content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'answer' }],
      source: { kind: 'test', provider: PROVIDER_ID, replayState },
    } as unknown as Message
    const same = buildAtpChatRequest(options({ messages: [assistant] }))
    expect((same.body.messages as Record<string, unknown>[])[0].reasoning_content).toBe('think')
    const other = buildAtpChatRequest(options({ model: 'kimi-k3', messages: [assistant] }))
    expect(JSON.stringify(other.body.messages)).not.toContain('think')
  })
  it('reads usage, emits it before finish and records the hit statistics', () => {
    const state = createAtpStreamState({ model: 'qwen3.8-flash' })
    processAtpStreamLine('data: ' + JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 2048, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 1024 }, completion_tokens_details: { reasoning_tokens: 8 } },
    }), state)
    const chunks = processAtpStreamLine('data: [DONE]', state)
    expect(chunks.map(chunk => chunk.type)).toEqual(['usage', 'finish'])
    recordAtpCacheUsage({ inputTokens: 1024, outputTokens: 20, cacheReadTokens: 1024, cacheWriteTokens: 0, reasoningTokens: 8 })
    expect(readAtpCacheStats()).toMatchObject({ requests: 1, missedInputTokens: 1024, cacheReadTokens: 1024, reasoningTokens: 8 })
  })
  it('splits fresh input from cache reads and never invents a cache write', () => {
    expect(parseAtpUsage({
      prompt_tokens: 10_000, completion_tokens: 500,
      prompt_tokens_details: { cached_tokens: 6_000 },
      completion_tokens_details: { reasoning_tokens: 200 },
    })).toMatchObject({ inputTokens: 4_000, cacheReadTokens: 6_000, outputTokens: 500, reasoningTokens: 200 })
  })
})
