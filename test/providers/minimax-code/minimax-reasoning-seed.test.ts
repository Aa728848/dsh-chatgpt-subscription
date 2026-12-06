/**
 * MiniMax Code 只接受上游签发的思考历史：全局 listener 插入的 synthetic 回合
 * 只能作为 adapter 的捕获占位，任何情况下都不能落到 Messages wire。
 */
import { describe, expect, it } from 'vitest'
import { buildMinimaxRequest } from '../../../src/host/providers/minimax-code/mapper.ts'
import { PROVIDER_ID } from '../../../src/host/providers/minimax-code/types.ts'
import {
  insertReasoningSeed,
  REASONING_SEED_EXCHANGES,
  type SeedMessage,
} from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'

function seedMessages(): readonly SeedMessage[] {
  return insertReasoningSeed([
    { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
    { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
  ], PROVIDER_ID, 'MiniMax-M4')
}

function options(messages: readonly SeedMessage[]) {
  return { provider: PROVIDER_ID, model: 'MiniMax-M4', messages } as never
}

describe('minimax synthetic reasoning seed guard', () => {
  it('drops every synthetic seed turn while preserving live history', () => {
    const scoped = buildMinimaxRequest(options(seedMessages()), undefined, { authOwner: 'owner-1', route: PROVIDER_ID })
    const unscoped = buildMinimaxRequest(options(seedMessages()))

    for (const body of [scoped, unscoped]) {
      expect(body.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
      ])
      expect(JSON.stringify(body)).not.toContain(REASONING_SEED_EXCHANGES[0]!.reasoning)
      expect(JSON.stringify(body)).not.toContain('Practice round')
    }
  })
})