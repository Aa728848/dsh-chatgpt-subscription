import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  StepCodeCampaignService,
  parseStepCampaignClaim,
  parseStepCampaignGrants,
  parseStepCampaignList,
  readStepCampaigns,
  stepCampaignRequestHeaders,
} from '../../../src/host/providers/step-code/campaign.ts'
import { parseStepResetCards, readStepQuota } from '../../../src/host/providers/step-code/client.ts'
import {
  CAMPAIGN_ACTIVITY,
  CAMPAIGN_CLIENT,
  CAMPAIGN_PATHS,
  QUOTA_PATHS,
  RESET_CARD_PATHS,
} from '../../../src/host/providers/step-code/types.ts'
import type { StepCodeQuotaCredential } from '../../../src/host/providers/step-code/client.ts'

const credential: StepCodeQuotaCredential = {
  token: 'access-token...refresh-token',
  deviceId: 'device-1',
  source: 'auto',
  account: 'user@example.com',
}

function activity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    series_code: 'series-1',
    activity_type: CAMPAIGN_ACTIVITY.credit,
    state: CAMPAIGN_ACTIVITY.state.claimable,
    wait_reason: null,
    verify_url: null,
    page_templates: [{ page_type: CAMPAIGN_ACTIVITY.pageType.claim, page_template_id: 'cpt_claim_1' }],
    ...overrides,
  }
}

function list(activities: unknown[]): Record<string, unknown> {
  return { status: 1, activities }
}

function claim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 1,
    activity: activity({ state: CAMPAIGN_ACTIVITY.state.claimed }),
    grant: { series_code: 'series-1', status: CAMPAIGN_ACTIVITY.grantStatus.granted },
    ...overrides,
  }
}

interface FetchRig {
  readonly fetchFn: typeof fetch
  readonly calls: Array<{ url: string; init: RequestInit | undefined }>
  readonly claimCalls: () => number
}

function fetchRig(input: {
  list?: unknown
  grants?: unknown
  claim?: unknown | (() => unknown | Promise<unknown>)
} = {}): FetchRig {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  const fetchFn = vi.fn(async (request: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(request)
    calls.push({ url, init })
    if (url.endsWith(CAMPAIGN_PATHS.list)) return Response.json(input.list ?? list([]))
    if (url.endsWith(CAMPAIGN_PATHS.grants)) return Response.json(input.grants ?? { status: 1, grants: [] })
    if (url.endsWith(CAMPAIGN_PATHS.claim)) {
      const value = typeof input.claim === 'function' ? await input.claim() : input.claim ?? claim()
      if (value instanceof Response) return value
      return Response.json(value)
    }
    throw new Error(`unexpected campaign request: ${url}`)
  }) as unknown as typeof fetch
  return {
    fetchFn,
    calls,
    claimCalls: () => calls.filter((call) => call.url.endsWith(CAMPAIGN_PATHS.claim)).length,
  }
}

let directory = ''
let statePath = ''

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'step-code-campaign-'))
  statePath = path.join(directory, 'campaign.json')
})

afterEach(async () => {
  for (const name of await fs.readdir(directory).catch(() => [])) {
    await fs.rm(path.join(directory, name), { force: true })
  }
  await fs.rmdir(directory).catch(() => undefined)
})

function service(
  fetchFn: typeof fetch,
  options: {
    enabled?: boolean
    now?: () => number
    onSettled?: () => Promise<void>
  } = {},
): StepCodeCampaignService {
  return new StepCodeCampaignService({
    fetchFn,
    statePath,
    ...(options.now === undefined ? {} : { now: options.now }),
    settings: () => ({ autoClaimCampaigns: options.enabled !== false }),
    credential: async () => credential,
    profile: async () => 'step_plan',
    ...(options.onSettled === undefined ? {} : { onSettled: options.onSettled }),
  })
}

describe('Step Code 活动协议', () => {
  it('请求逐字使用官方 path、method、空 body 与桌面身份头', async () => {
    const rig = fetchRig({ list: list([activity()]) })
    const result = await readStepCampaigns(credential, 'step_plan', { fetchFn: rig.fetchFn })

    expect(result?.activities).toHaveLength(1)
    expect(rig.calls).toHaveLength(1)
    expect(rig.calls[0]?.url).toBe('https://platform.stepfun.com' + CAMPAIGN_PATHS.list)
    expect(rig.calls[0]?.init?.method).toBe('POST')
    expect(rig.calls[0]?.init?.body).toBe('{}')
    expect(rig.calls[0]?.init?.redirect).toBe('error')
    expect(rig.calls[0]?.init?.credentials).toBe('omit')
    const headers = new Headers(rig.calls[0]?.init?.headers)
    expect(headers.get('connect-protocol-version')).toBe('1')
    expect(headers.get('Oasis-Token')).toBe(credential.token)
    expect(headers.get('cookie')).toBe('Oasis-Token=' + credential.token)
    expect(headers.get('Oasis-appID')).toBe('10300')
    expect(headers.get('Oasis-Platform')).toBe('web')
    expect(headers.get('Oasis-Webid')).toBe(credential.deviceId)
    expect(headers.get(CAMPAIGN_CLIENT.headers.name)).toBe(CAMPAIGN_CLIENT.name)
    expect(headers.get(CAMPAIGN_CLIENT.headers.version)).toBe(CAMPAIGN_CLIENT.version)
    expect(headers.get(CAMPAIGN_CLIENT.headers.deviceId)).toBe(credential.deviceId)
  })

  it('严格解析活动、领取与发放记录；未知形状不发明', () => {
    expect(parseStepCampaignList(list([activity()]))?.activities[0]?.claimTemplateId).toBe('cpt_claim_1')
    expect(parseStepCampaignList({ ...list([]), retry_after: '7' })?.retryAfterSeconds).toBe(7)
    expect(parseStepCampaignList({ status: 1, activities: {} })).toBeUndefined()
    expect(parseStepCampaignClaim(claim())?.grant?.status).toBe(CAMPAIGN_ACTIVITY.grantStatus.granted)
    expect(parseStepCampaignClaim({ status: 1, activity: {}, grant: null })).toBeUndefined()
    expect(parseStepCampaignGrants({ status: 1, grants: [{ series_code: 'series-1', status: 1 }] })?.grants).toHaveLength(1)
    expect(parseStepCampaignGrants({ status: 1, grants: {} })).toBeUndefined()
  })

  it('重置卡只把 cards 数组映射成数量；未知不是零张', () => {
    expect(parseStepResetCards({ cards: [] })).toBe(0)
    expect(parseStepResetCards({ cards: [{}, {}] })).toBe(2)
    expect(parseStepResetCards({ cards: null })).toBeNull()
    expect(parseStepResetCards({})).toBeNull()
    const source = readFileSync(new URL('../../../src/host/providers/step-code/client.ts', import.meta.url), 'utf8')
    expect(RESET_CARD_PATHS.list).toContain('ListStepPlanResetCards')
    expect(source).toContain('RESET_CARD_PATHS.list')
    expect(source).not.toMatch(/UseStepPlanResetCards|RedeemStepPlanResetCards|ConsumeStepPlanResetCards/)
  })

  it('请求头构造不把凭据写进 URL 或其它 header', () => {
    const headers = stepCampaignRequestHeaders(credential)
    expect(Object.values(headers).join(' ')).toContain(credential.token)
    expect(Object.keys(headers).some((name) => name.toLowerCase().includes('authorization'))).toBe(false)
  })

  it('重置卡列表沿用官方桌面身份头，失败仍回落 null', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const fetchFn = vi.fn(async (request: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(request)
      calls.push({ url, init })
      if (url.endsWith(QUOTA_PATHS.rateLimit) || url.endsWith(QUOTA_PATHS.planStatus)) return Response.json({ status: 1 })
      if (url.endsWith('/api/step.openapi.devcenter.Dashboard/ListStepPlanResetCards')) return Response.json({ cards: [] })
      throw new Error(`unexpected request: ${url}`)
    }) as unknown as typeof fetch
    const result = await readStepQuota(credential, 'step_plan', { fetchFn, env: {} })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.snapshot.resetCards).toBe(0)
    const resetCall = calls.find((call) => call.url.endsWith('/api/step.openapi.devcenter.Dashboard/ListStepPlanResetCards'))
    expect(resetCall?.init?.redirect).toBe('error')
    expect(resetCall?.init?.credentials).toBe('omit')
    const headers = new Headers(resetCall?.init?.headers)
    expect(headers.get(CAMPAIGN_CLIENT.headers.name)).toBe(CAMPAIGN_CLIENT.name)
    expect(headers.get(CAMPAIGN_CLIENT.headers.version)).toBe(CAMPAIGN_CLIENT.version)
    expect(headers.get(CAMPAIGN_CLIENT.headers.deviceId)).toBe(credential.deviceId)
  })
})

describe('Step Code 自动领取 guard', () => {
  it.each([
    ['没有活动', list([]), 'idle'],
    ['尚未开始', list([activity({ state: CAMPAIGN_ACTIVITY.state.soldOutWait, wait_reason: 2 })]), 'not_open'],
    ['已经售罄', list([activity({ state: CAMPAIGN_ACTIVITY.state.soldOutWait, wait_reason: 1 })]), 'sold_out'],
    ['已经领取', list([activity({ state: CAMPAIGN_ACTIVITY.state.claimed })]), 'granted'],
    ['尚未实名', list([activity({ state: CAMPAIGN_ACTIVITY.state.notVerified, verify_url: 'https://platform.stepfun.com/security' })]), 'verification_required'],
    ['多个可领取', list([activity(), activity({ series_code: 'series-2' })]), 'unavailable'],
    ['可领取与待认证并存', list([activity(), activity({ series_code: 'series-2', state: CAMPAIGN_ACTIVITY.state.notVerified })]), 'unavailable'],
    ['缺少领取模板', list([activity({ page_templates: [] })]), 'unavailable'],
  ])('%s 时不提交领取', async (_label, payload, expected) => {
    const rig = fetchRig({
      list: payload,
      grants: { status: 1, grants: [{ series_code: 'series-1', status: CAMPAIGN_ACTIVITY.grantStatus.granted }] },
    })
    const campaign = service(rig.fetchFn)
    await campaign.run('auto')
    expect(rig.claimCalls()).toBe(0)
    expect((await campaign.status()).state).toBe(expected)
  })

  it('唯一可领取时只提交一次，并把已发放与发放中分开', async () => {
    const granted = fetchRig({ list: list([activity()]) })
    const grantedService = service(granted.fetchFn)
    await grantedService.run('auto')
    expect(granted.claimCalls()).toBe(1)
    expect((await grantedService.status()).state).toBe('granted')

    const granting = fetchRig({
      list: list([activity()]),
      claim: claim({ grant: { series_code: 'series-1', status: 1 } }),
    })
    const grantingService = service(granting.fetchFn)
    await grantingService.run('auto')
    expect((await grantingService.status()).state).toBe('granting')
  })

  it('一次 pass 只读取当前额度凭据与当前 profile，不遍历号池', async () => {
    const rig = fetchRig({ list: list([activity()]) })
    const credentialFn = vi.fn(async () => credential)
    const profileFn = vi.fn(async () => 'step_plan' as const)
    const campaign = new StepCodeCampaignService({
      fetchFn: rig.fetchFn,
      statePath,
      settings: () => ({ autoClaimCampaigns: true }),
      credential: credentialFn,
      profile: profileFn,
    })
    await campaign.run('auto')
    expect(credentialFn).toHaveBeenCalledTimes(1)
    expect(profileFn).toHaveBeenCalledTimes(1)
    expect(rig.calls.filter((call) => call.url.endsWith(CAMPAIGN_PATHS.list))).toHaveLength(1)
    expect(rig.claimCalls()).toBe(1)
  })

  it('提交前状态无法落盘时宁可不领取', async () => {
    const blocker = path.join(directory, 'blocker')
    await fs.writeFile(blocker, 'not-a-directory', 'utf8')
    const rig = fetchRig({ list: list([activity()]) })
    const campaign = new StepCodeCampaignService({
      fetchFn: rig.fetchFn,
      statePath: path.join(blocker, 'campaign.json'),
      settings: () => ({ autoClaimCampaigns: true }),
      credential: async () => credential,
      profile: async () => 'step_plan',
    })
    await campaign.run('auto')
    expect(rig.claimCalls()).toBe(0)
    expect((await campaign.status()).state).toBe('unavailable')
  })

  it('关闭自动领取时零网络请求', async () => {
    const rig = fetchRig({ list: list([activity()]) })
    await service(rig.fetchFn, { enabled: false }).run('auto')
    expect(rig.calls).toHaveLength(0)
  })

  it('检查模式即使发现可领取活动也绝不提交', async () => {
    const rig = fetchRig({ list: list([activity()]) })
    const campaign = service(rig.fetchFn)
    await campaign.run('check')
    expect(rig.claimCalls()).toBe(0)
    expect((await campaign.status()).state).toBe('claimable')
  })

  it('并发 run 共享单飞流程，只查询和提交一次', async () => {
    const rig = fetchRig({ list: list([activity()]) })
    const campaign = service(rig.fetchFn)
    await Promise.all([campaign.run('auto'), campaign.run('auto'), campaign.run('check')])
    expect(rig.calls.filter((call) => call.url.endsWith(CAMPAIGN_PATHS.list))).toHaveLength(1)
    expect(rig.claimCalls()).toBe(1)
  })

  it('响应未知后进入 uncertain，后续与重启都只读不重发', async () => {
    const rig = fetchRig({
      list: list([activity()]),
      claim: () => { throw new Error('socket closed') },
    })
    const first = service(rig.fetchFn)
    await first.run('auto')
    expect((await first.status()).state).toBe('uncertain')
    await first.run('check')
    expect((await first.status()).state).toBe('uncertain')
    await first.run('auto')
    expect(rig.claimCalls()).toBe(1)

    const restarted = service(rig.fetchFn)
    await restarted.run('auto')
    expect(rig.claimCalls()).toBe(1)
    expect((await restarted.status()).state).toBe('uncertain')
  })

  it('旧活动结果未知不阻塞一个全新的 seriesCode', async () => {
    const first = fetchRig({
      list: list([activity()]),
      claim: () => { throw new Error('socket closed') },
    })
    await service(first.fetchFn).run('auto')

    const next = fetchRig({
      list: list([activity({ series_code: 'series-2' })]),
      claim: claim({ activity: activity({ series_code: 'series-2', state: CAMPAIGN_ACTIVITY.state.claimed }), grant: { series_code: 'series-2', status: 2 } }),
    })
    const restarted = service(next.fetchFn)
    await restarted.run('auto')
    expect(next.claimCalls()).toBe(1)
    expect((await restarted.status()).state).toBe('granted')
  })

  it('进程在 submitting 阶段崩溃后，下一次启动按 uncertain 处理', async () => {
    await fs.writeFile(statePath, JSON.stringify({
      version: 1,
      entries: {
        [createHash('sha256').update('step_plan\0device-1\0user@example.com').digest('hex')]: {
          state: 'claimable',
          phase: 'submitting',
          seriesCode: 'series-1',
          checkedAt: 1,
          lastAttemptAt: 1,
          retryAfterSeconds: null,
          retryAt: null,
          verifyUrl: null,
          error: null,
          attemptsDate: null,
          attempts: 0,
        },
      },
    }), 'utf8')
    const rig = fetchRig({ list: list([activity()]) })
    const campaign = service(rig.fetchFn)
    await campaign.run('auto')
    expect(rig.claimCalls()).toBe(0)
    expect((await campaign.status()).state).toBe('uncertain')
  })

  it('限流遵守 retry_after，且每天最多自动提交三次', async () => {
    let now = 1_800_000_000_000
    const rig = fetchRig({
      list: list([activity()]),
      claim: { status: 5, retry_after: '1' },
    })
    const campaign = service(rig.fetchFn, { now: () => now })
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await campaign.run('auto')
      now += 2_000
    }
    expect(rig.claimCalls()).toBe(3)
    expect((await campaign.status()).state).toBe('failed')
    const restarted = service(rig.fetchFn, { now: () => now })
    await restarted.run('auto')
    expect(rig.claimCalls()).toBe(3)
  })

  it('retry_after 未到期时不再提交，到期后才允许下一次', async () => {
    let now = 1_800_000_000_000
    const rig = fetchRig({
      list: list([activity()]),
      claim: { status: 5, retry_after: '1' },
    })
    const campaign = service(rig.fetchFn, { now: () => now })
    await campaign.run('auto')
    expect(rig.claimCalls()).toBe(1)
    now += 500
    await campaign.run('auto')
    expect(rig.claimCalls()).toBe(1)
    expect((await campaign.status()).state).toBe('rate_limited')
    now += 600
    await campaign.run('auto')
    expect(rig.claimCalls()).toBe(2)
  })

  it('明确拒绝计入每日三次上限，未知响应不计入', async () => {
    const rejected = fetchRig({ list: list([activity()]), claim: { status: 2, activity: null } })
    const rejectedService = service(rejected.fetchFn)
    for (let attempt = 0; attempt < 5; attempt += 1) await rejectedService.run('auto')
    expect(rejected.claimCalls()).toBe(3)
    expect((await rejectedService.status()).state).toBe('failed')
    await fs.rm(statePath, { force: true })

    const unknown = fetchRig({ list: list([activity()]), claim: () => { throw new Error('socket closed') } })
    const unknownService = service(unknown.fetchFn)
    for (let attempt = 0; attempt < 5; attempt += 1) await unknownService.run('auto')
    expect(unknown.claimCalls()).toBe(1)
    expect((await unknownService.status()).state).toBe('uncertain')
  })

  it('状态文件不保存 token、device id 或账号原文', async () => {
    const rig = fetchRig({ list: list([activity()]) })
    await service(rig.fetchFn).run('auto')
    const raw = await fs.readFile(statePath, 'utf8')
    expect(raw).not.toContain(credential.token)
    expect(raw).not.toContain(credential.deviceId)
    expect(raw).not.toContain(credential.account ?? '')
    expect(raw).toContain('series-1')
  })
})
