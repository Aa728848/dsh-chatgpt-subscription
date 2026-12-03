/**
 * 每日签到（领 Credits）：按区域选 OpenAPI 主机、头不带签名、只认 `campaigns[]`、
 * 「能不能领」听上游的 `claimable`，失败一律上抛不编成功。
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  claimQoderCampaign,
  listQoderCampaigns,
  parseQoderCampaigns,
  qoderCheckinCampaignDto,
  qoderCheckinHeaders,
  qoderCheckinUrl,
  readQoderUmidIdentity,
} from '../../../src/host/providers/qoder/checkin.ts'
import { QODER_OPENAPI_COSY_VERSION } from '../../../src/host/providers/qoder/types.ts'

describe('Qoder 签到', () => {
  it('域名按区域走 OpenAPI 主机，路径与上游记录一致', () => {
    expect(qoderCheckinUrl('global', 'campaigns')).toBe('https://openapi.qoder.sh/sash/api/v1/me/campaigns')
    expect(qoderCheckinUrl('cn', 'campaigns')).toBe('https://openapi.qoder.com.cn/sash/api/v1/me/campaigns')
    expect(qoderCheckinUrl('global', { claim: 'c-1' })).toBe(
      'https://openapi.qoder.sh/sash/api/v1/me/campaigns/c-1/claim',
    )
  })

  it('源站读的是覆盖表而不是写死的常量（与其余 OpenAPI 调用同一条路径）', () => {
    expect(qoderCheckinUrl('global', 'campaigns', { QODER_OPENAPI_BASE_URL: 'https://proxy.example/' }))
      .toBe('https://proxy.example/sash/api/v1/me/campaigns')
    expect(qoderCheckinUrl('cn', { claim: 'c-1' }, { QODER_CN_OPENAPI_BASE_URL: 'https://cn.example' }))
      .toBe('https://cn.example/sash/api/v1/me/campaigns/c-1/claim')
  })

  it('没有 UMID 缓存时退回本线路 machine id，且没有签名头', () => {
    const headers = qoderCheckinHeaders(
      { accessToken: 'jt-x' },
      { QODER_UMID_CACHE_PATH: path.join(os.tmpdir(), 'qoder-missing-umid.json') },
    )
    expect(headers.authorization).toBe('Bearer jt-x')
    expect(headers['cosy-clienttype']).toBeTruthy()
    expect(Object.keys(headers).some((name) => name.toLowerCase().includes('sign'))).toBe(false)
    // 签到打的是 OpenAPI 面：版本头是那一份，不是推理面跟随 CLI release 的那一份。
    expect(headers['cosy-version']).toBe(QODER_OPENAPI_COSY_VERSION)
    expect(headers['cosy-machineid']).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers['cosy-machineos']).toBeTruthy()
  })

  it('有官方桌面端 UMID 时发 triad，不用 machine id 冒充 machine token', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-umid-'))
    const file = path.join(dir, 'umid-cache.json')
    writeFileSync(file, JSON.stringify({
      version: 1,
      info: { machineCode: 'mc-1', machineToken: 'mt-88', machineType: 'umid-desktop' },
    }))
    const env = { QODER_UMID_CACHE_PATH: file }
    expect(readQoderUmidIdentity(env)).toEqual({
      machineCode: 'mc-1',
      machineToken: 'mt-88',
      machineType: 'umid-desktop',
    })
    const headers = qoderCheckinHeaders({ accessToken: 'jt-x' }, env)
    expect(headers['cosy-machinecode']).toBe('mc-1')
    expect(headers['cosy-machinetoken']).toBe('mt-88')
    expect(headers['cosy-machinetype']).toBe('umid-desktop')
    expect(headers['cosy-machineid']).toBeUndefined()
  })

  it('UMID 缓存形状不完整时不当成可用身份', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-umid-bad-'))
    const file = path.join(dir, 'umid-cache.json')
    writeFileSync(file, JSON.stringify({ info: { machineCode: 'mc-1', machineToken: '' } }))
    expect(readQoderUmidIdentity({ QODER_UMID_CACHE_PATH: file })).toBeUndefined()
  })

  it('列表解析：只认 campaigns[]，别处带 id 的对象不是活动', () => {
    const payload = {
      showCampaign: true,
      claimable: true,
      campaigns: [
        {
          campaignId: 'act-20260901-493',
          actionType: 'CLAIM_BENEFIT',
          claimStatus: 'UNCLAIMED',
          startAt: 1796263200,
          endAt: 1796349540,
          benefit: { kind: 'CREDITS', amount: 100, validity: { days: 30 } },
          // 展示位里同样有带 id 的对象：当成活动的话，卡片会对它们发领取请求。
          placements: [{
            id: 'banner-1',
            content: { zh: { title: '每天领 100 Credits' }, en: { title: 'Claim 100 Credits Daily' } },
            commands: [{ id: 'cmd-1' }],
          }],
        },
        { name: '没有 id' },
      ],
    }
    expect(parseQoderCampaigns(payload)).toEqual([
      {
        id: 'act-20260901-493',
        name: '每天领 100 Credits',
        state: 'UNCLAIMED',
        actionType: 'CLAIM_BENEFIT',
        claimable: true,
        rewardCredits: 100,
      },
    ])
    // 旧实现会在这里把 `{ data: { results: [...] } }` 当成活动——那不是上游的形状。
    expect(parseQoderCampaigns({ data: { results: [{ id: 'c-1' }] } })).toEqual([])
    expect(parseQoderCampaigns(null)).toEqual([])
  })

  it('同一个 id 只留第一条（上游可能把同一轮发在两处）', () => {
    expect(parseQoderCampaigns({ campaigns: [{ campaignId: 'c-1' }, { campaignId: 'c-1', name: '重复' }, { campaignId: 'c-2' }] }))
      .toEqual([{ id: 'c-1' }, { id: 'c-2' }])
  })

  it('VIEW_DETAILS 只展示：不冒充已领取，也不给领取按钮', () => {
    expect(parseQoderCampaigns({
      campaigns: [{
        campaignId: 'banner-1',
        actionType: 'VIEW_DETAILS',
        claimStatus: 'CLAIMED',
        placements: [{ content: { zh: { title: '续费限时加赠' } } }],
      }],
    })).toEqual([{
      id: 'banner-1',
      name: '续费限时加赠',
      actionType: 'VIEW_DETAILS',
      claimable: false,
    }])
  })

  it('已领取只认明确的词形；claimable:false 只是「现在不能领」', () => {
    expect(qoderCheckinCampaignDto({ id: 'c-1', name: '每日签到', state: 'available', rewardCredits: 100 }))
      .toEqual({ id: 'c-1', title: '每日签到', claimed: false, rewardCredits: 100 })
    expect(qoderCheckinCampaignDto({ id: 'c-2', state: 'claimed' })).toMatchObject({ title: 'c-2', claimed: true })
    expect(qoderCheckinCampaignDto({ id: 'c-3', claimable: false }))
      .toEqual({ id: 'c-3', title: 'c-3', claimed: false, claimable: false })
  })

  it('两个请求都带超时信号（上游挂住时路由与卡片都不能跟着挂住）', async () => {
    const signals: Array<AbortSignal | undefined> = []
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined)
      return Response.json({ campaigns: [] })
    }) as unknown as typeof fetch
    await listQoderCampaigns({ accessToken: 'jt-x', region: 'global' }, { fetchFn })
    await claimQoderCampaign({ accessToken: 'jt-x', region: 'global' }, 'c-1', { fetchFn })
    expect(signals).toHaveLength(2)
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true)
  })

  it('领取：POST 到 claim 路径并带回 grantId', async () => {
    const seen: Array<{ url: string; method?: string }> = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method })
      return Response.json({ grantId: 'g-9', benefit: { kind: 'CREDITS', amount: 100 } })
    }) as unknown as typeof fetch
    const result = await claimQoderCampaign({ accessToken: 'jt-x', region: 'cn' }, 'c-1', { fetchFn })
    expect(seen).toEqual([{ url: 'https://openapi.qoder.com.cn/sash/api/v1/me/campaigns/c-1/claim', method: 'POST' }])
    expect(result).toEqual({ campaignId: 'c-1', grantId: 'g-9', rewardCredits: 100 })
  })

  it('上游报错就上抛，不返回一个假的成功', async () => {
    const fetchFn = (async () => new Response('window not open', { status: 400 })) as unknown as typeof fetch
    await expect(listQoderCampaigns({ accessToken: 'jt-x', region: 'global' }, { fetchFn }))
      .rejects.toThrow(/check-in listing failed \(400\)/)
    await expect(claimQoderCampaign({ accessToken: 'jt-x', region: 'global' }, 'c-1', { fetchFn }))
      .rejects.toThrow(/claim failed \(400\)/)
  })
})
