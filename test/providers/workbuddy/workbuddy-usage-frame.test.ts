import { describe, expect, it } from 'vitest'
import { closeStream, createStreamState, processStreamLine } from '../../../src/host/providers/workbuddy/mapper.ts'

function feed(lines: readonly unknown[]) {
  const state = createStreamState('hy4')
  const chunks = lines.flatMap((line) => processStreamLine(`data: ${typeof line === 'string' ? line : JSON.stringify(line)}`, state))
  chunks.push(...closeStream(state))
  return { state, chunks }
}

describe('WorkBuddy final usage frame', () => {
  it('reads the billed credit, the promotional quota and the hit-only cache count', () => {
    const { state, chunks } = feed([
      { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 8000, completion_tokens: 10,
          prompt_cache_hit_tokens: 7808, prompt_cache_miss_tokens: 192,
          credit: 0.02,
          quota: { model: 'hy4', percent: 85, reset_at: '1900000000' },
        },
      },
    ])
    expect(state.credit).toBe(0.02)
    expect(state.quota).toEqual({ model: 'hy4', percent: 85, resetAt: 1_900_000_000_000 })
    const usage = chunks.find((chunk) => chunk.type === 'usage') as any
    expect(usage.usage.cacheReadTokens).toBe(7808)
    expect(usage.usage.inputTokens).toBe(192)
  })

  it('drops a malformed credit instead of counting it', () => {
    const { state } = feed([
      { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, credit: 'NaN' } },
    ])
    expect(state.credit).toBeNull()
    expect(state.quota).toBeNull()
  })
})

describe('WorkBuddy leaked reasoning tags', () => {
  it('moves a trace the parser sent as content into the reasoning channel, across chunk splits', () => {
    const { chunks } = feed([
      { choices: [{ index: 0, delta: { content: '<thi' } }] },
      { choices: [{ index: 0, delta: { content: 'nk:6124c78e>plan the' } }] },
      { choices: [{ index: 0, delta: { content: ' work</think:6124c78e>Answer' } }] },
      { choices: [{ index: 0, delta: { content: ' here.' }, finish_reason: 'stop' }] },
    ])
    const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk: any) => chunk.text).join('')
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk: any) => chunk.text).join('')
    expect(reasoning).toBe('plan the work')
    expect(text).toBe('Answer here.')
  })

  it('leaves a reply that only mentions the tag mid-text untouched', () => {
    const { chunks } = feed([
      { choices: [{ index: 0, delta: { content: 'Use <think:x> tags' }, finish_reason: 'stop' }] },
    ])
    expect(chunks.some((chunk) => chunk.type === 'reasoning-delta')).toBe(false)
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk: any) => chunk.text).join('')).toBe('Use <think:x> tags')
  })
})
