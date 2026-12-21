import { describe, expect, it } from 'vitest'
import {
  normalizeWorkBuddyModelRules,
  validateWorkBuddyModelRules,
  workBuddyModelRuleAllows,
} from '../../../src/host/providers/workbuddy/model-rules.ts'
import {
  workBuddyCreditExpiryTotals,
  workBuddyTodayCreditExpiry,
  workBuddyUtc8DayStart,
} from '../../../src/shared/workbuddy-credit-expiry.ts'

describe('WorkBuddy model rules', () => {
  it('rejects invalid patches and makes malformed stored rules inert', () => {
    expect(() => validateWorkBuddyModelRules([{ id: 'x', name: 'X', mode: 'deny', modelIds: [], accountIds: [] }])).toThrow()
    expect(() => validateWorkBuddyModelRules([{ id: 'x', name: 'X', mode: 'other', modelIds: ['a'], accountIds: [] }])).toThrow()
    expect(normalizeWorkBuddyModelRules([
      { id: 'valid', name: ' Valid ', mode: 'deny', modelIds: [' a '], accountIds: [] },
      { id: 'invalid', name: '', mode: 'allow', modelIds: ['b'], accountIds: [] },
    ])).toEqual([{ id: 'valid', name: 'Valid', mode: 'deny', modelIds: ['a'], accountIds: [] }])
  })

  it('unions allows, gives deny priority, honours aliases and leaves unassigned rules inert', () => {
    const allowA = { id: 'a', name: 'A', mode: 'allow' as const, modelIds: ['a'], accountIds: ['legacy'] }
    const allowB = { id: 'b', name: 'B', mode: 'allow' as const, modelIds: ['b'], accountIds: ['current'] }
    const denyA = { id: 'd', name: 'D', mode: 'deny' as const, modelIds: ['a'], accountIds: ['current'] }
    expect(workBuddyModelRuleAllows([allowA, allowB], ['current', 'legacy'], 'a')).toBe(true)
    expect(workBuddyModelRuleAllows([allowA, allowB], ['current', 'legacy'], 'b')).toBe(true)
    expect(workBuddyModelRuleAllows([allowA, allowB], ['current', 'legacy'], 'c')).toBe(false)
    expect(workBuddyModelRuleAllows([allowA, allowB, denyA], ['current', 'legacy'], 'a')).toBe(false)
    expect(workBuddyModelRuleAllows([denyA], ['other'], 'a')).toBe(true)
    expect(workBuddyModelRuleAllows([{ ...denyA, accountIds: [] }], ['current'], 'a')).toBe(true)
  })
})

describe('WorkBuddy credit expiry preferences', () => {
  const now = new Date('2026-12-01T04:00:00Z').getTime()

  it('uses the UTC+8 calendar and skips expired or empty first batches', () => {
    const laterToday = now + 60_000
    expect(workBuddyUtc8DayStart(now)).toBe(new Date('2026-11-30T16:00:00Z').getTime())
    expect(workBuddyTodayCreditExpiry([
      { expiresAt: now - 1, remainingCredits: 100 },
      { expiresAt: laterToday, remainingCredits: 0 },
      { expiresAt: laterToday + 1000, remainingCredits: 20 },
    ], now)).toEqual({ expiresAt: laterToday + 1000, remainingCredits: 20 })
    expect(workBuddyTodayCreditExpiry([{ expiresAt: now + 86_400_000, remainingCredits: 20 }], now)).toBeUndefined()
  })

  it('sums today and the next seven UTC+8 days without fabricating expired credit', () => {
    expect(workBuddyCreditExpiryTotals([
      { expiresAt: now - 1, remainingCredits: 100 },
      { expiresAt: now + 1000, remainingCredits: 5 },
      { expiresAt: now + 2 * 86_400_000, remainingCredits: 7 },
      { expiresAt: now + 8 * 86_400_000, remainingCredits: 11 },
    ], now)).toEqual({ today: 5, next7Days: 12 })
  })
})
