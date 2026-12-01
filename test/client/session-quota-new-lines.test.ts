import { describe, expect, it } from 'vitest'
import {
  SESSION_QUOTA_ADAPTERS,
  alibabaTokenPlanToSnapshot,
  arkToSnapshot,
  copilotToSnapshot,
  longcatToSnapshot,
  openCodeZenToSnapshot,
  qianfanTokenPlanToSnapshot,
  tencentTokenHubToSnapshot,
  xiaomiMimoToSnapshot,
} from '../../src/client/features/session-quota/adapters.ts'
import { zh } from '../../src/client/features/session-quota/locales.ts'

/**
 * These adapters exist so the session panel says something true about the eight lines added
 * alongside them. The two things worth pinning: a plan's windows are drawn from what the
 * control plane actually said, and a line with no quota interface never draws a 0% bar.
 */

const cacheStats = { requests: 3, missedInputTokens: 250, cacheReadTokens: 750, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 }

describe('plan-backed lines draw the windows the control plane published', () => {
  it('turns spent shares into remaining shares', () => {
    const snapshot = arkToSnapshot(
      {
        status: { authenticated: true, cacheStats },
        quota: {
          plan: 'coding',
          planLabel: 'Coding Plan',
          tier: 'pro',
          checkedAt: 0,
          windows: [
            { level: 'session', label: '5 小时', usedPercent: 25, amount: null, limit: null, resetsAt: 0 },
            { level: 'weekly', label: '周', usedPercent: 90, amount: null, limit: null, resetsAt: 0 },
          ],
        },
      } as never,
      undefined,
      zh,
      0,
    )
    expect(snapshot?.providerId).toBe('volcengine-ark')
    expect(snapshot?.planBadge).toBe('pro')
    expect(snapshot?.bars.map(bar => [bar.label, bar.remainingPercent])).toEqual([
      ['5 小时', 75],
      ['周', 10],
    ])
    // The tightest window drives the folded summary.
    expect(snapshot?.summaryPercent).toBe(10)
  })

  it('falls back to the cache bar when no account credential is stored', () => {
    const snapshot = tencentTokenHubToSnapshot(
      { status: { authenticated: true, cacheStats }, quota: null } as never,
      undefined,
      zh,
      0,
    )
    expect(snapshot?.bars.map(bar => bar.key)).toEqual(['cache-hit'])
  })

  it('draws nothing for a deployment that publishes no interface, instead of an empty meter', () => {
    const snapshot = alibabaTokenPlanToSnapshot(
      {
        status: { authenticated: true },
        quota: { deployment: 'qwencloud', deploymentLabel: 'Qwen Cloud', tier: null, checkedAt: 0, windows: [] },
      } as never,
      undefined,
      zh,
      0,
    )
    expect(snapshot).toBeNull()
  })
})

describe('copilot reads the account that would serve the next request', () => {
  it('draws that account windows and its plan', () => {
    const snapshot = copilotToSnapshot(
      {
        accounts: [
          { id: 'a', alias: 'a', isPrimary: true, planLabel: 'Pro' },
          {
            id: 'b',
            alias: 'b',
            isPrimary: false,
            planLabel: 'Business',
            quota: { fetchedAt: 0, windows: [{ label: 'premium', usedPercent: 40 }] },
          },
        ],
        activeAccountId: 'b',
        selectedAccountId: 'b',
      } as never,
      undefined,
      zh,
      0,
    )
    expect(snapshot?.planBadge).toBe('Business')
    expect(snapshot?.bars.map(bar => bar.remainingPercent)).toEqual([60])
  })

  it('has nothing to draw before any account measured a window', () => {
    expect(
      copilotToSnapshot({ accounts: [{ id: 'a', alias: 'a', isPrimary: true }], activeAccountId: 'a' } as never, undefined, zh, 0),
    ).toBeNull()
  })
})

describe('lines with no quota interface report cache traffic only', () => {
  const cases = [
    ['qianfan-token-plan', qianfanTokenPlanToSnapshot],
    ['longcat', longcatToSnapshot],
    ['xiaomi-mimo', xiaomiMimoToSnapshot],
    ['opencode-zen', openCodeZenToSnapshot],
  ] as const

  for (const [providerId, convert] of cases) {
    it(`${providerId} draws a cache bar and no quota bar`, () => {
      const snapshot = convert({ cacheStats } as never, undefined, zh)
      expect(snapshot?.providerId).toBe(providerId)
      expect(snapshot?.bars).toHaveLength(1)
      expect(snapshot?.bars[0].key).toBe('cache-hit')
      expect(snapshot?.bars[0].remainingPercent).toBe(75)
    })

    it(`${providerId} reports "not measured" rather than zero`, () => {
      expect(convert({ cacheStats: { ...cacheStats, cacheReadTokens: 0, missedInputTokens: 0, cacheWriteTokens: 0 } } as never, undefined, zh)).toBeNull()
      expect(convert({} as never, undefined, zh)).toBeNull()
    })
  }
})

describe('the registry carries one entry per new line', () => {
  it('has all eight', () => {
    for (const id of ['volcengine-ark', 'copilot', 'qianfan-token-plan', 'longcat', 'xiaomi-mimo', 'tencent-tokenhub', 'alibaba-token-plan', 'opencode-zen']) {
      expect(SESSION_QUOTA_ADAPTERS.get(id)?.providerId).toBe(id)
    }
  })
})
