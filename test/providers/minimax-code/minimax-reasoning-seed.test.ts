/**
 * MiniMax Code 线路上的推理风格示范：种子回合以未签名 `thinking` 块送出。
 */
import { describe, expect, it } from 'vitest'
import { buildMinimaxRequest } from '../../../src/host/providers/minimax-code/mapper.ts'
import { PROVIDER_ID } from '../../../src/host/providers/minimax-code/types.ts'
import {
  insertReasoningSeed,
  REASONING_SEED_EXCHANGES,
  REASONING_SEED_INITIAL_EXCHANGES,
  type SeedMessage,
} from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'

const SEED = REASONING_SEED_EXCHANGES.slice(0, REASONING_SEED_INITIAL_EXCHANGES).map(exchange => exchange.reasoning)

function seedMessages(model: string, provider = PROVIDER_ID): readonly SeedMessage[] {
  return insertReasoningSeed([
    { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
    { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
  ], provider, model)
}

function options(model: string, messages: readonly SeedMessage[]) {
  return { provider: PROVIDER_ID, model, messages } as never
}

function assistants(body: Record<string, unknown>): Array<{ role: string; content: Array<Record<string, unknown>> }> {
  return (body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>).filter(message => message.role === 'assistant')
}

function asText(body: Record<string, unknown>): unknown[] {
  return assistants(body).map(message => message.content.map(block => block['text']))
}

describe('minimax reasoning seed', () => {
  it('sends the seed turns as unsigned thinking blocks under a replay scope', () => {
    const body = buildMinimaxRequest(options('MiniMax-M4', seedMessages('MiniMax-M4')), undefined, { authOwner: 'owner-1', route: PROVIDER_ID })
    expect(assistants(body).map(message => message.content)).toEqual(SEED.map(reasoning => [{ type: 'thinking', thinking: reasoning }]))
  })

  it('keeps the seed as text without a replay scope', () => {
    expect(asText(buildMinimaxRequest(options('MiniMax-M4', seedMessages('MiniMax-M4'))))).toEqual(SEED.map(reasoning => [reasoning]))
  })

  it('keeps a seed addressed to another model or another line as text', () => {
    const scope = { authOwner: 'owner-1', route: PROVIDER_ID }
    expect(asText(buildMinimaxRequest(options('MiniMax-M3', seedMessages('MiniMax-M4')), undefined, scope))).toEqual(SEED.map(reasoning => [reasoning]))
    expect(asText(buildMinimaxRequest(options('MiniMax-M4', seedMessages('MiniMax-M4', 'qoder')), undefined, scope))).toEqual(SEED.map(reasoning => [reasoning]))
  })

  it('keeps a seed whose envelope no longer lines up with its blocks as text', () => {
    const messages = seedMessages('MiniMax-M4')
    const turn = messages.find(message => message.role === 'assistant')
    ;(turn?.source as { replayState: { blocks: unknown[] } }).replayState.blocks = []
    const body = buildMinimaxRequest(options('MiniMax-M4', messages), undefined, { authOwner: 'owner-1', route: PROVIDER_ID })
    // Only the tampered turn degrades; the other four still line up and stay thinking blocks.
    expect(assistants(body).map(message => message.content)).toEqual([
      [{ type: 'text', text: SEED[0] }],
      ...SEED.slice(1).map(reasoning => [{ type: 'thinking', thinking: reasoning }]),
    ])
  })
})
