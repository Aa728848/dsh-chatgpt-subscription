/** MiniMax Code only carries the measured DeepSeek seed; its own models and ordinary replay stay closed. */
import { describe, expect, it } from 'vitest'
import { buildMinimaxRequest } from '../../../src/host/providers/minimax-code/mapper.ts'
import { PROVIDER_ID } from '../../../src/host/providers/minimax-code/types.ts'
import {
  REASONING_SEED_EXCHANGES,
  REASONING_SEED_INITIAL_EXCHANGES,
  insertReasoningSeed,
  type SeedMessage,
} from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'

const ORIGINAL: readonly SeedMessage[] = [
  { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
  { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
]

describe('MiniMax Code reasoning seed support', () => {
  it('leaves MiniMax own models untouched', () => {
    const seeded = insertReasoningSeed(ORIGINAL, PROVIDER_ID, 'MiniMax-M4')
    expect(seeded).toBe(ORIGINAL)

    const body = buildMinimaxRequest({ provider: PROVIDER_ID, model: 'MiniMax-M4', messages: ORIGINAL } as never)
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
    ])
  })

  it('serializes the scoped DeepSeek seed as unsigned thinking and keeps unscoped requests on text fallback', () => {
    const model = 'DeepSeek-Flash'
    const messages = insertReasoningSeed(ORIGINAL, PROVIDER_ID, model)
    expect(messages).not.toBe(ORIGINAL)
    const options = { provider: PROVIDER_ID, model, messages } as unknown as GenerateOptions
    const expected = REASONING_SEED_EXCHANGES.slice(0, REASONING_SEED_INITIAL_EXCHANGES).map((exchange) => exchange.reasoning)
    const scoped = buildMinimaxRequest(options, undefined, { authOwner: 'owner-hash', route: PROVIDER_ID })
    const scopedAssistants = (scoped.messages as Record<string, unknown>[]).filter((message) => message.role === 'assistant')
    expect(scopedAssistants.map((message) => message.content)).toEqual(expected.map((thinking) => [{ type: 'thinking', thinking }]))

    const unscoped = buildMinimaxRequest(options)
    const unscopedAssistants = (unscoped.messages as Record<string, unknown>[]).filter((message) => message.role === 'assistant')
    expect(unscopedAssistants.map((message) => message.content)).toEqual(expected.map((text) => [{ type: 'text', text }]))
  })

  it('does not let ordinary or cross-model reasoning use the unsigned seed path', () => {
    const model = 'DeepSeek-Flash'
    const reasoning = REASONING_SEED_EXCHANGES[0]!.reasoning
    const seeded = insertReasoningSeed(ORIGINAL, PROVIDER_ID, model).find((message) => message.role === 'assistant')!
    const crossModel = structuredClone(seeded) as SeedMessage
    const source = crossModel.source as { replayState: { response: Record<string, unknown> } }
    source.replayState.response.model = 'MiniMax-M4'
    const ordinary: SeedMessage = {
      role: 'assistant',
      content: [{ type: 'reasoning', text: reasoning }],
      source: { kind: 'model', provider: PROVIDER_ID, model },
    }
    for (const assistant of [ordinary, crossModel]) {
      const body = buildMinimaxRequest({
        provider: PROVIDER_ID, model, messages: [ORIGINAL[0], ORIGINAL[1], assistant],
      } as unknown as GenerateOptions, undefined, { authOwner: 'owner-hash', route: PROVIDER_ID })
      const assistants = (body.messages as Record<string, unknown>[]).filter((message) => message.role === 'assistant')
      expect(assistants).toHaveLength(1)
      expect(assistants[0]?.content).toEqual([{ type: 'text', text: reasoning }])
    }
  })
})
