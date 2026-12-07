import { describe, expect, it, vi } from 'vitest'
import { QoderCheckinAutoClaimService, qoderCheckinWindowKey } from '../../../src/host/providers/qoder/checkin-auto.ts'

function target(accountId: string) {
  return {
    accountId,
    credentials: { accessToken: `token-${accountId}`, region: 'global' as const },
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('Qoder 自动领取调度', () => {
  it('签到或自动领取任一关闭时零网络请求', async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch
    const resolveTarget = vi.fn()
    for (const settings of [
      { checkinEnabled: false, checkinAutoClaim: true },
      { checkinEnabled: true, checkinAutoClaim: false },
    ]) {
      const service = new QoderCheckinAutoClaimService({
        fetchFn,
        settings: () => settings,
        target: resolveTarget,
      })
      await service.runAuto()
      service.dispose()
    }
    expect(fetchFn).not.toHaveBeenCalled()
    expect(resolveTarget).not.toHaveBeenCalled()
  })

  it('只领取上游明确可领的活动，已领取、不可领与未知状态都跳过', async () => {
    const calls: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/campaigns')) {
        return Response.json({
          campaigns: [
            { id: 'c-1', claimable: true, credits: 100 },
            { id: 'c-2', actionType: 'CLAIM_BENEFIT', state: 'claimed' },
            { id: 'c-3', claimable: false },
            { id: 'c-4' },
            { id: 'c-5', claimable: true, credits: 200 },
            { id: 'c-6', claimable: true },
          ],
        })
      }
      return Response.json({ grantId: 'g-1', credits: 100 })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
    })

    await service.runAuto()

    expect(calls).toEqual([
      'GET https://openapi.qoder.sh/sash/api/v1/me/campaigns',
      'POST https://openapi.qoder.sh/sash/api/v1/me/campaigns/c-1/claim',
      'POST https://openapi.qoder.sh/sash/api/v1/me/campaigns/c-5/claim',
    ])
    service.dispose()
  })

  it('上游原始载荷里可领的非 Credits 权益不会被自动提交', async () => {
    const calls: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/campaigns')) {
        return Response.json({
          campaigns: [{
            id: 'flova-1',
            claimable: true,
            benefit: { kind: 'FLOVA_POINTS', amount: 200 },
          }],
        })
      }
      return Response.json({ grantId: 'unexpected' })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
    })

    await service.runAuto()

    expect(calls).toEqual(['GET https://openapi.qoder.sh/sash/api/v1/me/campaigns'])
    service.dispose()
  })

  it('并发自动任务只运行一次', async () => {
    const listing = deferred<Response>()
    const calls: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/campaigns')) return listing.promise
      return Response.json({ grantId: 'g-1' })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
    })

    const first = service.runAuto()
    const second = service.runAuto()
    expect(second).toBe(first)
    listing.resolve(Response.json({ campaigns: [{ id: 'c-1', claimable: true, credits: 100 }] }))
    await Promise.all([first, second])

    expect(calls.filter((call) => call.startsWith('GET'))).toHaveLength(1)
    expect(calls.filter((call) => call.startsWith('POST'))).toHaveLength(1)
    service.dispose()
  })

  it('提交结果不明时本进程不重发，上游明确结算后才允许下一轮', async () => {
    let campaigns: unknown[] = [{ id: 'c-1', claimable: true, credits: 100 }]
    let claimCount = 0
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/campaigns')) return Response.json({ campaigns })
      claimCount += 1
      return claimCount === 1
        ? new Response('upstream timeout', { status: 500 })
        : Response.json({ grantId: 'g-2' })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
    })

    await service.runAuto()
    await service.runAuto()
    expect(claimCount).toBe(1)

    campaigns = [{ id: 'c-1', actionType: 'CLAIM_BENEFIT', state: 'claimed' }]
    await service.runAuto()
    campaigns = [{ id: 'c-1', claimable: true, credits: 100 }]
    await service.runAuto()
    expect(claimCount).toBe(2)
    service.dispose()
  })

  it('自动与手动领取串行，手动不会重复提交自动任务已提交的活动', async () => {
    const calls: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/campaigns')) {
        return Response.json({ campaigns: [{ id: 'c-1', claimable: true, credits: 100 }] })
      }
      return Response.json({ grantId: 'g-1' })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
    })

    const automatic = service.runAuto()
    const manual = expect(service.claimManual('c-1')).rejects.toThrow(/already submitted/)
    await automatic
    await manual

    expect(calls.filter((call) => call.startsWith('POST'))).toHaveLength(1)
    service.dispose()
  })

  it('一个账号的列表失败不会挡住其它账号，且各自用自己的凭据', async () => {
    const authorizations: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const authorization = new Headers(init?.headers).get('authorization') ?? ''
      if (url.endsWith('/campaigns')) {
        if (authorization === 'Bearer token-a') {
          return new Response('upstream unavailable', { status: 503 })
        }
        return Response.json({ campaigns: [{ id: 'c-1', claimable: true, credits: 100 }] })
      }
      authorizations.push(authorization)
      return Response.json({ grantId: 'g-1' })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
      targets: async () => [target('a'), target('b')],
    })

    await service.runAuto()
    expect(authorizations).toEqual(['Bearer token-b'])
    service.dispose()
  })

  it('同一活动在不同账号之间互不阻塞，并各用自己凭据', async () => {
    const authorizations: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/campaigns')) {
        return Response.json({ campaigns: [{ id: 'c-1', claimable: true, credits: 100 }] })
      }
      authorizations.push(new Headers(init?.headers).get('authorization') ?? '')
      return Response.json({ grantId: 'g-1' })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
      targets: async () => [target('a'), target('b')],
    })

    await service.runAuto()

    expect(authorizations).toEqual(['Bearer token-a', 'Bearer token-b'])
    service.dispose()
  })

  it('窗口键按 UTC+8 的 10:00 翻页，并优先采用上游 endAt', () => {
    const beforeReset = Date.parse('2026-12-01T01:59:59Z') // UTC+8 09:59:59，仍属上一窗口
    const atReset = Date.parse('2026-12-01T02:00:00Z') // UTC+8 10:00，进入新窗口
    expect(qoderCheckinWindowKey(undefined, beforeReset)).not.toBe(qoderCheckinWindowKey(undefined, atReset))
    expect(qoderCheckinWindowKey(undefined, Date.parse('2026-12-01T15:00:00Z')))
      .toBe(qoderCheckinWindowKey(undefined, atReset))
    expect(qoderCheckinWindowKey({ endAt: '2026-12-02T01:59:59+08:00' }, beforeReset))
      .toBe('end:2026-12-01T17:59:59.000Z')
    // 不带时区的 endAt 仍按 UTC+8 解释，而不是本机时区。
    expect(qoderCheckinWindowKey({ endAt: '2026-12-02T01:59:59' }, beforeReset))
      .toBe('end:2026-12-01T17:59:59.000Z')
  })

  it('同一活动 id 跨 UTC+8 窗口复用时，新窗口不会被旧防重记录挡住', async () => {
    let now = Date.parse('2026-12-01T01:30:00Z') // UTC+8 09:30，上一窗口
    let claimCount = 0
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/campaigns')) {
        return Response.json({ campaigns: [{ id: 'daily', claimable: true, credits: 100 }] })
      }
      claimCount += 1
      return claimCount === 1
        ? new Response('upstream timeout', { status: 500 })
        : Response.json({ grantId: 'g-2' })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      now: () => now,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
    })

    await service.runAuto()
    await service.runAuto()
    expect(claimCount).toBe(1)

    now = Date.parse('2026-12-01T02:00:00Z') // UTC+8 10:00，新窗口
    await service.runAuto()
    expect(claimCount).toBe(2)
    service.dispose()
  })

  it('运行中停用或卸载后不再提交领取', async () => {
    const listing = deferred<Response>()
    const calls: string[] = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.endsWith('/campaigns')) return listing.promise
      return Response.json({ grantId: 'g-1' })
    }) as unknown as typeof fetch
    const service = new QoderCheckinAutoClaimService({
      fetchFn,
      settings: () => ({ checkinEnabled: true, checkinAutoClaim: true }),
      target: async () => target('a'),
    })

    const running = service.runAuto()
    service.dispose()
    listing.resolve(Response.json({ campaigns: [{ id: 'c-1', claimable: true, credits: 100 }] }))
    await running

    expect(calls.filter((call) => call.startsWith('POST'))).toHaveLength(0)
  })

  it('start 创建的定时器由 dispose 清理', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const service = new QoderCheckinAutoClaimService({
      fetchFn: vi.fn() as unknown as typeof fetch,
      settings: () => ({ checkinEnabled: false, checkinAutoClaim: false }),
      target: async () => target('a'),
      intervalMs: 60_000,
    })

    service.start()
    expect(setIntervalSpy).toHaveBeenCalledOnce()
    service.dispose()
    expect(clearIntervalSpy).toHaveBeenCalledOnce()
    setIntervalSpy.mockRestore()
    clearIntervalSpy.mockRestore()
  })
})
