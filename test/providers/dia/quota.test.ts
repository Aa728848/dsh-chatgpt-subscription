import { describe, expect, it } from 'vitest'
import { parseDiaQuota } from '../../../src/host/providers/dia/quota.ts'

describe('Dia quota parsing', () => {
  it('translates a percent trialLimit into a used-percent window', () => {
    const dto = parseDiaQuota({
      result: { trialLimit: { tier: 'trial-2026-07-b', currentSession: {
        usageLimitUnits: { minorUnits: 100, currency: 'percent' }, usedUnits: { minorUnits: 1 },
        period: { endsAt: '2026-08-01T00:00:00.000Z' },
      } } },
    }, 1234)
    expect(dto).toEqual({ plan: 'trial-2026-07-b', fetchedAt: 1234, windows: [{ name: '试用额度', used: 1, limit: 100, unit: '%', display: '已用 1%', resetsAt: Date.parse('2026-08-01T00:00:00.000Z') }] })
  })

  it('uses ratio for a currency minor-unit window without inventing a percent display', () => {
    const dto = parseDiaQuota({ trialLimit: { tier: 'pro', currentSession: {
      usageLimitUnits: { minorUnits: 800, currency: 'USD' }, usedUnits: { minorUnits: 200 }, period: { endsAt: 1785542400 },
    } } }, 9)
    expect(dto.windows[0]).toEqual({ name: '用量', used: 25, limit: 100, unit: 'USD', resetsAt: 1785542400000 })
    expect(dto.windows[0].display).toBeUndefined()
  })

  it('never reports a fake zero when the payload lacks a usable quota', () => {
    for (const payload of [{}, { trialLimit: {} }, { trialLimit: { currentSession: { usageLimitUnits: { minorUnits: 0 }, usedUnits: { minorUnits: 0 } } } }, { trialLimit: { currentSession: { usageLimitUnits: { minorUnits: 100 }, usedUnits: { minorUnits: 'oops' } } } }]) {
      const dto = parseDiaQuota(payload, 7)
      expect(dto.windows).toEqual([])
      expect(dto.error).toBe('上游没有返回可用额度')
      expect(dto.fetchedAt).toBe(7)
    }
  })
})
