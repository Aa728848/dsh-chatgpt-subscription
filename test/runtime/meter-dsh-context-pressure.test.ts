// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import {
  RuntimeMeterCollector,
  readDshContextPressure,
} from '../../src/host/runtime/meter/collector.ts'
import { recordCacheWarmupUsage } from '../../src/host/runtime/cache-warmup/usage.ts'
import { defaultEstimateContextTokens } from '../../src/host/runtime/deepseek-v41-flash/state-anchor.ts'

function observedAgent(
  sessionId: string,
  getProjections: (session: unknown, keys: readonly string[]) => unknown,
) {
  const session = { id: sessionId, header: { id: sessionId } }
  return {
    session,
    ctx: {
      get: (name: string) => name === 'sessionProjections' ? { getProjections } : undefined,
    },
    options: { provider: 'kimi-code', model: 'k3' },
  }
}

describe('runtime meter DSH context pressure', () => {
  it('prefers DSH projected occupancy and capacity over local usage estimates', () => {
    const sessionId = 'meter-dsh-projected'
    recordCacheWarmupUsage({
      sessionId, provider: 'kimi-code', model: 'k3', inputTokens: 1000, cacheReadTokens: 9000,
      outputTokens: 10, totalTokens: 10_000, at: 1000,
    })
    const getProjections = vi.fn(() => ({
      values: { contextPressure: { pressureTokens: 12_000, projectedTokens: 15_000, contextWindow: 200_000 } },
    }))
    const agent = observedAgent(sessionId, getProjections)
    const collector = new RuntimeMeterCollector({
      now: () => 5000,
      estimateContextTokens: () => 999_999,
      resolveContextWindow: () => 500_000,
      resolveReservedOutputTokens: () => 64_000,
    })

    collector.onToolResult(sessionId, 3500)
    const sample = collector.sampleForPreStep(agent)!.snapshot
    expect(sample.contextTokens).toBe(15_000)
    expect(sample.contextWindow).toBe(200_000)
    expect(sample.at).toBe(5000)
    expect(getProjections).toHaveBeenCalledWith(agent.session, ['contextPressure'])
  })

  it('uses only the reported pressure when projected tokens are absent', () => {
    const agent = observedAgent('meter-dsh-pressure', () => ({
      values: { contextPressure: { pressureTokens: 12_000, contextWindow: 128_000 } },
    }))
    expect(readDshContextPressure(agent)).toEqual({ contextTokens: 12_000, contextWindow: 128_000 })
  })

  it('follows a projected contraction after compaction on the next sample', () => {
    const sessionId = 'meter-dsh-compaction'
    let projectedTokens = 20_000
    const agent = observedAgent(sessionId, () => ({
      values: { contextPressure: { pressureTokens: 18_000, projectedTokens, contextWindow: 128_000 } },
    }))
    const collector = new RuntimeMeterCollector({ estimateContextTokens: () => 999_999 })
    expect(collector.sampleForPreStep(agent)!.snapshot.contextTokens).toBe(20_000)
    collector.onCompactionEnd(sessionId)
    expect(collector.latestSnapshot(sessionId)?.contextTokens).toBeUndefined()
    projectedTokens = 4000
    expect(collector.sampleForPreStep(agent)!.snapshot.contextTokens).toBe(4000)
  })

  it('falls back to the prior estimate when the host exposes no projection', () => {
    const sessionId = 'meter-no-projection'
    const agent = observedAgent(sessionId, () => { throw new Error('projection unavailable') })
    const collector = new RuntimeMeterCollector({
      now: () => 5000,
      estimateContextTokens: () => 47_500,
      resolveContextWindow: () => 200_000,
    })
    expect(collector.sampleForPreStep(agent)!.snapshot).toMatchObject({
      contextTokens: 47_500,
      contextWindow: 200_000,
    })
  })

  it('treats zero projected occupancy as a real post-compaction sample', () => {
    const agent = observedAgent('meter-dsh-zero', () => ({
      values: { contextPressure: { pressureTokens: 0, projectedTokens: 0, contextWindow: 128_000 } },
    }))
    expect(readDshContextPressure(agent)).toEqual({ contextTokens: 0, contextWindow: 128_000 })
  })

  it('shares the projected occupancy with default anchor estimates', () => {
    const agent = observedAgent('meter-dsh-anchor', () => ({
      values: { contextPressure: { pressureTokens: 9000, projectedTokens: 14_000, contextWindow: 128_000 } },
    }))
    expect(defaultEstimateContextTokens(agent, 100_000)).toBe(14_000)
  })
})
