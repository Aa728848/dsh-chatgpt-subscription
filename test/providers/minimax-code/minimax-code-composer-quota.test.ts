import { describe, expect, it } from 'vitest'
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

  it('keeps the single headline for an older host without windows', () => {
    const facts = selectBadgeFacts({
      quota: { label: 'Token Plan', usedPercent: 25 },
    } as unknown as MinimaxCodeWebStatus)

    expect(facts).toMatchObject({ text: '75%', tooltip: '[MiniMax Code] Token Plan: 75% left', level: 'normal' })
  })
})
