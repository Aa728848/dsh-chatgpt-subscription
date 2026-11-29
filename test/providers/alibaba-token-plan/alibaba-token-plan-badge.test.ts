import { describe, expect, it } from 'vitest'
import { atpCacheHitRatio, atpQuotaPeak } from '../../../src/client/providers/alibaba-token-plan/useAtpSection.ts'
import { selectAtpBadgeFacts } from '../../../src/client/providers/alibaba-token-plan/AtpComposerQuota.tsx'
import type { AtpQuotaDto, AtpStatusDto } from '../../../src/shared/alibaba-token-plan-contracts.ts'

const status = (cacheStats?: AtpStatusDto['cacheStats']): AtpStatusDto => ({
  providerId: 'alibaba-token-plan', enabled: true, authenticated: true, hasCredentials: true,
  accessKeyConfigured: true, quotaReadable: true, storagePath: '/tmp/x', deployment: 'bailian',
  models: [], contextWindowOverrides: {}, defaultReasoningEffort: null, imageDetail: 'auto', explicitCache: false,
  serving: true, conflict: null, ...(cacheStats === undefined ? {} : { cacheStats }),
})
const quota = (usedPercent: number): AtpQuotaDto => ({
  deployment: 'bailian', deploymentLabel: '百炼（中国站）', tier: null,
  windows: [{ level: 'monthly', label: '每月', usedPercent, amount: null, limit: null, resetsAt: null }],
  checkedAt: 1,
})

describe('composer badge facts', () => {
  it('renders nothing at all when there is no window and no measured cache traffic', () => {
    expect(selectAtpBadgeFacts(status(), null)).toBeNull()
  })

  it('never renders 0% for a zero denominator', () => {
    // A hit rate whose denominator is 0 is unknown, not 0% (skill 5.5).
    expect(atpCacheHitRatio({ requests: 3, missedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 90, reasoningTokens: 0 })).toBeNull()
    expect(selectAtpBadgeFacts(status({ requests: 3, missedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 90, reasoningTokens: 0 }), null)).toBeNull()
  })

  it('prefers the fullest plan window over the cache rate', () => {
    const facts = selectAtpBadgeFacts(status({ requests: 1, missedInputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 }), quota(72))
    expect(facts?.text).toBe('72%')
    // The shared level helper grades what is LEFT of a window, so a nearly spent plan is
    // the one that turns red.
    expect(facts?.level).toBe('normal')
    expect(selectAtpBadgeFacts(status(), quota(96))?.level).toBe('danger')
    expect(selectAtpBadgeFacts(status(), quota(85))?.level).toBe('warning')
  })

  it('falls back to the measured hit rate and reports the peak window honestly', () => {
    const facts = selectAtpBadgeFacts(status({ requests: 1, missedInputTokens: 25, cacheReadTokens: 75, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 }), null)
    expect(facts?.text).toBe('75%')
    expect(atpQuotaPeak(quota(41))).toBe(41)
    expect(atpQuotaPeak(null)).toBeNull()
  })
})
