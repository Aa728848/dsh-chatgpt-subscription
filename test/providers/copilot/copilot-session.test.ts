import { describe, expect, it } from 'vitest'
import {
  COPILOT_SESSION_MARGIN_MS,
  CopilotSessionTokenCache,
  copilotPlanLabel,
  copilotQuotaUsedPercent,
  copilotSessionNeedsRenewal,
  exchangeCopilotSessionToken,
  parseCopilotQuotaSnapshots,
} from '../../../src/host/providers/copilot/session-token.ts'
import { credentials, jsonResponse, queuedFetch } from './copilot-test-helpers.ts'

describe('Copilot session token', () => {
  it('caches the exchange and re-trades it once inside the expiry margin', async () => {
    const { fetchFn, calls } = queuedFetch([
      () => jsonResponse({ token: 'session-1', expires_at: 2_000 }),
      () => jsonResponse({ token: 'session-2', expires_at: 9_000 }),
    ])
    const cache = new CopilotSessionTokenCache()
    const first = await cache.bearerFor('acc_1', credentials(), fetchFn, 1_000_000)
    expect(first).toEqual({ token: 'session-1', traded: true })
    // Still fresh: no second trade.
    const second = await cache.bearerFor('acc_1', credentials(), fetchFn, 1_000_000 + 1000)
    expect(second.token).toBe('session-1')
    expect(calls).toHaveLength(1)
    // The margin is pinned with ABSOLUTE timestamps, not derived from the constant:
    // a derived boundary moves with the constant and can never fail. `expires_at`
    // 2_000 (seconds) is ms 2_000_000; 1_800_000 is 200 s out (still fresh),
    // 1_999_000 is 1 s out (inside the 2-minute margin).
    const fresh = await cache.bearerFor('acc_1', credentials(), fetchFn, 1_800_000)
    expect(fresh.token).toBe('session-1')
    expect(calls).toHaveLength(1)
    expect(COPILOT_SESSION_MARGIN_MS).toBe(120_000)
    const third = await cache.bearerFor('acc_1', credentials(), fetchFn, 1_999_000)
    expect(third.token).toBe('session-2')
    expect(calls).toHaveLength(2)
  })

  it('falls back to the GitHub token when the trade is refused, and remembers it', async () => {
    const { fetchFn, calls } = queuedFetch([() => jsonResponse({ message: 'forbidden' }, 403)])
    const cache = new CopilotSessionTokenCache()
    const bearer = await cache.bearerFor('acc_2', credentials({ githubToken: 'ghu_cli' }), fetchFn, 1_000)
    expect(bearer).toEqual({ token: 'ghu_cli', traded: false })
    expect(cache.isRefused('acc_2')).toBe(true)
    // A refused trade is not retried on every request.
    const again = await cache.bearerFor('acc_2', credentials({ githubToken: 'ghu_cli' }), fetchFn, 2_000)
    expect(again.token).toBe('ghu_cli')
    expect(calls).toHaveLength(1)
  })

  it('treats an absent expiry as needing a re-trade, not as eternal', async () => {
    const { fetchFn } = queuedFetch([() => jsonResponse({ token: 'session-x' })])
    const session = await exchangeCopilotSessionToken(credentials(), fetchFn, 5_000)
    expect(session.expiresAt).toBe(5_000)
    expect(copilotSessionNeedsRenewal(session, 5_000)).toBe(true)
    expect(copilotSessionNeedsRenewal(null, 5_000)).toBe(true)
  })

  it('labels plans and reads quota snapshots without inventing numbers', () => {
    expect(copilotPlanLabel('individual', '')).toBe('Pro')
    expect(copilotPlanLabel('individual', 'free_educational_quota')).toBe('Education')
    expect(copilotPlanLabel('individual', 'free_limited_copilot')).toBe('Free')
    expect(copilotPlanLabel('', '')).toBe('')
    const snapshots = parseCopilotQuotaSnapshots({
      premium_interactions: { entitlement: '500', quota_remaining: '125', percent_remaining: 25, quota_reset_at: 1_700_000_000 },
      chat: { unlimited: true, has_quota: true },
      broken: 'nope',
    })
    expect(snapshots).toHaveLength(2)
    expect(snapshots[0]).toMatchObject({ key: 'premium_interactions', entitlement: 500, remaining: 125, resetsAt: 1_700_000_000_000 })
    expect(snapshots[1].unlimited).toBe(true)
    expect(copilotQuotaUsedPercent(snapshots[0])).toBe(75)
    expect(copilotQuotaUsedPercent({ key: 'k', unlimited: false, hasQuota: true, remaining: null, entitlement: null, percentRemaining: null, resetsAt: null })).toBeNull()
  })
})
