import { describe, expect, it } from 'vitest'
import { minimaxToSnapshot } from '../../../src/client/features/session-quota/adapters.ts'
import { en } from '../../../src/client/features/session-quota/locales.ts'
import { dictionary as ru } from '../../../src/client/locales-ru/minimax-code.ts'
import { zh } from '../../../src/client/providers/minimax-code/locales.ts'
import { selectBadgeFacts } from '../../../src/client/providers/minimax-code/MinimaxCodeComposerQuota.tsx'
import type { MinimaxCodeWebStatus } from '../../../src/shared/minimax-code-contracts.ts'

describe('MiniMax Code composer quota badge', () => {
  it('shows the tightest of the five-hour and weekly windows and names both in the tooltip', () => {
    const facts = selectBadgeFacts({
      quota: {
        label: 'Token Plan',
        usedPercent: 25,
        windows: [
          { key: 'interval', remainingPercent: 75, usedPercent: 25 },
          { key: 'weekly', remainingPercent: 20, usedPercent: 80 },
        ],
      },
    } as unknown as MinimaxCodeWebStatus)

    expect(facts?.text).toBe('20%')
    expect(facts?.level).toBe('warning')
    expect(facts?.tooltip).toContain('5-hour 75% left')
    expect(facts?.tooltip).toContain('weekly 20% left')
  })

  it.each([
    { remainingPercent: null, usedPercent: 97, text: '3%', level: 'danger' },
    { remainingPercent: 5.1, usedPercent: 94.9, text: '5%', level: 'warning' },
    { remainingPercent: 20.1, usedPercent: 79.9, text: '20%', level: 'normal' },
  ])('matches the panel when weekly usage is $usedPercent%', ({ remainingPercent, usedPercent, text, level }) => {
    const status = {
      authenticated: true,
      quota: {
        label: 'Token Plan',
        windows: [
          { key: 'weekly', remainingPercent, usedPercent },
          { key: 'interval', remainingPercent: 75 },
        ],
      },
    } as MinimaxCodeWebStatus
    const panel = minimaxToSnapshot(status, undefined, en)
    const badge = selectBadgeFacts(status)
    expect(panel).toMatchObject({ summaryText: text, summaryLevel: level })
    expect(badge).toMatchObject({ text, level })
    expect(badge?.tooltip).toContain(`5-hour 75% left · weekly ${text} left`)
  })

  it('ignores unlimited windows and keeps boosted weekly percentages', () => {
    const facts = selectBadgeFacts({
      quota: {
        label: 'Token Plan',
        windows: [
          { key: 'interval', remainingPercent: null, unlimited: true },
          { key: 'weekly', remainingPercent: 120, usedPercent: 0 },
        ],
      },
    } as MinimaxCodeWebStatus)
    expect(facts?.text).toBe('120%')
    expect(facts?.tooltip).not.toContain('5-hour')
  })

  it.each([zh, ru])('localizes the tooltip and fills both window percentages', dict => {
    const facts = selectBadgeFacts({
      quota: {
        label: 'Token Plan',
        windows: [
          { key: 'interval', remainingPercent: 11 },
          { key: 'weekly', remainingPercent: 52 },
        ],
      },
    } as MinimaxCodeWebStatus, key => dict[key])
    expect(facts?.tooltip).toContain(dict.quotaIntervalLeft.replace('{percent}', '11'))
    expect(facts?.tooltip).toContain(dict.quotaWeeklyLeft.replace('{percent}', '52'))
  })

  it('keeps the single headline for an older host without windows', () => {
    const facts = selectBadgeFacts({
      quota: { label: 'Token Plan', usedPercent: 25 },
    } as unknown as MinimaxCodeWebStatus)

    expect(facts).toMatchObject({ text: '75%', tooltip: '[MiniMax Code] Token Plan: 75% left', level: 'normal' })
  })
})
