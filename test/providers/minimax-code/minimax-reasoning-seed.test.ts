/**
 * MiniMax Code 不承载精简思考示范：即使旧配置点名该线路，请求也必须保持原样。
 */
import { describe, expect, it } from 'vitest'
import { buildMinimaxRequest } from '../../../src/host/providers/minimax-code/mapper.ts'
import { PROVIDER_ID } from '../../../src/host/providers/minimax-code/types.ts'
import { insertReasoningSeed } from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'

const ORIGINAL = [
  { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
  { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
] as const

describe('MiniMax Code reasoning seed support', () => {
  it('leaves the request untouched', () => {
    const seeded = insertReasoningSeed(ORIGINAL, PROVIDER_ID, 'MiniMax-M4')
    expect(seeded).toBe(ORIGINAL)

    const body = buildMinimaxRequest({ provider: PROVIDER_ID, model: 'MiniMax-M4', messages: ORIGINAL } as never)
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
    ])
  })
})