import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CACHE_WARMUP_DEFAULTS, type CacheWarmupUsage } from '../../src/host/runtime/cache-warmup/contracts.ts'
import { cacheWarmupBudget, cacheWarmupSnapshot } from '../../src/host/runtime/cache-warmup/budget.ts'
import { cacheWarmupHitRatio } from '../../src/host/runtime/cache-warmup/usage.ts'
import {
  cacheWarmupUsageReports,
  cacheWarmupUsageSessions,
  recordCacheWarmupUsage,
  resetCacheWarmupForTests,
} from '../../src/host/runtime/cache-warmup/usage.ts'
import * as cacheWarmup from '../../src/host/runtime/cache-warmup/index.ts'

beforeEach(() => {
  resetCacheWarmupForTests()
})

function usage(input: {
  sessionId: string
  cached: number
  inputTokens?: number
  at?: number
  driftCause?: string
  provider?: string
}): CacheWarmupUsage {
  const inputTokens = input.inputTokens ?? 2
  const report: CacheWarmupUsage = {
    sessionId: input.sessionId,
    inputTokens,
    cacheReadTokens: input.cached,
    outputTokens: 10,
    totalTokens: inputTokens + input.cached,
    at: input.at ?? Date.now(),
  }
  if (input.driftCause !== undefined) report.driftCause = input.driftCause
  if (input.provider !== undefined) report.provider = input.provider
  return report
}

describe('gateway model switches', () => {
  it('requires a new hit streak after a model change or a return to a previous model', () => {
    const provider = 'copilot'
    const sessionId = 'switch'
    const a = 'gpt-6.1-sol'
    const b = 'claude-sonnet-5-5'
    const report = (model: string) => recordCacheWarmupUsage({
      ...usage({ sessionId, provider, cached: 80_000, inputTokens: 10, at: 100 }), model,
    })
    report(a)
    expect(report(a).consecutiveHits).toBe(2)
    expect(cacheWarmupBudget(sessionId, 200, undefined, provider, a).warmup).toBe(false)
    expect(cacheWarmupBudget(sessionId, 200, { consecutiveHits: 12, lastActiveAt: 100, hitRatio: 1 }, provider, b).warmup).toBe(true)
    expect(cacheWarmupUsageReports(sessionId, provider, b)).toEqual([])
    expect(report(b).consecutiveHits).toBe(1)
    expect(cacheWarmupUsageReports(sessionId, provider, a)).toEqual([])
    expect(report(a).consecutiveHits).toBe(1)
    expect(cacheWarmupUsageReports(sessionId, provider, a)).toHaveLength(1)
  })
})

describe('cacheWarmupHitRatio 定义', () => {
  it('命中率 = cached / (input + cached)，两字段是互斥的两半', () => {
    expect(cacheWarmupHitRatio({ inputTokens: 50, cacheReadTokens: 50 })).toBeCloseTo(0.5, 10)
    expect(cacheWarmupHitRatio({ inputTokens: 3, cacheReadTokens: 97 })).toBeCloseTo(0.97, 10)
    expect(cacheWarmupHitRatio({ inputTokens: 0, cacheReadTokens: 97 })).toBe(1)
    expect(cacheWarmupHitRatio({ inputTokens: 0, cacheReadTokens: 0 })).toBe(0)
  })

  it('非法/退化输入不会算出超过 1 或负数', () => {
    expect(cacheWarmupHitRatio({ inputTokens: 10, cacheReadTokens: 0 })).toBe(0)
    expect(cacheWarmupHitRatio({ inputTokens: -1, cacheReadTokens: -1 })).toBe(0)
    expect(cacheWarmupHitRatio({ inputTokens: Number.NaN, cacheReadTokens: 5 })).toBe(1)
    expect(cacheWarmupHitRatio({ inputTokens: 1, cacheReadTokens: 99 })).toBeLessThanOrEqual(1)
  })
})

describe('provider 作用域', () => {
  it('同一会话切换线路时不共享用量或稳态预算', () => {
    recordCacheWarmupUsage(usage({ sessionId: 'shared', cached: 98, provider: 'kimi-code' }))
    recordCacheWarmupUsage(usage({ sessionId: 'shared', cached: 98, provider: 'kimi-code' }))
    recordCacheWarmupUsage(usage({ sessionId: 'shared', cached: 0, inputTokens: 100, provider: 'codex-chatgpt' }))

    expect(cacheWarmupUsageReports('shared', 'kimi-code')).toHaveLength(2)
    expect(cacheWarmupUsageReports('shared', 'codex-chatgpt')).toHaveLength(1)
    expect(cacheWarmupUsageReports('shared', 'kimi-code')[0]?.cacheReadTokens).toBe(98)
    expect(cacheWarmupUsageReports('shared', 'codex-chatgpt')[0]?.cacheReadTokens).toBe(0)
    expect(cacheWarmupBudget('shared', Date.now(), undefined, 'kimi-code').warmup).toBe(false)
    expect(cacheWarmupBudget('shared', Date.now(), undefined, 'codex-chatgpt').warmup).toBe(true)
  })
})

describe('共享导出', () => {
  it('index 暴露宿主 install/result-tool 需要的全部符号', () => {
    for (const name of [
      'CACHE_WARMUP_DEFAULTS',
      'FileResultReferenceStore',
      'projectToolResult',
      'cacheWarmupBudget',
      'cacheWarmupSnapshot',
      'recordCacheWarmupUsage',
      'resetCacheWarmupForTests',
    ]) {
      expect(cacheWarmup).toHaveProperty(name)
    }
    // 零参构造的存储实例必须真的实现了 put/page/release。
    const store = new cacheWarmup.FileResultReferenceStore()
    expect(typeof store.put).toBe('function')
    expect(typeof store.page).toBe('function')
    expect(typeof store.release).toBe('function')
    expect(cacheWarmup.CACHE_WARMUP_DEFAULTS.maxResultBytes).toBe(8 * 1024 * 1024)
    expect(cacheWarmup.CACHE_WARMUP_DEFAULTS.maxSessionBytes).toBe(64 * 1024 * 1024)
  })
})

describe('CACHE_WARMUP_DEFAULTS', () => {
  it('预热期是 512-1024 token 量级的保守字符预算，稳态 8000', () => {
    expect(CACHE_WARMUP_DEFAULTS.warmupMaxChars).toBeGreaterThanOrEqual(512)
    expect(CACHE_WARMUP_DEFAULTS.warmupMaxChars).toBeLessThanOrEqual(2048)
    expect(CACHE_WARMUP_DEFAULTS.steadyStateMaxChars).toBe(8000)
    expect(CACHE_WARMUP_DEFAULTS.hitRatioThreshold).toBe(0.97)
    expect(CACHE_WARMUP_DEFAULTS.consecutiveHitsRequired).toBe(2)
  })
})

describe('cacheWarmupBudget 预热期判定', () => {
  it('没有任何报告时按最保守的预热预算处理', () => {
    const budget = cacheWarmupBudget('session-none')
    expect(budget.warmup).toBe(true)
    expect(budget.maxChars).toBe(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
    expect(budget.consecutiveHits).toBe(0)
    expect(budget.hitRatio).toBe(0)
  })

  it('不传 session 也返回预热预算（永远不会更激进）', () => {
    expect(cacheWarmupBudget().maxChars).toBe(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
    expect(cacheWarmupBudget().warmup).toBe(true)
  })

  it('一次高命中率仍留在预热期', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 99, inputTokens: 1 }))
    const budget = cacheWarmupBudget('s')
    expect(budget.warmup).toBe(true)
    expect(budget.maxChars).toBe(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
    expect(budget.consecutiveHits).toBe(1)
    expect(budget.hitRatio).toBeCloseTo(0.99, 5)
  })

  it('连续两次命中率 ≥ 0.97 才进入稳态 8000', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 97, inputTokens: 3 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 97, inputTokens: 3 }))
    const budget = cacheWarmupBudget('s')
    expect(budget.warmup).toBe(false)
    expect(budget.maxChars).toBe(8000)
    expect(budget.consecutiveHits).toBe(2)
    expect(budget.hitRatio).toBeCloseTo(0.97, 10)
  })

  it('刚好 0.97 计入，0.969 不计入', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 97, inputTokens: 3 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 97, inputTokens: 3 }))
    expect(cacheWarmupBudget('s').warmup).toBe(false)

    resetCacheWarmupForTests()
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 969, inputTokens: 31 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 969, inputTokens: 31 }))
    const budget = cacheWarmupBudget('s')
    expect(budget.warmup).toBe(true)
    expect(budget.consecutiveHits).toBe(0)
    expect(budget.hitRatio).toBeCloseTo(0.969, 10)
    expect(budget.maxChars).toBe(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
  })

  it('中间一次低命中率会截断连续计数', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 99, inputTokens: 1 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 50, inputTokens: 50 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 99, inputTokens: 1 }))
    const budget = cacheWarmupBudget('s')
    expect(budget.consecutiveHits).toBe(1)
    expect(budget.warmup).toBe(true)
  })

  it('旧公式会误判的真实形状（未命中多于命中）必须留在预热期', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 50, inputTokens: 50 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 100, inputTokens: 200 }))
    const budget = cacheWarmupBudget('s')
    expect(budget.consecutiveHits).toBe(0)
    expect(budget.warmup).toBe(true)
    expect(budget.hitRatio).toBeCloseTo(1 / 3, 10)
  })

  it('stable 与 first-request 不是漂移，真实 drift 仍会立即重置', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2, driftCause: 'first-request' }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2, driftCause: 'stable' }))
    const settled = cacheWarmupBudget('s')
    expect(settled.warmup).toBe(false)
    expect(settled.consecutiveHits).toBe(2)
    expect(settled.maxChars).toBe(8000)

    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2, driftCause: 'tools' }))
    expect(cacheWarmupBudget('s').warmup).toBe(true)
    expect(cacheWarmupBudget('s').consecutiveHits).toBe(0)
  })

  it('drift 重置连续计数，下一条请求立刻回落到预热预算', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2 }))
    expect(cacheWarmupBudget('s').warmup).toBe(false)

    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2, driftCause: 'prefix-changed' }))
    const budget = cacheWarmupBudget('s')
    expect(budget.consecutiveHits).toBe(0)
    expect(budget.warmup).toBe(true)
    expect(budget.maxChars).toBe(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
    expect(cacheWarmupSnapshot('s').usage.driftCauses).toEqual(['prefix-changed'])
  })

  it('预算计算不改写登记表（纯读）', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 99, inputTokens: 1 }))
    const before = JSON.stringify(cacheWarmupUsageReports('s'))
    cacheWarmupBudget('s')
    cacheWarmupBudget('s')
    expect(JSON.stringify(cacheWarmupUsageReports('s'))).toBe(before)
  })

  it('第二轨（短会话前缀完整延续）：1792 cached + 43 input 后紧接 1792 cached + 84 input（95.52%）仍计为连续命中进入稳态', () => {
    const t0 = 1_000_000
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 1792, inputTokens: 43, at: t0 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 1792, inputTokens: 84, at: t0 + 5_000 }))
    const budget = cacheWarmupBudget('s', t0 + 10_000)
    expect(budget.warmup).toBe(false)
    expect(budget.maxChars).toBe(8000)
    expect(budget.consecutiveHits).toBe(2)
    expect(budget.hitRatio).toBeCloseTo(1792 / (1792 + 84), 5)
  })

  it('第二轨边界：若缓存前缀比上一轮缩水或单轮新增超过 256 tokens，则不触发第二轨兜底', () => {
    const t0 = 1_000_000
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 1792, inputTokens: 43, at: t0 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 1536, inputTokens: 84, at: t0 + 5_000 }))
    expect(cacheWarmupBudget('s', t0 + 10_000).warmup).toBe(true)

    resetCacheWarmupForTests()
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 1792, inputTokens: 43, at: t0 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 1792, inputTokens: 300, at: t0 + 5_000 }))
    expect(cacheWarmupBudget('s', t0 + 10_000).warmup).toBe(true)
  })

  it('长会话稳态延续：上一轮 686848 cached + 385 input 的全部 256-token 块在本轮（687104 cached + 22991 input，96.76%）100% 命中时，保持稳态不清零', () => {
    const t0 = 1_000_000
    recordCacheWarmupUsage(usage({ sessionId: 's-long', cached: 686_592, inputTokens: 461, at: t0 }))
    recordCacheWarmupUsage(usage({ sessionId: 's-long', cached: 686_848, inputTokens: 385, at: t0 + 5_000 }))
    recordCacheWarmupUsage(usage({ sessionId: 's-long', cached: 687_104, inputTokens: 22_991, at: t0 + 10_000 }))
    const budget = cacheWarmupBudget('s-long', t0 + 15_000)
    expect(budget.warmup).toBe(false)
    expect(budget.maxChars).toBe(8000)
    expect(budget.consecutiveHits).toBe(3)
  })

  it('空闲超过 25 分钟（cacheTtlMs）自动预判缓存已冷，预算当场退回预热期 1200', () => {
    const t0 = 1_000_000
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 2000, inputTokens: 10, at: t0 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 2010, inputTokens: 10, at: t0 + 10_000 }))
    const warm = cacheWarmupBudget('s', t0 + 10_000 + CACHE_WARMUP_DEFAULTS.cacheTtlMs)
    expect(warm.warmup).toBe(false)
    expect(warm.maxChars).toBe(8000)

    // 超过 25 分钟 1 毫秒：自动回退预热期 1200
    const cold = cacheWarmupBudget('s', t0 + 10_000 + CACHE_WARMUP_DEFAULTS.cacheTtlMs + 1)
    expect(cold.warmup).toBe(true)
    expect(cold.maxChars).toBe(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
    expect(cold.consecutiveHits).toBe(0)
  })

  it('续热只延长当前缓存预算，不增加命中次数或覆盖切换模型后的冷启动', () => {
    const at = 1_000_000
    const sessionId = 'idle-renewed'
    const provider = 'kimi-code'
    for (const time of [at - 1, at]) {
      recordCacheWarmupUsage({ ...usage({ sessionId, provider, cached: 50_000, at: time }), model: 'k3' })
    }
    const lastWarmedAt = at + 20 * 60_000
    const now = at + 30 * 60_000
    const hint = { lastWarmedAt }
    expect(cacheWarmupBudget(sessionId, now, hint, provider, 'k3')).toMatchObject({ warmup: false, consecutiveHits: 2 })
    expect(cacheWarmupBudget(sessionId, now, hint, provider, 'k3.1-pro').warmup).toBe(true)
    expect(cacheWarmupBudget(sessionId, lastWarmedAt + CACHE_WARMUP_DEFAULTS.cacheTtlMs + 1, hint).warmup).toBe(true)
    expect(cacheWarmupUsageReports(sessionId)).toHaveLength(2)
  })

  it('进程重启后内存无报告时，可从持久化 durable 摘要恢复稳态（未超时）或在超时后保持预热', () => {
    const now = 5_000_000
    const settled = cacheWarmupBudget('s-restarted', now, {
      lastActiveAt: now - 60_000,
      consecutiveHits: 2,
      hitRatio: 0.98,
    })
    expect(settled.warmup).toBe(false)
    expect(settled.maxChars).toBe(8000)
    expect(settled.consecutiveHits).toBe(2)

    const expired = cacheWarmupBudget('s-restarted', now, {
      lastActiveAt: now - CACHE_WARMUP_DEFAULTS.cacheTtlMs - 1_000,
      consecutiveHits: 3,
      hitRatio: 0.99,
    })
    expect(expired.warmup).toBe(true)
    expect(expired.maxChars).toBe(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
    expect(expired.consecutiveHits).toBe(0)
  })
})

describe('recordCacheWarmupUsage 有界与健壮', () => {
  it('会话数有界：写 300 个会话只保留 256 个，最旧的被淘汰', () => {
    for (let index = 0; index < 300; index += 1) {
      recordCacheWarmupUsage(usage({ sessionId: `session-${index}`, cached: 98, inputTokens: 2, at: 1_000 + index }))
    }
    expect(cacheWarmupUsageSessions().length).toBeLessThanOrEqual(CACHE_WARMUP_DEFAULTS.maxUsageSessions)
    expect(cacheWarmupUsageSessions().length).toBe(256)
    // 最早的那个会话已经被淘汰，读回是空的，预算回到预热期。
    expect(cacheWarmupUsageReports('session-0')).toEqual([])
    expect(cacheWarmupBudget('session-0').warmup).toBe(true)
    expect(cacheWarmupUsageReports('session-299')).toHaveLength(1)
  })

  it('每会话报告条数有界（32 条环形）', () => {
    for (let index = 0; index < 40; index += 1) {
      recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2, at: 2_000 + index }))
    }
    expect(cacheWarmupUsageReports('s')).toHaveLength(CACHE_WARMUP_DEFAULTS.maxUsageReportsPerSession)
    expect(cacheWarmupSnapshot('s').usage.reports).toBe(32)
    expect(cacheWarmupUsageReports('s').at(-1)?.at).toBe(2_039)
  })

  it('坏输入不抛出，返回中性状态', () => {
    expect(() => recordCacheWarmupUsage(null as unknown as CacheWarmupUsage)).not.toThrow()
    expect(recordCacheWarmupUsage(null as unknown as CacheWarmupUsage).reports).toBe(0)
    expect(recordCacheWarmupUsage({} as CacheWarmupUsage).reports).toBe(0)
    expect(recordCacheWarmupUsage(usage({ sessionId: 's', cached: -5 })).hitRatio).toBe(0)
    expect(cacheWarmupBudget('s').warmup).toBe(true)
  })

  it('登记表本身抛异常时也不抛出（finally 路径安全）', () => {
    const spy = vi.spyOn(Map.prototype, 'set').mockImplementation(() => {
      throw new Error('registry exploded')
    })
    let state
    try {
      state = recordCacheWarmupUsage(usage({ sessionId: 'session-boom', cached: 98, inputTokens: 2 }))
    } finally {
      spy.mockRestore()
    }
    expect(state).toEqual({ sessionId: 'session-boom', reports: 0, consecutiveHits: 0, hitRatio: 0 })

    expect(recordCacheWarmupUsage(usage({ sessionId: 'session-boom', cached: 98, inputTokens: 2 })).reports).toBe(1)
  })

  it('读路径抛异常时预算与快照仍返回保守值（热路径不抛出）', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2 }))
    expect(cacheWarmupBudget('s').warmup).toBe(false)

    const spy = vi.spyOn(Map.prototype, 'get').mockImplementation(() => {
      throw new Error('registry get exploded')
    })
    let budget
    let snapshot
    try {
      budget = cacheWarmupBudget('s')
      snapshot = cacheWarmupSnapshot('s')
    } finally {
      spy.mockRestore()
    }
    expect(budget?.warmup).toBe(true)
    expect(budget?.maxChars).toBe(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
    expect(snapshot?.budget.warmup).toBe(true)
    expect(snapshot?.usage.reports).toBe(0)
    expect(snapshot?.usage.totals.inputTokens).toBe(0)
  })

  it('resetCacheWarmupForTests 清空登记表', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 98, inputTokens: 2 }))
    expect(cacheWarmupUsageSessions()).toHaveLength(1)
    resetCacheWarmupForTests()
    expect(cacheWarmupUsageSessions()).toHaveLength(0)
    expect(cacheWarmupBudget('s').warmup).toBe(true)
  })
})

describe('cacheWarmupSnapshot', () => {
  it('汇总 token、命中率与漂移原因，且两次调用结果一致', () => {
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 500, inputTokens: 500, at: 10 }))
    recordCacheWarmupUsage(usage({ sessionId: 's', cached: 990, inputTokens: 10, at: 20, driftCause: 'toolsets' }))

    const first = cacheWarmupSnapshot('s')
    const second = cacheWarmupSnapshot('s')
    expect(first).toEqual(second)
    expect(first.sessionId).toBe('s')
    expect(first.usage.reports).toBe(2)
    expect(first.usage.lastAt).toBe(20)
    expect(first.usage.totals.inputTokens).toBe(510)
    expect(first.usage.totals.cacheReadTokens).toBe(1490)
    expect(first.usage.totals.outputTokens).toBe(20)
    expect(first.usage.totals.totalTokens).toBe(2000)
    expect(first.usage.hitRatio).toBeCloseTo(0.99, 10)
    expect(first.usage.driftCauses).toEqual(['toolsets'])
    expect(first.defaults).toBe(CACHE_WARMUP_DEFAULTS)
    expect(first.sessions).toBe(1)
  })

  it('不带 session 时给全局快照', () => {
    recordCacheWarmupUsage(usage({ sessionId: 'a', cached: 98, inputTokens: 2 }))
    recordCacheWarmupUsage(usage({ sessionId: 'b', cached: 98, inputTokens: 2 }))
    const snapshot = cacheWarmupSnapshot()
    expect(snapshot.sessions).toBe(2)
    expect(snapshot.sessionId).toBeUndefined()
    expect(snapshot.usage.reports).toBe(0)
    expect(snapshot.budget.warmup).toBe(true)
  })
})
