import { describe, expect, it, vi } from 'vitest'
import { OAuthService } from '../../../src/host/providers/codex-chatgpt/oauth-service.ts'
import { MemoryTokenStore } from '../../../src/host/infra/storage/token-store.ts'
import { mapCodexUsage, parseCodexUsage, parseResetCredits, UsageService } from '../../../src/host/providers/codex-chatgpt/usage-service.ts'

describe('Codex usage mapping', () => {
  it('maps both buckets, clamps percentages, and rejects invalid windows', () => {
    expect(mapCodexUsage({
      plan_type: 'pro',
      rate_limit: {
        primary_window: { used_percent: 120, limit_window_seconds: 18_000, reset_at: 2_000_000_000 },
        secondary_window: { used_percent: -5, limit_window_seconds: 604_800 },
      },
      code_review_rate_limit: {
        primary_window: { used_percent: null },
        secondary_window: { used_percent: 80, limit_window_seconds: 3_600 },
      },
    })).toEqual([
      {
        id: 'codex', name: 'Codex', planType: 'pro',
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 2_000_000_000 },
        secondary: { usedPercent: 0, windowDurationMins: 10_080, resetsAt: null },
        windows: [
          { usedPercent: 100, windowDurationMins: 300, resetsAt: 2_000_000_000 },
          { usedPercent: 0, windowDurationMins: 10_080, resetsAt: null },
        ],
      },
      {
        id: 'code-review', name: 'Code review', planType: 'pro', primary: null,
        secondary: { usedPercent: 80, windowDurationMins: 60, resetsAt: null },
        windows: [
          { usedPercent: 80, windowDurationMins: 60, resetsAt: null },
        ],
      },
    ])
  })

  it('maps additional limits, credits, spend control, and reset credits', () => {
    const usage = parseCodexUsage({
      plan_type: 'team',
      rate_limit: { primary_window: { used_percent: 10 } },
      additional_rate_limits: [
        {
          metered_feature: 'codex_spark',
          limit_name: 'Spark',
          rate_limit: { primary_window: { used_percent: 65, limit_window_seconds: 3600 } },
        },
      ],
      credits: { has_credits: true, unlimited: false, balance: '12.50' },
      spend_control: {
        reached: true,
        individual_limit: { limit: '100', used: '87', remaining_percent: 13, reset_at: 2_100_000_000 },
      },
      rate_limit_reset_credits: { available_count: 3 },
    })
    expect(usage.buckets.map((bucket) => bucket.id)).toEqual(['codex', 'spark'])
    expect(usage.buckets[1]?.windows[0]?.usedPercent).toBe(65)
    expect(usage.credits).toEqual({ hasCredits: true, unlimited: false, balance: '12.50' })
    expect(usage.spendControlReached).toBe(true)
    expect(usage.individualLimit).toMatchObject({ remainingPercent: 13, resetsAt: 2_100_000_000 })
    expect(usage.resetCredits).toEqual({ availableCount: 3, expiresAt: null })
  })

  it.each([
    ['an explicit positive balance', { has_credits: true, balance: '0.0001' }, {}, true],
    ['unlimited credits', { unlimited: true }, {}, true],
    ['confirmed credits with an undisclosed balance', { has_credits: true }, {}, true],
    ['balance-only payload', { balance: '2.50' }, {}, true],
    ['a fractional numeric balance', { balance: 1e-7 }, {}, true],
    ['an explicit denial even with a balance', { has_credits: false, balance: '10' }, {}, false],
    ['missing credits', null, {}, false],
    ['zero without a flag', { balance: '0.00' }, {}, false],
    ['a negative balance', { has_credits: true, balance: '-1' }, {}, false],
    ['an invalid amount', { balance: '0x10' }, {}, false],
    ['a reached spend cap', { has_credits: true, unlimited: true }, { reached: true }, false],
    ['an exhausted individual cap', { balance: '2' }, { individual_limit: { remaining_percent: 0 } }, false],
  ] as const)('routes a spent Codex window with %s', async (_label, credits, spendControl, canContinue) => {
    const now = 1_000_000, resetAt = 2_000
    const credentials = { accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 }
    const store = new MemoryTokenStore()
    await store.save(credentials)
    const oauth = new OAuthService(store, { now: () => now })
    try {
      const service = new UsageService(oauth, { now: () => now, fetchFn: async () => Response.json({
        rate_limit: { secondary_window: { used_percent: 100, reset_at: resetAt } },
        credits, spend_control: spendControl,
      }) })
      expect((await service.status(true)).state).toBe('ready')
      expect(service.modelQuotaFor(undefined, credentials, now)).toBe(canContinue ? 'credits' : resetAt * 1000)
      // A reset-only caller must not silently treat a prepaid account as an included one.
      expect(service.blockedUntilFor(undefined, credentials, now)).toBe(resetAt * 1000)
      expect(service.modelQuotaFor(undefined, credentials, resetAt * 1000)).toBeUndefined()
    } finally { oauth.dispose() }
  })

  it('only prefers fresh observations of the model window, not the review window', async () => {
    const now = 1_000_000
    const credentials = { accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 }
    const store = new MemoryTokenStore()
    await store.save(credentials)
    const oauth = new OAuthService(store, { now: () => now })
    try {
      const service = new UsageService(oauth, { now: () => now, fetchFn: async () => Response.json({
        rate_limit: { primary_window: { used_percent: 99 } },
        code_review_rate_limit: { primary_window: { used_percent: 100 } },
      }) })
      expect(service.modelQuotaFor(undefined, credentials, now)).toBeUndefined()
      await service.status(true)
      expect(service.modelQuotaFor(undefined, credentials, now)).toBe('included')
      expect(service.modelQuotaFor(undefined, credentials, now + 60_000)).toBeUndefined()
    } finally { oauth.dispose() }
  })

  it('maps available reset credits and selects the earliest expiry first', () => {
    expect(parseResetCredits({
      available_count: 2,
      credits: [
        { id: 'later', status: 'available', expires_at: '2030-02-01T00:00:00Z' },
        { id: 'redeemed', status: 'redeemed', expires_at: '2029-01-01T00:00:00Z' },
        { id: 'sooner', status: 'available', expires_at: '2030-01-01T00:00:00Z' },
      ],
    })).toEqual({
      availableCount: 2,
      expiresAt: Date.parse('2030-01-01T00:00:00Z') / 1000,
      availableCreditIds: ['sooner', 'later'],
    })
  })

  it('lists, consumes, and refreshes after using one reset credit', async () => {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', accountId: 'account-1', expiresAt: Date.now() + 3_600_000 })
    const oauth = new OAuthService(store)
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(Response.json({ available_count: 1, credits: [{ id: 'credit-1', status: 'available', expires_at: '2030-01-01T00:00:00Z' }] }))
      .mockResolvedValueOnce(Response.json({ code: 'reset', windows_reset: 1 }))
      .mockResolvedValueOnce(Response.json({ rate_limit: { primary_window: { used_percent: 0 } }, rate_limit_reset_credits: { available_count: 0 } }))
    const service = new UsageService(oauth, { fetchFn: fetchFn as typeof fetch })
    const result = await service.consumeResetCredit()
    expect(result.buckets[0]?.primary?.usedPercent).toBe(0)
    expect(result.resetCredits).toEqual({ availableCount: 0, expiresAt: null })
    const [consumeUrl, consumeInit] = fetchFn.mock.calls[1] as unknown as [string, RequestInit]
    expect(consumeUrl).toContain('/rate-limit-reset-credits/consume')
    expect(consumeInit.method).toBe('POST')
    expect((consumeInit.headers as Record<string, string>)['chatgpt-account-id']).toBe('account-1')
    expect(JSON.parse(String(consumeInit.body))).toMatchObject({ credit_id: 'credit-1' })
    expect(JSON.parse(String(consumeInit.body)).redeem_request_id).toMatch(/^[0-9a-f-]{36}$/)
    oauth.dispose()
  })

  it('caches for 60 seconds and throttles forced upstream refreshes', async () => {
    let now = 1_000_000
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 })
    const oauth = new OAuthService(store, { now: () => now })
    const fetchFn = vi.fn(async () => Response.json({
      rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 3_600 } },
    }))
    const service = new UsageService(oauth, { fetchFn: fetchFn as typeof fetch, now: () => now })
    expect((await service.status(true)).state).toBe('ready')
    await service.status(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    now += 5_000
    expect((await service.status(true, true)).stale).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    now += 15_000
    await service.status(true, true)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    oauth.dispose()
  })

  it('names the underlying credential failure instead of a bare "could not be refreshed"', async () => {
    const now = 1_000_000
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 })
    const oauth = new OAuthService(store, { now: () => now })
    vi.spyOn(oauth, 'credentialSelection').mockRejectedValue(new Error('DPAPI credential write failed'))
    const service = new UsageService(oauth, { fetchFn: (async () => Response.json({})) as unknown as typeof fetch, now: () => now })

    const result = await service.status(true)
    expect(result.state).toBe('error')
    // The card shows this verbatim, so the provider's own reason has to be in it.
    expect(result.error?.message).toBe('ChatGPT credentials could not be refreshed. (DPAPI credential write failed)')
    oauth.dispose()
  })

  it('keeps old data and honors Retry-After after a 429', async () => {
    let now = 5_000_000
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 })
    const oauth = new OAuthService(store, { now: () => now })
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(Response.json({ rate_limit: { primary_window: { used_percent: 42 } } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '30' } }))
    const service = new UsageService(oauth, { fetchFn: fetchFn as typeof fetch, now: () => now })
    await service.status(true)
    now += 15_000
    const limited = await service.status(true, true)
    expect(limited.state).toBe('stale')
    expect(limited.buckets[0]?.primary?.usedPercent).toBe(42)
    now += 15_000
    await service.status(true, true)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    oauth.dispose()
  })

  it('reads its credential as a tool, so a Codex quota cooldown does not blank the card', async () => {
    // Regression: the card used the request-purpose credential, so the moment a
    // window filled up the card replaced real usage with "credentials could not
    // be refreshed" — the one view that explains the window stopped working.
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', accountId: 'account-1', expiresAt: Date.now() + 3_600_000 })
    const oauth = new OAuthService(store)
    const credentials = vi.spyOn(oauth, 'credentialSelection')
    const service = new UsageService(oauth, {
      fetchFn: (async () => Response.json({ rate_limit: { primary_window: { used_percent: 100 } } })) as unknown as typeof fetch,
    })

    expect((await service.status(true, true)).state).toBe('ready')
    expect(credentials).toHaveBeenCalledWith(false, { purpose: 'tool' })
    oauth.dispose()
  })

  it('answers a warm snapshot without reading credentials again', async () => {
    // Regression: credentials were acquired BEFORE the 60 s cache was consulted.
    // Reading them is a DPAPI unprotect through a spawned powershell.exe on
    // Windows (~200 ms), and the settings card polls this on a 60 s timer, so
    // every poll paid a process launch even when nothing had changed.
    let now = 1_000_000
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 })
    const oauth = new OAuthService(store, { now: () => now })
    const credentials = vi.spyOn(oauth, 'credentialSelection')
    const fetchFn = vi.fn(async () => Response.json({
      rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 3_600 } },
    }))
    const service = new UsageService(oauth, { fetchFn: fetchFn as typeof fetch, now: () => now })

    expect((await service.status(true)).state).toBe('ready')
    const readsAfterFirst = credentials.mock.calls.length
    expect(readsAfterFirst).toBeGreaterThan(0)

    now += 5_000
    expect((await service.status(true)).state).toBe('ready')
    expect(credentials.mock.calls.length).toBe(readsAfterFirst)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    oauth.dispose()
  })

  it('still reads credentials once the cached snapshot expires', async () => {
    let now = 1_000_000
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 })
    const oauth = new OAuthService(store, { now: () => now })
    const credentials = vi.spyOn(oauth, 'credentialSelection')
    const fetchFn = vi.fn(async () => Response.json({
      rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 3_600 } },
    }))
    const service = new UsageService(oauth, { fetchFn: fetchFn as typeof fetch, now: () => now })

    await service.status(true)
    const readsAfterFirst = credentials.mock.calls.length

    now += 61_000
    await service.status(true)
    expect(credentials.mock.calls.length).toBeGreaterThan(readsAfterFirst)
    oauth.dispose()
  })

  it('does not report a cached snapshot to a signed-out caller', async () => {
    const now = 1_000_000
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 })
    const oauth = new OAuthService(store, { now: () => now })
    const service = new UsageService(oauth, {
      fetchFn: (async () => Response.json({ rate_limit: { primary_window: { used_percent: 10 } } })) as unknown as typeof fetch,
      now: () => now,
    })

    expect((await service.status(true)).state).toBe('ready')
    // The signed-out branch is decided before any cache lookup.
    expect((await service.status(false)).state).toBe('signed-out')
    oauth.dispose()
  })

  it('does not serve a warm snapshot across a sign-out', async () => {
    // Regression: the early return for a warm snapshot sat ABOVE the account
    // guard, so any credential change inside the 60 s window kept answering
    // with the pre-change quota. Signing out is the most visible case.
    let now = 1_000_000
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'a', refreshToken: 'r', expiresAt: now + 3_600_000 })
    const oauth = new OAuthService(store, { now: () => now })
    const credentials = vi.spyOn(oauth, 'credentialSelection')
    const fetchFn = vi.fn(async () => Response.json({
      rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 3_600 } },
    }))
    const service = new UsageService(oauth, { fetchFn: fetchFn as typeof fetch, now: () => now })

    expect((await service.status(true)).state).toBe('ready')
    const readsAfterFirst = credentials.mock.calls.length

    await oauth.logout()
    now += 5_000
    const after = await service.status(true)

    // The credential read happened again, and the stale snapshot is reported as
    // stale rather than as fresh data for an account that is gone.
    expect(credentials.mock.calls.length).toBeGreaterThan(readsAfterFirst)
    expect(after.state).not.toBe('ready')
    expect(after.error).toBeDefined()
    oauth.dispose()
  })
})
