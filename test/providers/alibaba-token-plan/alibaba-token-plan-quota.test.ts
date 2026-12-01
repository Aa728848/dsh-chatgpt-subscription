import { afterEach, describe, expect, it } from 'vitest'
import {
  atpQuotaReadable,
  fetchAtpDeploymentQuota,
  hasAccessKey,
  parseUsageWindows,
  readBusinessData,
  resetConsoleTokens,
  signAcsRequest,
} from '../../../src/host/providers/alibaba-token-plan/quota.ts'
import { ATP_ACS_PATH, ATP_DEPLOYMENTS } from '../../../src/host/providers/alibaba-token-plan/types.ts'

afterEach(() => { resetConsoleTokens() })

const NOW = new Date('2026-01-02T03:04:05Z')
const NONCE = '0123456789abcdef0123456789abcdef'
const credentials = { apiKey: 'sk-sp-plan', accessKeyId: 'AKLTid', secretAccessKey: 'SKsecret', authenticatedAt: 1 }

describe('Alibaba ACS3 control-plane signing', () => {
  it('signs the documented header set, sorted, and nothing else', () => {
    const signed = signAcsRequest({
      accessKeyId: 'AKLTid', secretAccessKey: 'SKsecret',
      host: 'modelstudio.cn-beijing.aliyuncs.com', path: ATP_ACS_PATH,
      action: 'GenerateCLIAccessToken', version: '2026-02-10', now: NOW, nonce: NONCE,
    })
    expect(signed.signedHeaders).toBe('content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version')
    expect(signed.headers['x-acs-date']).toBe('2026-01-02T03:04:05Z')
    expect(signed.headers.authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=AKLTid,SignedHeaders=content-type;host;.*,Signature=[0-9a-f]{64}$/)
  })

  it('builds the canonical request from method, path, empty query, headers, signed header list and body hash', () => {
    const signed = signAcsRequest({
      accessKeyId: 'AKLTid', secretAccessKey: 'SKsecret',
      host: 'modelstudio.cn-beijing.aliyuncs.com', path: ATP_ACS_PATH,
      action: 'GenerateCLIAccessToken', version: '2026-02-10', now: NOW, nonce: NONCE,
    })
    const lines = signed.canonicalRequest.split('\n')
    expect(lines[0]).toBe('POST')
    expect(lines[1]).toBe(ATP_ACS_PATH)
    expect(lines[2]).toBe('')
    expect(signed.canonicalRequest).toContain('host:modelstudio.cn-beijing.aliyuncs.com')
    expect(lines.at(-1)).toMatch(/^[0-9a-f]{64}$/)
    expect(signed.stringToSign.startsWith('ACS3-HMAC-SHA256\n')).toBe(true)
  })

  it('is deterministic for one clock and nonce, and changes when either moves', () => {
    const base = { accessKeyId: 'AKLTid', secretAccessKey: 'SKsecret', host: 'h', path: '/p', action: 'A', version: 'V', now: NOW, nonce: NONCE }
    const first = signAcsRequest(base).headers.authorization
    expect(signAcsRequest(base).headers.authorization).toBe(first)
    expect(signAcsRequest({ ...base, nonce: 'ffffffffffffffffffffffffffffffff' }).headers.authorization).not.toBe(first)
    expect(signAcsRequest({ ...base, now: new Date(NOW.getTime() + 1000) }).headers.authorization).not.toBe(first)
  })
})

describe('Alibaba usage payload', () => {
  it('reads the per-window shares and their reset times', () => {
    const windows = parseUsageWindows({
      per5HourPercentage: 0.25, per5HourResetTime: 1_800_000_000_000,
      per1WeekPercentage: 60, per1MonthPercentage: '0.5',
    })
    expect(windows.map(window => window.level)).toEqual(['session', 'weekly', 'monthly'])
    expect(windows[0]).toMatchObject({ usedPercent: 25, resetsAt: 1_800_000_000_000 })
    expect(windows[1]).toMatchObject({ usedPercent: 60, resetsAt: null })
    expect(windows[2]).toMatchObject({ usedPercent: 50 })
  })

  it('survives the console wrapping its business data in a JSON string', () => {
    const payload = {
      data: {
        DataV2: JSON.stringify({ data: JSON.stringify({ per1MonthPercentage: 0.1, per1MonthResetTime: 42 }) }),
      },
    }
    expect(readBusinessData(payload)).toMatchObject({ per1MonthPercentage: 0.1 })
    expect(parseUsageWindows(readBusinessData(payload))).toHaveLength(1)
  })
})

describe('Alibaba quota fetch', () => {
  it('says a deployment has no quota route instead of inventing one', () => {
    expect(atpQuotaReadable('qwencloud')).toBe(false)
    expect(atpQuotaReadable('bailian')).toBe(true)
    expect(atpQuotaReadable('alibaba')).toBe(true)
  })

  it('reports a missing AccessKey pair as unreadable and never calls the network', async () => {
    let calls = 0
    const quota = await fetchAtpDeploymentQuota(
      { ...credentials, accessKeyId: null, secretAccessKey: null },
      'bailian',
      { fetchFn: (async () => { calls += 1; throw new Error('no network expected') }) as unknown as typeof fetch },
    )
    expect(hasAccessKey(credentials)).toBe(true)
    expect(calls).toBe(0)
    expect(quota.windows).toEqual([])
    expect(quota.error).toContain('AccessKey')
  })

  it('mints a console token, then reads the windows from the gateway', async () => {
    const seen: string[] = []
    const fetchFn = (async (url: string | URL) => {
      seen.push(String(url))
      if (String(url).includes(ATP_ACS_PATH)) {
        return new Response(JSON.stringify({ cliAccessToken: 'console-token' }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: { DataV2: { data: { per1WeekPercentage: 0.4, per1WeekResetTime: 7 } } } }), { status: 200 })
    }) as unknown as typeof fetch
    const quota = await fetchAtpDeploymentQuota(credentials, 'bailian', { fetchFn, now: NOW })
    expect(seen[0]).toBe('https://' + ATP_DEPLOYMENTS.bailian.quota!.mint + ATP_ACS_PATH)
    expect(seen[1]).toContain(ATP_DEPLOYMENTS.bailian.quota!.gateway + '/cli/api.json?action=BroadScopeAspnGateway')
    expect(quota.windows).toHaveLength(1)
    expect(quota.deploymentLabel).toBe(ATP_DEPLOYMENTS.bailian.label)
  })

  it('renews the minted token once when the gateway says it is not logged in', async () => {
    let mints = 0
    let gateways = 0
    const fetchFn = (async (url: string | URL) => {
      if (String(url).includes(ATP_ACS_PATH)) {
        mints += 1
        return new Response(JSON.stringify({ cliAccessToken: 'token-' + mints }), { status: 200 })
      }
      gateways += 1
      return new Response(JSON.stringify({ data: { DataV2: { data: {} } } }), { status: 200 })
    }) as unknown as typeof fetch
    const quota = await fetchAtpDeploymentQuota(credentials, 'alibaba', { fetchFn, now: NOW })
    expect(mints).toBe(1)
    expect(gateways).toBe(1)
    expect(quota.error).toContain('没有可读的 Token Plan 窗口')
  })

  it('turns a refusal into an actionable message instead of a zero', async () => {
    const fetchFn = (async () => new Response('{"code":"BailianGateway.Login.NotLogined"}', { status: 200 })) as unknown as typeof fetch
    const quota = await fetchAtpDeploymentQuota(credentials, 'bailian', { fetchFn, now: NOW })
    expect(quota.windows).toEqual([])
    expect(quota.error).toBeDefined()
  })
})
