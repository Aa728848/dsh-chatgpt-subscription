/**
 * 每日签到（领 Credits）的客户端：URL 按区域、头不带签名、解析宽容但绝不编造成功。
 */
import { describe, expect, it } from 'vitest'
import {
  claimQoderCampaign,
  listQoderCampaigns,
  parseQoderCampaigns,
  qoderCheckinCampaignDto,
  qoderCheckinHeaders,
  qoderCheckinUrl,
} from '../../../src/host/providers/qoder/checkin.ts'

describe('Qoder 签到', () => {
  it('域名按区域走 OpenAPI 主机，路径与上游记录一致', () => {
    expect(qoderCheckinUrl('global', 'campaigns')).toBe('https://openapi.qoder.sh/sash/api/v1/me/campaigns')
    expect(qoderCheckinUrl('cn', 'campaigns')).toBe('https://openapi.qoder.com.cn/sash/api/v1/me/campaigns')
    expect(qoderCheckinUrl('global', { claim: 'c-1' })).toBe(
      'https://openapi.qoder.sh/sash/api/v1/me/campaigns/c-1/claim',
    )
  })

  it('头是 device token + 客户端身份，没有签名头', () => {
    const headers = qoderCheckinHeaders({ accessToken: 'jt-x' })
    expect(headers.authorization).toBe('Bearer jt-x')
    expect(headers['cosy-clienttype']).toBeTruthy()
    expect(Object.keys(headers).some((name) => name.toLowerCase().includes('sign'))).toBe(false)
  })

  it('列表解析：从任意信封里找出带 id 的活动，其余字段缺就不编', () => {
    const payload = { data: { results: [{ id: 'c-1', name: '每日签到', credits: 100 }, { name: '没有 id' }] } }
    expect(parseQoderCampaigns(payload)).toEqual([{ id: 'c-1', name: '每日签到', rewardCredits: 100 }])
    expect(parseQoderCampaigns(null)).toEqual([])
    expect(qoderCheckinCampaignDto({ id: 'c-1', name: '每日签到', state: 'available', rewardCredits: 100 }))
      .toEqual({ id: 'c-1', title: '每日签到', claimed: false, rewardCredits: 100 })
    expect(qoderCheckinCampaignDto({ id: 'c-2', state: 'claimed' })).toMatchObject({ title: 'c-2', claimed: true })
  })

  it('领取：POST 到 claim 路径并带回 grantId', async () => {
    const seen: Array<{ url: string; method?: string }> = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method })
      return Response.json({ grantId: 'g-9', credits: 100 })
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
