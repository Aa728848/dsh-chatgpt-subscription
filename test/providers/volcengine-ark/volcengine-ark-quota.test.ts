import { describe, expect, it } from 'vitest'
import {
  fetchArkPlanQuota,
  hasAccessKey,
  parseAgentPlanResult,
  parseCodingPlanResult,
  quotaActionOf,
  signVolcOpenApiRequest,
  volcCanonicalQuery,
  volcNumber,
  volcTime,
} from '../../../src/host/providers/volcengine-ark/quota.ts'
import type { ArkCredentials } from '../../../src/host/providers/volcengine-ark/token-store.ts'

const credentials = (overrides: Partial<ArkCredentials> = {}): ArkCredentials => ({
  apiKey: 'ark-plan-key',
  accessKeyId: 'AKLTexample',
  secretAccessKey: 'secret',
  authenticatedAt: 1,
  ...overrides,
})
const at = new Date('2026-01-02T03:04:05.678Z')

describe('Volcengine control-plane signing', () => {
  it('signs the canonical request the SDK signs, deterministically', () => {
    const first = signVolcOpenApiRequest({ accessKeyId: 'AKLTexample', secretAccessKey: 'secret', action: 'GetCodingPlanUsage', now: at })
    const second = signVolcOpenApiRequest({ accessKeyId: 'AKLTexample', secretAccessKey: 'secret', action: 'GetCodingPlanUsage', now: at })
    expect(first.authorization).toBe(second.authorization)
    expect(first.xDate).toBe('20260102T030405Z')
    expect(first.url).toBe('https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01')
    expect(first.headers['x-date']).toBe('20260102T030405Z')
    expect(first.headers['x-content-sha256']).toMatch(/^[0-9a-f]{64}$/)
    expect(first.authorization).toMatch(/^HMAC-SHA256 Credential=AKLTexample\/20260102\/cn-beijing\/ark\/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=[0-9a-f]{64}$/)
  })
  it('changes the signature with the region, the action and the secret', () => {
    const base = signVolcOpenApiRequest({ accessKeyId: 'AKLTexample', secretAccessKey: 'secret', action: 'GetCodingPlanUsage', now: at })
    const region = signVolcOpenApiRequest({ accessKeyId: 'AKLTexample', secretAccessKey: 'secret', action: 'GetCodingPlanUsage', region: 'ap-southeast-1', now: at })
    const action = signVolcOpenApiRequest({ accessKeyId: 'AKLTexample', secretAccessKey: 'secret', action: 'GetAFPUsage', now: at })
    const secret = signVolcOpenApiRequest({ accessKeyId: 'AKLTexample', secretAccessKey: 'other', action: 'GetCodingPlanUsage', now: at })
    expect(new Set([base.authorization, region.authorization, action.authorization, secret.authorization]).size).toBe(4)
    expect(region.authorization).toContain('/ap-southeast-1/ark/request')
  })
  it('maps a plan to its own action and encodes the query', () => {
    expect(quotaActionOf('coding')).toBe('GetCodingPlanUsage')
    expect(quotaActionOf('agent')).toBe('GetAFPUsage')
    expect(volcCanonicalQuery('GetAFPUsage')).toBe('Action=GetAFPUsage&Version=2024-01-01')
  })
})

describe('Volcengine quota parsing', () => {
  it('reads the Coding Plan windows with seconds and string numbers', () => {
    const windows = parseCodingPlanResult({
      QuotaUsage: [
        { Level: 'session', Percent: 10.5, ResetTimestamp: 1_758_100_000 },
        { Level: 'weekly', Percent: '42', ResetTimestamp: '1758100000000' },
        { Level: 'monthly', Percent: 3 },
        { Level: 'daily', Percent: 90 },
      ],
    })
    expect(windows).toHaveLength(3)
    expect(windows[0]).toMatchObject({ level: 'session', label: '5 小时', usedPercent: 10.5, resetsAt: 1_758_100_000_000 })
    expect(windows[1]).toMatchObject({ level: 'weekly', usedPercent: 42, resetsAt: 1_758_100_000_000 })
    expect(windows[2]).toMatchObject({ level: 'monthly', resetsAt: null })
  })
  it('derives the Agent Plan percentage from Used/Quota and keeps the tier', () => {
    const parsed = parseAgentPlanResult({
      Tier: 'Pro',
      AFPFiveHour: { Used: 25, Quota: 100, ResetTime: 1_758_100_000 },
      AFPWeekly: { Percent: 12 },
      AFPMonthly: { Used: 1, Total: 0 },
      AFPDaily: { Percent: 99 },
    })
    expect(parsed.tier).toBe('Pro')
    expect(parsed.windows).toHaveLength(2)
    expect(parsed.windows[0]).toMatchObject({ level: 'session', usedPercent: 25, amount: 25, limit: 100 })
    expect(parsed.windows[1]).toMatchObject({ level: 'weekly', usedPercent: 12, amount: null })
  })
  it('reads JSON numbers and tolerates the string form', () => {
    expect(volcNumber(42)).toBe(42)
    expect(volcNumber('4.5')).toBe(4.5)
    expect(volcNumber('')).toBeNull()
    expect(volcTime(1_758_100_000)).toBe(1_758_100_000_000)
    expect(volcTime(1_758_100_000_000)).toBe(1_758_100_000_000)
    expect(volcTime(0)).toBeNull()
  })
})

describe('Ark plan quota over the wire', () => {
  it('answers a placeholder, not a zero, when no AccessKey pair is stored', async () => {
    const bare = credentials({ accessKeyId: null, secretAccessKey: null })
    expect(hasAccessKey(bare)).toBe(false)
    let called = false
    const quota = await fetchArkPlanQuota(bare, 'coding', { fetchFn: (async () => { called = true; return new Response('{}') }) as typeof fetch })
    expect(called).toBe(false)
    expect(quota.windows).toEqual([])
    expect(quota.error).toContain('AccessKey')
  })
  it('sends the signed request to the control plane and returns the windows', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = []
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response(JSON.stringify({ Result: { QuotaUsage: [{ Level: 'session', Percent: 7, ResetTimestamp: 1_758_100_000 }] } }), { status: 200 })
    }) as unknown as typeof fetch
    const quota = await fetchArkPlanQuota(credentials(), 'coding', { fetchFn: fake, now: at })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01')
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toContain('Credential=AKLTexample/')
    expect(seen[0]!.init.body).toBe('{}')
    expect(quota).toMatchObject({ plan: 'coding', planLabel: 'Coding Plan', windows: [{ level: 'session', usedPercent: 7 }] })
    expect(quota.error).toBeUndefined()
  })
  it('surfaces a control-plane refusal instead of an empty card', async () => {
    const refused = (async () => new Response(JSON.stringify({
      ResponseMetadata: { Error: { Code: 'InvalidAccessKey', Message: 'bad key' } },
    }), { status: 200 })) as unknown as typeof fetch
    const quota = await fetchArkPlanQuota(credentials(), 'coding', { fetchFn: refused, now: at })
    expect(quota.windows).toEqual([])
    expect(quota.error).toContain('InvalidAccessKey')
    expect(quota.error).toContain('AccessKey')
  })
  it('reports an HTTP failure with its status', async () => {
    const broken = (async () => new Response('upstream exploded', { status: 503 })) as unknown as typeof fetch
    const quota = await fetchArkPlanQuota(credentials(), 'agent', { fetchFn: broken, now: at })
    expect(quota.windows).toEqual([])
    expect(quota.error).toContain('503')
    expect(quota.planLabel).toBe('Agent Plan')
  })
})
