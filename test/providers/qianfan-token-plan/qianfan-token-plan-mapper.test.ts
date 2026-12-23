import { describe, expect, it } from 'vitest'
import {
  buildQianfanChatRequest,
  createQianfanStreamState,
  feedQianfanChatChunk,
  parseQianfanUsage,
  processQianfanStreamLine,
  closeQianfanStream,
} from '../../../src/host/providers/qianfan-token-plan/mapper.ts'
import { defaultQianfanSettings } from '../../../src/host/providers/qianfan-token-plan/token-store.ts'
import { QIANFAN_REASONING_EFFORTS, type QianfanReasoningEffort } from '../../../src/shared/qianfan-token-plan-contracts.ts'

const settings = defaultQianfanSettings()

function baseOptions(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'qianfan-token-plan',
    model: 'deepseek-v4.1-flash',
    system: 'be concise',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...overrides,
  } as never
}

describe('qianfan chat request', () => {
  it('lifts the leading system text into one system message', () => {
    const { body } = buildQianfanChatRequest(baseOptions(), undefined, settings)
    expect((body.messages as Array<Record<string, unknown>>)[0]).toMatchObject({ role: 'system', content: 'be concise' })
    expect(body.stream).toBe(true)
  })

  it('sends no reasoning field when no effort resolved', () => {
    const built = buildQianfanChatRequest(baseOptions(), undefined, settings)
    expect(built.thinkingSent).toBe(false)
    expect('reasoning_effort' in built.body).toBe(false)
  })

  it('sends every declared reasoning effort and drops an unknown value', () => {
    for (const effort of QIANFAN_REASONING_EFFORTS) {
      const built = buildQianfanChatRequest(baseOptions(), undefined, { ...settings, defaultReasoningEffort: effort })
      expect(built.thinkingSent).toBe(true)
      expect(built.body.reasoning_effort).toBe(effort)
    }
    const unknown = buildQianfanChatRequest(baseOptions(), undefined, { ...settings, defaultReasoningEffort: 'xhigh' as QianfanReasoningEffort })
    expect(unknown.thinkingSent).toBe(false)
    expect('reasoning_effort' in unknown.body).toBe(false)
  })

  it('sends images for both V4.1 Flash ids and every other model', () => {
    const image = { role: 'user', content: [{ type: 'image', data: 'aGVsbG8=', mediaType: 'image/png' }] } as never
    const detailed = { ...settings, imageDetail: 'high' as const }
    for (const model of ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017']) {
      const built = buildQianfanChatRequest(baseOptions({ model, messages: [image] }), undefined, detailed)
      const block = ((built.body.messages as Array<Record<string, any>>)[1]!.content as Array<Record<string, any>>)[0]!
      expect(block, model).toMatchObject({ type: 'image_url', image_url: { detail: 'high' } })
    }
    const legacyTextRow = buildQianfanChatRequest(baseOptions({ model: 'deepseek-v4-pro', messages: [image] }), undefined, detailed)
    const forwarded = ((legacyTextRow.body.messages as Array<Record<string, any>>)[1]!.content as Array<Record<string, any>>)[0]!
    expect(forwarded).toMatchObject({ type: 'image_url', image_url: { detail: 'high' } })
    expect(JSON.stringify(forwarded)).toContain('data:image/png;base64,aGVsbG8=')
    expect(JSON.stringify(legacyTextRow.body)).not.toContain('image omitted')
  })

  it('maps tools onto the OpenAI function shape', () => {
    const { body } = buildQianfanChatRequest(baseOptions({ tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }] }), undefined, settings)
    const tools = body.tools as Array<Record<string, any>>
    expect(tools[0].type).toBe('function')
    expect(tools[0].function.name).toBe('read_file')
  })
})

describe('qianfan stream mapping', () => {
  it('turns reasoning and text deltas into ordered blocks', () => {
    const state = createQianfanStreamState({ model: 'deepseek-v4.1-flash' })
    const chunks = [
      ...feedQianfanChatChunk(state, { choices: [{ delta: { reasoning_content: 'why' } }] }),
      ...feedQianfanChatChunk(state, { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] }),
    ]
    expect(chunks.filter(chunk => chunk.type === 'reasoning-delta')).toHaveLength(1)
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toHaveLength(1)
    const finished = closeQianfanStream(state)
    expect(finished.some(chunk => chunk.type === 'finish')).toBe(true)
  })

  it('reads cache hits out of prompt_tokens_details', () => {
    const usage = parseQianfanUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 60 } })
    expect(usage?.cacheReadTokens).toBe(60)
    expect(usage?.inputTokens).toBe(40)
  })

  it('ends the stream on [DONE] and never after that', () => {
    const state = createQianfanStreamState({ model: 'glm-5.3' })
    const done = processQianfanStreamLine('data: [DONE]', state)
    expect(state.done).toBe(true)
    expect(done.some(chunk => chunk.type === 'finish')).toBe(true)
    expect(processQianfanStreamLine('data: {"choices":[]}', state)).toEqual([])
  })
})
