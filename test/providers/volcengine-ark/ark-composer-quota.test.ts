import { describe, expect, it } from 'vitest'
import type { ArkQuotaDto, ArkStatusDto } from '../../../src/shared/volcengine-ark-contracts.ts'
import { selectArkBadgeFacts } from '../../../src/client/providers/volcengine-ark/ArkComposerQuota.tsx'

const lookup = (key: string): string => key

function quotaWith(usedPercent: number): ArkQuotaDto {
  return {
    plan: 'coding',
    planLabel: 'Coding Plan',
    tier: null,
    windows: [{ level: 'session', label: '5h', usedPercent, amount: null, limit: null, resetsAt: null }],
    checkedAt: 1,
  } as ArkQuotaDto
}

describe('Ark composer badge', () => {
  it('grades the share still remaining, not the share already spent', () => {
    // 3% used leaves 97%: healthy. 96% used leaves 4%: danger. Passing the used
    // share straight into quotaLevel() inverted both of these.
    expect(selectArkBadgeFacts(null, quotaWith(3), lookup)?.level).toBe('normal')
    expect(selectArkBadgeFacts(null, quotaWith(96), lookup)?.level).toBe('danger')
    // The number the badge shows stays the used share; only the colour grades the rest.
    expect(selectArkBadgeFacts(null, quotaWith(96), lookup)?.text).toBe('96%')
  })

  it('never grades a cache hit rate with the quota scale', () => {
    const status = { cacheStats: { requests: 4, missedInputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 } } as unknown as ArkStatusDto
    const facts = selectArkBadgeFacts(status, null, lookup)
    expect(facts).not.toBeNull()
    expect(facts?.level).toBe('normal')
  })
})
