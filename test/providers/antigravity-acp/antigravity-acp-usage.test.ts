import { describe, expect, it } from 'vitest'
import {
  normalizeAcpUsage,
  readAcpUsage,
  type AcpUsageCursor,
} from '../../../src/host/providers/antigravity-acp/usage.ts'

const ZERO: AcpUsageCursor = { outputTokens: 0, thoughtTokens: 0 }

describe('Antigravity ACP usage normalization', () => {
  it('reports the first sample as this step and later samples by increment', () => {
    const first = normalizeAcpUsage({ inputTokens: 11, outputTokens: 7, thoughtTokens: 2 }, ZERO)
    expect(first.usage).toEqual({ inputTokens: 11, outputTokens: 7, reasoningTokens: 2 })
    const next = normalizeAcpUsage(
      { inputTokens: 14, outputTokens: 20, thoughtTokens: 5 },
      first.cursor,
    )
    expect(next.usage).toEqual({ inputTokens: 14, outputTokens: 13, reasoningTokens: 3 })
    expect(next.cursor).toEqual({ outputTokens: 20, thoughtTokens: 5 })
  })

  it('treats a smaller output count as a restarted turn, not a negative increment', () => {
    const restarted = normalizeAcpUsage(
      { inputTokens: 9, outputTokens: 4, thoughtTokens: 1 },
      { outputTokens: 20, thoughtTokens: 5 },
    )
    expect(restarted.usage).toEqual({ inputTokens: 9, outputTokens: 4, reasoningTokens: 1 })
    expect(restarted.cursor).toEqual({ outputTokens: 4, thoughtTokens: 1 })
  })

  it('uses an unknown resumed baseline only to establish the cursor', () => {
    const resumed = normalizeAcpUsage({ inputTokens: 8, outputTokens: 30, thoughtTokens: 6 }, null)
    expect(resumed.usage).toBeUndefined()
    expect(resumed.cursor).toEqual({ outputTokens: 30, thoughtTokens: 6 })
    const next = normalizeAcpUsage({ inputTokens: 8, outputTokens: 42, thoughtTokens: 8 }, resumed.cursor)
    expect(next.usage).toEqual({ inputTokens: 8, outputTokens: 12, reasoningTokens: 2 })
  })

  it('preserves absent cache counters and an explicit zero', () => {
    expect(readAcpUsage({ inputTokens: 1, outputTokens: 2 })).toEqual({ inputTokens: 1, outputTokens: 2 })
    expect(readAcpUsage({
      inputTokens: 1,
      outputTokens: 2,
      cachedReadTokens: 0,
      cachedWriteTokens: 3,
    })).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cachedReadTokens: 0,
      cachedWriteTokens: 3,
    })
  })

  it('keeps cache counters out of the DSH usage sample', () => {
    const result = normalizeAcpUsage(
      { inputTokens: 10, outputTokens: 5, cachedReadTokens: 900, cachedWriteTokens: 20 },
      ZERO,
    )
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(result.usage).not.toHaveProperty('cacheReadTokens')
    expect(result.usage).not.toHaveProperty('cacheWriteTokens')
  })
})
