import { afterEach, describe, expect, it } from 'vitest'
import { DiaQuotaManager, parseDiaQuota } from '../../../src/host/providers/dia/quota.ts'
import { DiaCredentialStore, DiaDeviceStore, type DiaCredentials, type DiaDeviceRecord } from '../../../src/host/providers/dia/token-store.ts'

function memoryBackend<T>(initial: T | null) {
  let value = initial
  return { load: async () => value, save: async (next: T) => { value = next }, clear: async () => { value = null } }
}
afterEach(async () => { const { clearDiaRuntimeState } = await import('../../../src/host/providers/dia/adapter.ts'); clearDiaRuntimeState() })
function credentials(expiresAt: number): DiaCredentials {
  return { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt, email: 'quota@example.test', accountUuid: 'account-1', authenticatedAt: 1 }
}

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
it('accepts known envelope wrappers and falls back to Tasks counters without inventing a ratio', () => {
    const wrapped = parseDiaQuota({ data: { trialLimit: { currentSession: { usageLimitUnits: { minorUnits: 2000 }, usedUnits: { minorUnits: 500 } } } } }, 5)
    expect(wrapped.windows).toEqual([{ name: '用量', used: 25, limit: 100 }])
    const tasks = parseDiaQuota({ result: { tasks: { usedTasks: '3', tasksLimit: '10', resetsAt: 1_800_000_000 } } }, 6)
    expect(tasks).toMatchObject({ fetchedAt: 6, windows: [{ name: 'Tasks', used: 30, limit: 100, unit: '%', display: '已用 3 / 10 Tasks', resetsAt: 1_800_000_000_000 }] })
    expect(parseDiaQuota({ tasks: { used: 3 } }, 7)).toMatchObject({ windows: [], error: '上游只给了已用 3 Tasks，没有下发上限，算不出占比。' })
    expect(parseDiaQuota({ tasks: { left: 8 } }, 8)).toMatchObject({ windows: [], error: '上游只返回剩余 8 Tasks，无法计算占比。' })
  })

  it('renews an expiring token before refreshing quota and caches under the new credential', async () => {
    const store = new DiaCredentialStore('/nonexistent/quota-credentials.json', memoryBackend(credentials(1000)))
    const deviceStore = new DiaDeviceStore('/nonexistent/quota-device.json', memoryBackend<DiaDeviceRecord>(null))
    let refreshes = 0; let quotaCalls = 0
    const transport = { fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/signin/refreshToken')) {
        refreshes += 1
        expect(String(init?.body)).toContain('"refreshToken":"old-refresh"')
        expect(String(init?.body)).toContain('deviceId')
        return new Response(JSON.stringify({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600, email: 'quota@example.test' }), { status: 200 })
      }
      if (url.endsWith('/subscription/v2/usage')) {
        quotaCalls += 1
        expect(String((init?.headers as Record<string, string>).Authorization)).toBe('Bearer new-access')
        return new Response(JSON.stringify({ trialLimit: { tier: 'pro', currentSession: { usageLimitUnits: { minorUnits: 100, currency: 'percent' }, usedUnits: { minorUnits: 6 } } } }), { status: 200 })
      }
      throw new Error('unexpected URL ' + url)
    } } as any
    const manager = new DiaQuotaManager(store, deviceStore, transport, { now: () => 1000 })
    const dto = await manager.refresh()
    expect(dto.windows[0]).toMatchObject({ used: 6, limit: 100, display: '已用 6%' })
    expect(refreshes).toBe(1); expect(quotaCalls).toBe(1)
    const stored = await store.read()
    expect(stored?.accessToken).toBe('new-access'); expect(stored?.refreshToken).toBe('new-refresh')
    expect(manager.peek(stored)?.windows[0]?.used).toBe(6)
  })

  it('renews once on HTTP 401 and retries the quota read once', async () => {
    const store = new DiaCredentialStore('/nonexistent/quota-credentials.json', memoryBackend(credentials(9_000_000_000_000)))
    const deviceStore = new DiaDeviceStore('/nonexistent/quota-device.json', memoryBackend<DiaDeviceRecord>(null))
    let refreshes = 0; let quotaCalls = 0
    const transport = { fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/signin/refreshToken')) {
        refreshes += 1
        return new Response(JSON.stringify({ accessToken: 'renewed-access', refreshToken: 'renewed-refresh', expiresIn: 3600 }), { status: 200 })
      }
      if (url.endsWith('/subscription/v2/usage')) {
        quotaCalls += 1
        if (quotaCalls === 1) return new Response('expired', { status: 401 })
        const headers = init?.headers as Record<string, string>
        expect(headers.Authorization).toBe('Bearer renewed-access')
        return new Response(JSON.stringify({ trialLimit: { currentSession: { usageLimitUnits: { minorUnits: 100 }, usedUnits: { minorUnits: 2 } } } }), { status: 200 })
      }
      throw new Error('unexpected URL ' + url)
    } } as any
    const manager = new DiaQuotaManager(store, deviceStore, transport, { now: () => 1000 })
    const dto = await manager.refresh()
    expect(dto.windows[0]?.used).toBe(2)
    expect(refreshes).toBe(1); expect(quotaCalls).toBe(2)
  })
it('puts the account in shared cooldown after HTTP 470 and sends no further quota requests', async () => {
    const { clearDiaRuntimeState, diaCooldownRemaining } = await import('../../../src/host/providers/dia/adapter.ts')
    const { diaAccountKey } = await import('../../../src/host/providers/dia/cooldown.ts')
    const stored = credentials(9_000_000_000_000)
    const store = new DiaCredentialStore('/nonexistent/quota-credentials.json', memoryBackend(stored))
    const deviceStore = new DiaDeviceStore('/nonexistent/quota-device.json', memoryBackend<DiaDeviceRecord>(null))
    let calls = 0
    const transport = { fetch: async () => { calls += 1; return new Response('counterabuse', { status: 470 }) } } as any
    let clock = 1000
    const manager = new DiaQuotaManager(store, deviceStore, transport, { now: () => clock })
    const first = await manager.refresh()
    expect(first.error).toContain('HTTP 470')
    expect(calls).toBe(1)
    expect(diaCooldownRemaining(diaAccountKey(stored), clock)).toBe(600_000)
    expect(manager.peek(stored)).toBeNull()
    const second = await manager.refresh()
    expect(second.error).toContain('风控冷却中')
    expect(calls).toBe(1)
    clock += 600_001
    expect(diaCooldownRemaining(diaAccountKey(stored), clock)).toBe(0)
    clearDiaRuntimeState()
  })
})
