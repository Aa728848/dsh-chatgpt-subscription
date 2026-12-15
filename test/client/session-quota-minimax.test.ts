import { describe, expect, it } from 'vitest'
import { minimaxToSnapshot } from '../../src/client/features/session-quota/adapters.ts'
import { zh } from '../../src/client/features/session-quota/locales.ts'
import type { MinimaxCodeWebStatus } from '../../src/shared/minimax-code-contracts.ts'

const NOW = Date.UTC(2030, 0, 1, 12, 0, 0)
const HOUR = 3_600_000
const DAY = 24 * HOUR

describe('MiniMax Code session quota', () => {
  it('draws the five-hour and weekly windows separately, shortest first', () => {
    const snapshot = minimaxToSnapshot({
      authenticated: true,
      quota: {
        label: 'Token Plan',
        usedPercent: 25,
        resetsAtMs: NOW + 3 * HOUR + 45 * 60_000,
        fetchedAtMs: NOW,
        windows: [
          {
            key: 'weekly',
            remainingPercent: 40,
            usedPercent: 60,
            used: 3000,
            total: 5000,
            resetsAtMs: NOW + 6 * DAY + 12 * HOUR,
          },
          {
            key: 'interval',
            remainingPercent: 75,
            usedPercent: 25,
            used: 250,
            total: 1000,
            resetsAtMs: NOW + 3 * HOUR + 45 * 60_000,
          },
        ],
      },
    } as unknown as MinimaxCodeWebStatus, undefined, zh, NOW)

    expect(snapshot?.planBadge).toBe('Token Plan')
    expect(snapshot?.bars.map((bar) => ({
      key: bar.key,
      label: bar.label,
      remainingPercent: bar.remainingPercent,
      resetText: bar.resetText,
      detailText: bar.detailText,
    }))).toEqual([
      {
        key: 'minimax-interval',
        label: zh.windowFiveHour,
        remainingPercent: 75,
        resetText: '3 小时 45 分钟后重置',
        detailText: '已用 250 / 1000',
      },
      {
        key: 'minimax-weekly',
        label: zh.windowWeekly,
        remainingPercent: 40,
        resetText: '6 天 12 小时后重置',
        detailText: '已用 3000 / 5000',
      },
    ])
    // The weekly window is tighter, so the folded summary follows it rather than the old headline.
    expect(snapshot?.summaryPercent).toBe(40)
    expect(snapshot?.summaryText).toBe('40%')
  })

  it('keeps the weekly boost instead of deriving its share from the unboosted used percent', () => {
    const snapshot = minimaxToSnapshot({
      authenticated: true,
      quota: {
        label: 'Token Plan',
        windows: [{ key: 'weekly', remainingPercent: 120, usedPercent: 0 }],
      },
    } as unknown as MinimaxCodeWebStatus, undefined, zh, NOW)

    expect(snapshot?.bars).toHaveLength(1)
    expect(snapshot?.bars[0]?.remainingPercent).toBe(120)
    expect(snapshot?.summaryText).toBe('120%')
  })

  it('falls back to the headline for an older host that has no window list', () => {
    const snapshot = minimaxToSnapshot({
      authenticated: true,
      quota: { label: 'Token Plan', usedPercent: 25, resetsAtMs: NOW + HOUR },
    } as unknown as MinimaxCodeWebStatus, undefined, zh, NOW)

    expect(snapshot?.bars).toHaveLength(1)
    expect(snapshot?.bars[0]).toMatchObject({ key: 'minimax-main', label: 'Token Plan', remainingPercent: 75 })
    expect(snapshot?.planBadge).toBeUndefined()
  })

  it('derives a share from usedPercent when a window carries no remaining share', () => {
    const snapshot = minimaxToSnapshot({
      authenticated: true,
      quota: {
        label: 'Token Plan',
        windows: [{ key: 'weekly', remainingPercent: null, usedPercent: 30 }],
      },
    } as unknown as MinimaxCodeWebStatus, undefined, zh, NOW)

    expect(snapshot?.bars.map((bar) => [bar.label, bar.remainingPercent])).toEqual([[zh.windowWeekly, 70]])
  })

  it('skips a window whose share was never measured instead of drawing it as zero', () => {
    const snapshot = minimaxToSnapshot({
      authenticated: true,
      quota: {
        label: 'Token Plan',
        windows: [
          { key: 'interval', remainingPercent: null, unlimited: true },
          { key: 'weekly', remainingPercent: 20, usedPercent: 80 },
        ],
      },
    } as unknown as MinimaxCodeWebStatus, undefined, zh, NOW)

    expect(snapshot?.bars.map((bar) => [bar.label, bar.remainingPercent])).toEqual([[zh.windowWeekly, 20]])
    expect(snapshot?.summaryPercent).toBe(20)
  })
})
