import { describe, expect, it } from 'vitest'
import {
  fetchTokenHubPlanQuota,
  hasSecretKey,
  signTc3Request,
  tcNumber,
  tcTime,
} from '../../../src/host/providers/tencent-tokenhub/quota.ts'
import type { TokenHubCredentials } from '../../../src/host/providers/tencent-tokenhub/token-store.ts'

const credentials = (overrides: Partial<TokenHubCredentials> = {}): TokenHubCredentials => ({
  apiKey: 'sk-tp-test',
  secretId: 'AKIDtest',
  secretKey: 'secret-test',
  authenticatedAt: 1,
  ...overrides,
})

describe('TC3 signing', () => {
  it('puts the date, the service and the signed headers where Tencent Cloud reads them', () => {
    const signed = signTc3Request({
      secretId: 'AKIDtest',
      secretKey: 'secret-test',
      action: 'DescribeTokenPlanList',
      payload: '{}',
      region: 'ap-guangzhou',
      now: new Date('2026-03-22T00:00:00Z'),
    })
    expect(signed.url).toBe('https://tokenhub.tencentcloudapi.com/')
    expect(signed.headers['x-tc-version']).toBe('2026-03-22')
    expect(signed.headers['x-tc-region']).toBe('ap-guangzhou')
    expect(signed.headers['x-tc-action']).toBe('DescribeTokenPlanList')
    expect(signed.authorization).toMatch(/^TC3-HMAC-SHA256 Credential=AKIDtest\/2026-03-22\/tokenhub\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/)
  })
  it('is deterministic for one input and different for another key', () => {
    const input = { secretId: 'AKIDtest', action: 'DescribeTokenPlan', payload: '{"TeamId":"t"}', region: 'ap-singapore', now: new Date('2026-03-22T00:00:00Z') }
    const first = signTc3Request({ ...input, secretKey: 'secret-test' }).authorization
    const again = signTc3Request({ ...input, secretKey: 'secret-test' }).authorization
    const other = signTc3Request({ ...input, secretKey: 'secret-other' }).authorization
    expect(again).toBe(first)
    expect(other).not.toBe(first)
  })
})

describe('the control-plane reply', () => {
  const listReply = { Response: { TokenPlanSet: [{ TeamId: 't-1', Name: 'Team', Status: 'enable', ProductType: 'enterprise', PackageInfo: { CycleQuota: 1000, TotalQuota: 2000, TotalUsed: 250 } }], RequestId: 'r' } }
  const detailReply = { Response: { TeamId: 't-1', TokenSummary: { CycleStartTime: '2026-03-01T00:00:00Z', CycleEndTime: '2026-04-01T00:00:00Z' } } }

  it('turns the enterprise reply into one measured window', async () => {
    const calls: string[] = []
    const fetched = await fetchTokenHubPlanQuota(credentials(), 'intl', {
      fetchFn: (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as Record<string, unknown>
        calls.push(typeof body.TeamId === 'string' ? 'detail' : 'list')
        return new Response(JSON.stringify(typeof body.TeamId === 'string' ? detailReply : listReply), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(calls).toEqual(['list', 'detail'])
    expect(fetched.windows).toHaveLength(1)
    expect(fetched.windows[0]).toMatchObject({ level: 'monthly', usedPercent: 25, amount: 250, limit: 1000 })
    expect(fetched.windows[0]!.resetsAt).toBe(Date.parse('2026-04-01T00:00:00Z'))
    expect(fetched.tier).toBe('enterprise')
    expect(fetched.error).toBeUndefined()
  })
  it('reports a control-plane error instead of inventing a zero window', async () => {
    const fetched = await fetchTokenHubPlanQuota(credentials(), 'cn', {
      fetchFn: (async () => new Response(JSON.stringify({ Response: { Error: { Code: 'AuthFailure.SignatureFailure', Message: 'bad signature' } } }), { status: 200 })) as unknown as typeof fetch,
    })
    expect(fetched.windows).toHaveLength(0)
    expect(fetched.error).toContain('AuthFailure.SignatureFailure')
  })
  it('says the personal plan has no API when the account sees no enterprise plan', async () => {
    const fetched = await fetchTokenHubPlanQuota(credentials(), 'cn', {
      fetchFn: (async () => new Response(JSON.stringify({ Response: { TokenPlanSet: [] } }), { status: 200 })) as unknown as typeof fetch,
    })
    expect(fetched.windows).toHaveLength(0)
    expect(fetched.error).toContain('个人版')
  })
  it('never calls the network without the account pair', async () => {
    let called = false
    const fetched = await fetchTokenHubPlanQuota(credentials({ secretId: null, secretKey: null }), 'cn', {
      fetchFn: (async () => { called = true; return new Response('{}') }) as unknown as typeof fetch,
    })
    expect(called).toBe(false)
    expect(fetched.windows).toHaveLength(0)
    expect(fetched.error).toContain('SecretId')
    expect(hasSecretKey(credentials({ secretId: null }))).toBe(false)
  })
})

describe('number and time coercion', () => {
  it('accepts the two shapes the control plane sends', () => {
    expect(tcNumber(12)).toBe(12)
    expect(tcNumber('12.5')).toBe(12.5)
    expect(tcNumber('not a number')).toBeNull()
    expect(tcNumber(undefined)).toBeNull()
    expect(tcTime('2026-04-01T00:00:00Z')).toBe(Date.parse('2026-04-01T00:00:00Z'))
    expect(tcTime(' ')).toBeNull()
  })
})