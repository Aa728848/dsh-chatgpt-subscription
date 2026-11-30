import { describe, expect, it } from 'vitest'
import { parseGrokQuota } from '../../../src/host/providers/grok/quota.ts'

describe('Grok subscription quota', () => {
  it('keeps a measured zero and reads the current period end', () => {
    expect(parseGrokQuota({
      config: {
        creditUsagePercent: 0,
        subscriptionTier: 'SuperGrok',
        currentPeriod: { end: '2026-12-07T00:00:00Z' },
      },
    }, 1234)).toEqual({
      usedPercent: 0, resetsAt: Date.parse('2026-12-07T00:00:00Z'), plan: 'SuperGrok', fetchedAt: 1234,
    })
  })

  it('returns unknown when no percentage is on the wire', () => {
    expect(parseGrokQuota({ config: { billingPeriodEnd: '2026-12-07T00:00:00Z' } })).toBeNull()
    expect(parseGrokQuota({ config: { credit_usage_percent: 12.5 } })).toMatchObject({ usedPercent: 12.5 })
  })
})
