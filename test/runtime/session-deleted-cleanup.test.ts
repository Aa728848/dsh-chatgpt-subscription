import { describe, expect, it } from 'vitest'
import { createStateAnchorSessionStore } from '../../src/host/runtime/deepseek-v41-flash/state-anchor.ts'
import { installGoalSummary } from '../../src/host/runtime/goal-summary/index.ts'
import {
  cacheWarmupUsageReports,
  clearCacheWarmupUsage,
  recordCacheWarmupUsage,
  resetCacheWarmupForTests,
} from '../../src/host/runtime/cache-warmup/usage.ts'

describe('session deleted cleanup helpers', () => {
  it('按会话 ID 精准清理状态锚、目标摘要待办与缓存用量，不影响其他会话', () => {
    resetCacheWarmupForTests()
    const stateStore = createStateAnchorSessionStore()
    stateStore.statesBySessionId.set('s-gone', {} as never)
    stateStore.statesBySessionId.set('s-keep', {} as never)
    stateStore.pendingCompactions.add('s-gone')
    stateStore.pendingCompactions.add('s-keep')

    const goalSummary = installGoalSummary({})
    goalSummary.request('s-gone', 'x'.repeat(260), { provider: 'p', model: 'm' })
    goalSummary.request('s-keep', 'y'.repeat(260), { provider: 'p', model: 'm' })

    recordCacheWarmupUsage({
      sessionId: 's-gone',
      provider: 'kimi-code',
      model: 'k2',
      inputTokens: 100,
      cacheReadTokens: 200,
      outputTokens: 50,
      totalTokens: 350,
      at: 1000,
    })
    recordCacheWarmupUsage({
      sessionId: 's-keep',
      provider: 'kimi-code',
      model: 'k2',
      inputTokens: 100,
      cacheReadTokens: 200,
      outputTokens: 50,
      totalTokens: 350,
      at: 1000,
    })

    stateStore.deleteSession('s-gone')
    goalSummary.deleteSession('s-gone')
    clearCacheWarmupUsage('s-gone')

    expect(stateStore.statesBySessionId.has('s-gone')).toBe(false)
    expect(stateStore.pendingCompactions.has('s-gone')).toBe(false)
    expect(stateStore.statesBySessionId.has('s-keep')).toBe(true)
    expect(stateStore.pendingCompactions.has('s-keep')).toBe(true)
    expect(cacheWarmupUsageReports('s-gone', 'kimi-code', 'k2')).toEqual([])
    expect(cacheWarmupUsageReports('s-keep', 'kimi-code', 'k2')).toHaveLength(1)

    goalSummary.dispose()
    resetCacheWarmupForTests()
  })
})
