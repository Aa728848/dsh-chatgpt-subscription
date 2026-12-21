import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  GIFT_CLAIM_PATH,
  GIFT_STATUS_PATH,
  HEATMAP_PATH,
  MAKEUP_USE_PATH,
  INTL_TRIAL_PATH,
  LOTTERY_DRAW_PATH,
  LOTTERY_SUMMARY_PATH,
  STREAK_PATH,
  STREAK_REDEEM_PATH,
  TASKS_ACCEPT_PATH,
  TASKS_PATH,
  TRAVEL_CLAIM_PATH,
  TRAVEL_DEPART_PATH,
  TRAVEL_STATUS_PATH,
  WorkBuddyAutomationService,
  automationEnabled,
  makeupCandidates,
  parseGrowthTasks,
} from '../../../src/host/providers/workbuddy/automation.ts'
import { ACTIVITY_REPORT_PATH } from '../../../src/host/providers/workbuddy/activity-report.ts'
import { DEFAULT_WORKBUDDY_FEATURES, type WorkBuddyFeatureSettings } from '../../../src/shared/workbuddy-contracts.ts'
import { createWorkBuddyStore } from '../../support/workbuddy-fixtures.ts'

const temporaryDirs: string[] = []

afterEach(async () => {
  for (const dir of temporaryDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

async function makeAuthDir(domain = 'copilot.tencent.com'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-automation-'))
  temporaryDirs.push(dir)
  await fs.writeFile(path.join(dir, 'workbuddy-desktop.info'), JSON.stringify({
    account: { uid: 'uid-1', nickname: 'tester', uin: '100000000001', type: 'personal' },
    auth: { accessToken: 'token-abc', refreshToken: 'refresh-abc', expiresAt: Date.now() + 3_600_000, domain },
  }), 'utf8')
  return dir
}

interface Call { method: string; url: string; body: any; headers: Record<string, string> }

function envelope(data: unknown, code = 0, status = 200): Response {
  return new Response(JSON.stringify({ code, msg: code === 0 ? 'ok' : 'refused', data }), { status })
}

function makeFetch(answer: (path: string) => Response): { calls: Call[]; fetchFn: typeof fetch } {
  const calls: Call[] = []
  const fetchFn = (async (url: any, init: any) => {
    const target = new URL(String(url))
    calls.push({
      method: init?.method ?? 'GET',
      url: String(url),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: init?.headers ?? {},
    })
    return answer(target.pathname)
  }) as unknown as typeof fetch
  return { calls, fetchFn }
}

function service(dir: string, fetchFn: typeof fetch, features: Partial<WorkBuddyFeatureSettings>): WorkBuddyAutomationService {
  return new WorkBuddyAutomationService(createWorkBuddyStore(dir), {
    fetchFn,
    features: () => ({ ...DEFAULT_WORKBUDDY_FEATURES, ...features }),
    statePath: path.join(dir, 'automation-state.json'),
    taskSnapshotPath: path.join(dir, 'task-snapshots.json'),
    pause: async () => undefined,
  })
}

describe('WorkBuddy reward automation', () => {
  it('is off by default and sends nothing while every switch is off', async () => {
    expect(automationEnabled(DEFAULT_WORKBUDDY_FEATURES)).toBe(false)
    // The tool switches do not start reward passes; the activity switches do.
    expect(automationEnabled({ ...DEFAULT_WORKBUDDY_FEATURES, webTools: true, imageTool: true, videoTool: true })).toBe(false)
    expect(automationEnabled({ ...DEFAULT_WORKBUDDY_FEATURES, activityReport: true })).toBe(true)
    expect(automationEnabled({ ...DEFAULT_WORKBUDDY_FEATURES, webActivity: true })).toBe(true)
    const dir = await makeAuthDir()
    const { calls, fetchFn } = makeFetch(() => envelope({}))
    await service(dir, fetchFn, {}).tick()
    expect(calls).toEqual([])
  })

  it('claims only what is pending on a CN account, each behind its own switch', async () => {
    const dir = await makeAuthDir()
    let accepted = false
    let claimed = false
    const { calls, fetchFn } = makeFetch((pathname) => {
      switch (pathname) {
        case GIFT_STATUS_PATH: return envelope({ active: true, claimed: false, credit_num: 500 })
        case STREAK_PATH: return envelope({ redemption_status: { tier_7d_status: 'unlocked', tier_14d_status: 'locked', tier_28d_status: 'claimed' } })
        case LOTTERY_SUMMARY_PATH: return envelope({ chances: 2 })
        case TRAVEL_STATUS_PATH: return envelope({ state: 'arrived', record_id: 77, daily_limit_reached: false })
        case TASKS_ACCEPT_PATH: accepted = true; return envelope({})
        case '/activity/growth/tasks/done/claim': claimed = true; return envelope({})
        case TASKS_PATH: return envelope({ tasks: [
          { task_code: 'new', accept_status: accepted ? 'accepted' : 'not_accepted', progress: { current: 0, target: 1 } },
          { task_code: 'done', accept_status: claimed ? 'claimed' : 'accepted', progress: { current: 3, target: 3 } },
          { task_code: 'paid', accept_status: 'claimed', progress: { current: 3, target: 3 } },
        ] })
        default: return envelope({})
      }
    })
    await service(dir, fetchFn, { welcomeGift: true, streakRewards: true, catTravel: true, growthTaskRewards: true }).tick(true)

    const posts = calls.filter((call) => call.method === 'POST').map((call) => new URL(call.url).pathname)
    expect(posts).toContain(GIFT_CLAIM_PATH)
    expect(calls.filter((call) => call.url.endsWith(STREAK_REDEEM_PATH)).map((call) => call.body.tier)).toEqual(['7d'])
    expect(calls.filter((call) => call.url.endsWith(LOTTERY_DRAW_PATH))).toHaveLength(2)
    expect(calls.find((call) => call.url.endsWith(TRAVEL_CLAIM_PATH))?.body).toEqual({ record_id: 77 })
    expect(posts).toContain(TRAVEL_DEPART_PATH)
    expect(calls.find((call) => call.url.endsWith(TASKS_ACCEPT_PATH))?.body).toEqual({ task_codes: ['new'] })
    const claims = calls.filter((call) => /\/activity\/growth\/tasks\/[^/]+\/claim$/.test(call.url))
    expect(claims.map((call) => call.url.split('/').at(-2))).toEqual(['done'])
    expect(claims[0]!.headers['x-client-platform']).toBe('web')
    expect(calls.filter((call) => new URL(call.url).pathname === TASKS_PATH)).toHaveLength(3)
    // Every call goes to the desktop app's host, never anywhere else.
    expect(calls.every((call) => call.url.startsWith('https://www.workbuddy.cn/'))).toBe(true)
    expect(calls.every((call) => call.headers.authorization === 'Bearer token-abc')).toBe(true)
  })

  it('does not claim a gift that is already claimed', async () => {
    const dir = await makeAuthDir()
    const { calls, fetchFn } = makeFetch(() => envelope({ active: true, claimed: true, credit_num: 500 }))
    await service(dir, fetchFn, { welcomeGift: true }).tick(true)
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([GIFT_STATUS_PATH])
  })

  it('sends one activity report when its switch is on', async () => {
    const dir = await makeAuthDir()
    const { calls, fetchFn } = makeFetch(() => envelope({}))
    await service(dir, fetchFn, { activityReport: true }).tick(true)
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([ACTIVITY_REPORT_PATH])
  })

  it('does not run the web activity leg on a domestic account', async () => {
    const dir = await makeAuthDir()
    const { calls, fetchFn } = makeFetch(() => envelope({}))
    await service(dir, fetchFn, { webActivity: true }).tick(true)
    expect(calls).toEqual([])
  })

  it('uses the trial pack on an international account and treats "already claimed" as done', async () => {
    const dir = await makeAuthDir('www.workbuddy.ai')
    const { calls, fetchFn } = makeFetch(() => envelope(null, 14051, 400))
    const automation = service(dir, fetchFn, { welcomeGift: true, streakRewards: true, catTravel: true })
    await automation.tick(true)
    // The streak and the cat trip are CN-only and are not attempted.
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([INTL_TRIAL_PATH])
    expect((await automation.summary()).failedToday).toBe(0)
  })

  it('picks only this month\'s missed, not-yet-made-up days within the floor, most recent first, up to the cards held', () => {
    const heatmap = {
      today: { date: '2026-07-20' },
      cells: [
        { date: '2026-06-30', score: 0 },
        { date: '2026-07-01', score: 0 },
        { date: '2026-07-03', score: 0 },
        { date: '2026-07-05', score: 2 },
        { date: '2026-07-08', score: 0 },
        { date: '2026-07-12', score: 0 },
        { date: '2026-07-20', score: 0 },
      ],
    }
    const streak = { launch_date: '2026-07-02', makeup_cards: { balance: 5 }, streak: { makeup_dates: ['2026-07-12'] } }
    expect(makeupCandidates(streak, heatmap)).toEqual(['2026-07-08', '2026-07-03'])
    expect(makeupCandidates({ ...streak, makeup_cards: { balance: 1 } }, heatmap)).toEqual(['2026-07-08'])
    // Anything the window depends on that is missing or malformed spends no card.
    expect(makeupCandidates({ ...streak, launch_date: undefined }, heatmap)).toEqual([])
    expect(makeupCandidates({ ...streak, streak: { makeup_dates: ['bad'] } }, heatmap)).toEqual([])
    expect(makeupCandidates(streak, { cells: heatmap.cells })).toEqual([])
  })

  it('spends makeup cards before redeeming and stops at the first refusal', async () => {
    const dir = await makeAuthDir()
    let uses = 0
    const { calls, fetchFn } = makeFetch((pathname) => {
      switch (pathname) {
        case STREAK_PATH: return envelope({ launch_date: '2026-07-01', makeup_cards: { balance: 3 }, streak: { makeup_dates: [] }, redemption_status: {} })
        case HEATMAP_PATH: return envelope({ today: { date: '2026-07-20' }, cells: [
          { date: '2026-07-04', score: 0 }, { date: '2026-07-09', score: 0 }, { date: '2026-07-15', score: 0 },
        ] })
        case MAKEUP_USE_PATH: uses += 1; return uses === 1 ? envelope({}) : envelope(null, 40301, 403)
        default: return envelope({})
      }
    })
    await service(dir, fetchFn, { makeupCards: true }).tick(true)
    expect(calls.filter((call) => call.url.endsWith(MAKEUP_USE_PATH)).map((call) => call.body)).toEqual([
      { target_date: '2026-07-15' },
      { target_date: '2026-07-09' },
    ])
  })

  it('skips the heatmap when the account holds no makeup card', async () => {
    const dir = await makeAuthDir()
    const { calls, fetchFn } = makeFetch(() => envelope({ launch_date: '2026-07-01', makeup_cards: { balance: 0 } }))
    await service(dir, fetchFn, { makeupCards: true }).tick(true)
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([STREAK_PATH])
  })

  it('reads both the CN and the international task spellings', () => {
    expect(parseGrowthTasks({ tasks: [
      { code: 'intl', accept_status: 'accepted', current: 2, target: 2 },
      { task_code: 'cn', accept_status: 'accepted', progress: { current: 1, target: 2 } },
      { task_code: 'unknown', accept_status: 'accepted' },
    ] })).toEqual([
      { code: 'intl', name: null, current: 2, target: 2, acceptStatus: 'accepted', claimable: true },
      { code: 'cn', name: null, current: 1, target: 2, acceptStatus: 'accepted', claimable: false },
      { code: 'unknown', name: null, current: null, target: null, acceptStatus: 'accepted', claimable: false },
    ])
  })

  it('deduplicates concurrent read-only scans', async () => {
    const dir = await makeAuthDir()
    let release!: (value: Response) => void
    const pending = new Promise<Response>((resolve) => { release = resolve })
    let reads = 0
    const fetchFn = (async () => {
      reads += 1
      return pending
    }) as unknown as typeof fetch
    const automation = service(dir, fetchFn, {})
    const first = automation.tasks(true)
    const second = automation.tasks(true)
    release(envelope({ tasks: [] }))
    await Promise.all([first, second])
    expect(reads).toBe(1)
  })

  it('does not let an older scan overwrite a newer claim confirmation', async () => {
    const dir = await makeAuthDir()
    let releaseFirst!: (value: Response) => void
    let announceFirst!: () => void
    const firstStarted = new Promise<void>((resolve) => { announceFirst = resolve })
    const firstResponse = new Promise<Response>((resolve) => { releaseFirst = resolve })
    let reads = 0
    let claimed = false
    const fetchFn = (async (url: any) => {
      const pathname = new URL(String(url)).pathname
      if (pathname === TASKS_PATH) {
        reads += 1
        if (reads === 1) {
          announceFirst()
          return firstResponse
        }
        return envelope({ tasks: [{ task_code: 'done', accept_status: claimed ? 'claimed' : 'accepted', progress: { current: 1, target: 1 } }] })
      }
      if (pathname === '/activity/growth/tasks/done/claim') {
        claimed = true
        return envelope({})
      }
      return envelope({})
    }) as unknown as typeof fetch
    const automation = service(dir, fetchFn, { growthTaskRewards: true })
    const scanning = automation.tasks(true)
    await firstStarted
    await automation.tick(true)
    releaseFirst(envelope({ tasks: [{ task_code: 'done', accept_status: 'accepted', progress: { current: 1, target: 1 } }] }))
    await scanning

    expect((await automation.summary()).tasks?.accounts[0]?.tasks[0]).toMatchObject({ code: 'done', claimState: 'confirmed' })
  })

  it('marks a successful claim response unconfirmed until the task list proves it', async () => {
    const dir = await makeAuthDir()
    const { fetchFn } = makeFetch((pathname) => pathname === TASKS_PATH
      ? envelope({ tasks: [{ task_code: 'done', accept_status: 'accepted', progress: { current: 1, target: 1 } }] })
      : envelope({}))
    const automation = service(dir, fetchFn, { growthTaskRewards: true })
    await automation.tick(true)

    const snapshot = (await automation.summary()).tasks
    expect(snapshot?.accounts[0]?.tasks[0]).toMatchObject({ code: 'done', claimState: 'unconfirmed' })
  })

  it('persists read-only scans across restart and keeps stale data after a partial failure', async () => {
    const dir = await makeAuthDir()
    let fail = false
    const { calls, fetchFn } = makeFetch((pathname) => {
      if (pathname === TASKS_PATH) {
        return fail
          ? envelope(null, 50001, 500)
          : envelope({ tasks: [{ task_code: 'one', task_name: 'One', accept_status: 'accepted', progress: { current: 1, target: 2 } }] })
      }
      return envelope({})
    })
    const first = service(dir, fetchFn, {})
    const scanned = await first.tasks(true)
    expect(scanned.accounts[0]?.tasks[0]).toMatchObject({ code: 'one', name: 'One', current: 1, target: 2 })
    expect(calls.filter((call) => /tasks\/accept|\/claim$/.test(new URL(call.url).pathname))).toEqual([])

    const restored = service(dir, fetchFn, {})
    expect((await restored.summary()).tasks?.accounts[0]?.tasks[0]?.code).toBe('one')
    fail = true
    const stale = await restored.tasks(true)
    expect(stale.accounts[0]).toMatchObject({ stale: true })
    expect(stale.accounts[0]?.tasks).toHaveLength(1)
  })
})
