import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  CHECKIN_ATTEMPT_CAP,
  CHECKIN_PATH,
  CHECKIN_STATUS_PATH,
  WorkBuddyCheckinService,
} from '../../../src/host/providers/workbuddy/checkin.ts'
import type { WorkBuddyCheckinSettings } from '../../../src/shared/workbuddy-contracts.ts'
import { FileModelSettingsStore, registerWorkBuddyPreferenceStore } from '../../../src/host/providers/workbuddy/token-store.ts'
import { registerWorkBuddyRoutes } from '../../../src/host/providers/workbuddy/routes.ts'
import { createWorkBuddyStore } from '../../support/workbuddy-fixtures.ts'

const temporaryDirs: string[] = []

const SETTINGS: WorkBuddyCheckinSettings = { enabled: true }

async function managedStore(dir: string, uid = 'uid-1'): Promise<ReturnType<typeof createWorkBuddyStore>> {
  const store = createWorkBuddyStore(dir)
  await store.addManaged({
    accessToken: `token-${uid}`,
    refreshToken: 'refresh-managed',
    expiresAt: Date.now() + 3_600_000,
    region: 'cn',
    domain: 'copilot.tencent.com',
    backend: 'https://copilot.tencent.com',
    uid,
    nickname: uid,
    sourceFile: '',
    sourceMtimeMs: 0,
    source: 'managed',
  })
  return store
}

async function makeAuthDir(options: { domain?: string; expiresAt?: number; fileName?: string; uid?: string } = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-checkin-'))
  temporaryDirs.push(dir)
  await fs.writeFile(path.join(dir, options.fileName ?? 'workbuddy-desktop.info'), JSON.stringify({
    account: { uid: options.uid ?? 'uid-1', nickname: 'tester', uin: '100000000001', type: 'personal' },
    auth: {
      accessToken: 'token-abc',
      refreshToken: 'refresh-abc',
      expiresAt: options.expiresAt ?? Date.now() + 3_600_000,
      domain: options.domain ?? 'copilot.tencent.com',
    },
  }), 'utf8')
  return dir
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200 })
}

interface FetchLog {
  urls: string[]
  fetchFn: typeof fetch
}

/** A fetch double that answers the check-in surfaces and records call order. */
function makeFetch(behavior: {
  status?: unknown
  checkin?: unknown
  refresh?: unknown
}): FetchLog {
  const urls: string[] = []
  const fetchFn = (async (url: any) => {
    const target = String(url)
    urls.push(target)
    if (target.includes(CHECKIN_STATUS_PATH)) {
      return jsonResponse(behavior.status ?? { code: 0, data: { active: true, today_checked_in: false, streak_days: 2, daily_credit: 10 } })
    }
    if (target.includes(CHECKIN_PATH)) {
      return jsonResponse(behavior.checkin ?? { code: 0, data: { total_credits: 120 } })
    }
    if (target.includes('/v2/plugin/auth/token/refresh')) {
      return jsonResponse(behavior.refresh ?? { code: 0, data: { accessToken: 'token-new', refreshToken: 'refresh-new', expiresIn: 3600 } })
    }
    throw new Error(`unexpected fetch: ${target}`)
  }) as unknown as typeof fetch
  return { urls, fetchFn }
}

function makeService(dir: string, options: {
  fetch: FetchLog
  settings?: () => WorkBuddyCheckinSettings
  store?: ReturnType<typeof createWorkBuddyStore>
}): WorkBuddyCheckinService {
  const store = options.store ?? createWorkBuddyStore(dir)
  return new WorkBuddyCheckinService(store, {
    fetchFn: options.fetch.fetchFn,
    settings: options.settings ?? (() => ({ ...SETTINGS })),
    statePath: path.join(dir, 'checkin-state.json'),
  })
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of temporaryDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('WorkBuddy check-in service', () => {
  it('signs a CN account in on the first tick and stays idle afterwards', async () => {
    const dir = await makeAuthDir()
    const fetchLog = makeFetch({})
    const service = makeService(dir, { store: await managedStore(dir), fetch: fetchLog })

    await service.tick()
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_PATH))).toHaveLength(1)

    const callsAfterFirst = fetchLog.urls.length
    await service.tick()
    expect(fetchLog.urls.length).toBe(callsAfterFirst)

    const summary = await service.summary()
    expect(summary).toMatchObject({ totalAccounts: 1, doneToday: 1, failedToday: 0, enabled: true })

    // The state file makes a same-day restart free: a fresh service over the
    // same directory must not sign in again.
    const second = makeService(dir, { fetch: fetchLog })
    await second.tick()
    expect(fetchLog.urls.length).toBe(callsAfterFirst)
  })

  it('does nothing while the toggle is off, but a manual run still signs in', async () => {
    const dir = await makeAuthDir()
    const fetchLog = makeFetch({})
    const service = makeService(dir, { store: await managedStore(dir), fetch: fetchLog, settings: () => ({ enabled: false }) })

    await service.tick()
    expect(fetchLog.urls).toHaveLength(0)

    await service.tick(true)
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_PATH))).toHaveLength(1)
  })

  it('skips international accounts outright', async () => {
    const dir = await makeAuthDir({ domain: 'www.workbuddy.ai' })
    const fetchLog = makeFetch({})
    const service = makeService(dir, { fetch: fetchLog })
    await service.tick()
    expect(fetchLog.urls).toHaveLength(0)
    const summary = await service.summary()
    expect(summary.totalAccounts).toBe(0)
  })

  it('records an already-signed account without posting a check-in', async () => {
    const dir = await makeAuthDir()
    const fetchLog = makeFetch({ status: { code: 0, data: { active: true, today_checked_in: true, streak_days: 5, total_credits: 88 } } })
    const service = makeService(dir, { store: await managedStore(dir), fetch: fetchLog })
    await service.tick()
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_STATUS_PATH))).toHaveLength(1)
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_PATH))).toHaveLength(0)
    const summary = await service.summary()
    expect(summary.doneToday).toBe(1)
  })

  it('marks an account with no active activity done without retrying', async () => {
    const dir = await makeAuthDir()
    const fetchLog = makeFetch({ status: { code: 0, data: { active: false, today_checked_in: false } } })
    const service = makeService(dir, { store: await managedStore(dir), fetch: fetchLog })
    await service.tick()
    await service.tick()
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_PATH))).toHaveLength(0)
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_STATUS_PATH))).toHaveLength(1)
  })

  it('caps a failing account at three attempts a day, and a manual run may retry', async () => {
    const dir = await makeAuthDir()
    const fetchLog = makeFetch({ checkin: { code: 12345, msg: 'denied' } })
    const service = makeService(dir, { store: await managedStore(dir), fetch: fetchLog })

    for (let round = 0; round < 5; round += 1) await service.tick()
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_PATH))).toHaveLength(CHECKIN_ATTEMPT_CAP)
    const summary = await service.summary()
    expect(summary.failedToday).toBe(1)
    expect(summary.doneToday).toBe(0)

    // Manual re-sign ignores the cap, like the reference script's --now.
    await service.tick(true)
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_PATH))).toHaveLength(CHECKIN_ATTEMPT_CAP + 1)
  })

  it('refreshes an expired plugin-owned token through the store without touching the desktop file', async () => {
    const dir = await makeAuthDir({ expiresAt: Date.now() - 60_000 })
    const desktopBefore = await fs.readFile(path.join(dir, 'workbuddy-desktop.info'), 'utf8')
    const store = createWorkBuddyStore(dir)
    const desktop = (await store.read())!
    await store.addManaged({ ...desktop, source: 'managed', sourceFile: '', sourceMtimeMs: 0 })
    const fetchLog = makeFetch({})
    const service = makeService(dir, { fetch: fetchLog, store })
    await service.tick()

    const refreshIndex = fetchLog.urls.findIndex((url) => url.includes('/v2/plugin/auth/token/refresh'))
    const statusIndex = fetchLog.urls.findIndex((url) => url.includes(CHECKIN_STATUS_PATH))
    expect(refreshIndex).toBeGreaterThanOrEqual(0)
    expect(statusIndex).toBeGreaterThan(refreshIndex)

    // The rotated pair belongs to the plugin's own login; the desktop file stays untouched.
    const refreshed = (await store.read({ force: true }))!
    expect(refreshed.accessToken).toBe('token-new')
    expect(refreshed.refreshToken).toBe('refresh-new')
    expect(await fs.readFile(path.join(dir, 'workbuddy-desktop.info'), 'utf8')).toBe(desktopBefore)
  })

  it('leaves desktop-owned CN accounts to the official client and signs in only plugin-owned ones', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-checkin-'))
    temporaryDirs.push(dir)
    for (const [fileName, uid] of [['workbuddy-desktop.info', 'uid-1'], ['codebuddy-desktop.info', 'uid-2']] as const) {
      await fs.writeFile(path.join(dir, fileName), JSON.stringify({
        account: { uid, nickname: uid, type: 'personal' },
        auth: { accessToken: `token-${uid}`, refreshToken: 'r', expiresAt: Date.now() + 3_600_000, domain: 'copilot.tencent.com' },
      }), 'utf8')
    }
    const store = await managedStore(dir, 'uid-3')
    const fetchLog = makeFetch({})
    const service = makeService(dir, { fetch: fetchLog, store })
    await service.tick()
    expect(fetchLog.urls.filter((url) => url.includes(CHECKIN_PATH))).toHaveLength(1)
    const summary = await service.summary()
    expect(summary).toMatchObject({ totalAccounts: 1, doneToday: 1 })
  })
})


describe('WorkBuddy international check-in', () => {
  async function addIntlManaged(dir: string, uid = 'intl-1'): Promise<ReturnType<typeof createWorkBuddyStore>> {
    const store = createWorkBuddyStore(dir)
    await store.addManaged({
      accessToken: `token-${uid}`,
      refreshToken: `rt-${uid}`,
      expiresAt: Date.now() + 3_600_000,
      region: 'intl',
      domain: 'www.workbuddy.ai',
      backend: 'https://www.workbuddy.ai',
      uid,
      nickname: uid,
      sourceFile: '',
      sourceMtimeMs: 0,
      source: 'managed',
    })
    return store
  }

  async function readOnlyEntry(dir: string): Promise<Record<string, any>> {
    const raw = JSON.parse(await fs.readFile(path.join(dir, 'checkin-state.json'), 'utf8')) as { accounts: Record<string, Record<string, unknown>> }
    return Object.values(raw.accounts)[0] ?? {}
  }

  it('signs an international plugin-managed account via the official /v2 paths and Electron UA', async () => {
    const dir = await makeAuthDir({ domain: 'www.workbuddy.ai', uid: 'intl-1' })
    const store = await addIntlManaged(dir)
    const calls: Array<{ url: string; method?: string; headers: Record<string, string>; body?: string }> = []
    const fetchFn = (async (url: any, init: any) => {
      calls.push({ url: String(url), method: init?.method, headers: init?.headers, body: init?.body })
      if (String(url).endsWith(CHECKIN_STATUS_PATH)) {
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 25 } })
      }
      if (String(url).endsWith(CHECKIN_PATH)) {
        return jsonResponse({ code: 0, msg: 'OK', data: { credit: 25, streak_days: 1 } })
      }
      throw new Error('unexpected url ' + String(url))
    }) as unknown as typeof fetch
    const service = makeService(dir, { fetch: { urls: [], fetchFn }, store })
    await service.tick()

    expect(calls.map((c) => c.url)).toEqual([
      'https://www.workbuddy.ai/v2/billing/meter/checkin-activity-status',
      'https://www.workbuddy.ai/v2/billing/meter/daily-checkin',
    ])
    for (const call of calls) {
      expect(call.method).toBe('POST')
      expect(call.body).toBe('{}')
      expect(call.headers['authorization']).toBe('Bearer token-intl-1')
      expect(call.headers['x-user-id']).toBe('intl-1')
      expect(call.headers['x-domain']).toBe('www.workbuddy.ai')
      expect(call.headers['origin']).toBeUndefined()
      expect(call.headers['accept-language']).toBeUndefined()
      expect(call.headers['x-requested-with']).toBeUndefined()
      expect(call.headers['user-agent']).toBe(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
        + 'WorkBuddyAI/5.13.4 workbuddy-ai/5.13.4 Chrome/138.0.7204.251 Electron/37.10.3 Safari/537.36',
      )
    }
    expect((await service.summary())).toMatchObject({ totalAccounts: 1, doneToday: 1, failedToday: 0, skippedToday: 0 })
    const entry = await readOnlyEntry(dir)
    expect(entry).toMatchObject({ done: true, streakDays: 1, totalCredits: 25 })
  })

  it('runs CN and international managed accounts together while skipping all desktop accounts', async () => {
    const dir = await makeAuthDir() // desktop CN file uid-1
    await fs.writeFile(path.join(dir, 'workbuddy-desktop-intl.info'), JSON.stringify({
      account: { uid: 'desk-intl', nickname: 'desk-intl', type: 'personal' },
      auth: { accessToken: 'desk-intl-at', refreshToken: 'r', expiresAt: Date.now() + 3_600_000, domain: 'www.workbuddy.ai' },
    }), 'utf8')
    const store = await addIntlManaged(dir)
    await store.addManaged(credentialsForManagedCn('uid-m1'))
    const hosts: string[] = []
    const fetchFn = (async (url: any) => {
      const u = String(url)
      if (u.endsWith(CHECKIN_STATUS_PATH)) return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } })
      if (u.endsWith(CHECKIN_PATH)) { hosts.push(new URL(u).host); return jsonResponse({ code: 0, data: { credit: 25 } }) }
      throw new Error('unexpected url ' + u)
    }) as unknown as typeof fetch
    const service = makeService(dir, { fetch: { urls: [], fetchFn }, store })
    await service.tick()
    expect(hosts.sort()).toEqual(['copilot.tencent.com', 'www.workbuddy.ai'])
    expect(await service.summary()).toMatchObject({ totalAccounts: 2, doneToday: 2, failedToday: 0 })
  })

  function credentialsForManagedCn(uid: string) {
    return {
      accessToken: `at-${uid}`, refreshToken: `rt-${uid}`, expiresAt: Date.now() + 3_600_000,
      region: 'cn' as const, domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com',
      uid, nickname: uid, sourceFile: '', sourceMtimeMs: 0, source: 'managed' as const,
    }
  }

  it('reads today_credit (not daily_credit) on an already-signed day and never claims twice', async () => {
    const dir = await makeAuthDir({ domain: 'www.workbuddy.ai', uid: 'intl-1' })
    const store = await addIntlManaged(dir)
    let claimCalls = 0
    const log = makeFetch({
      status: { code: 0, data: { active: true, today_checked_in: true, today_credit: 25, daily_credit: 100 } },
    })
    const wrapped: typeof fetch = (async (url: any, init: any) => {
      if (String(url).endsWith(CHECKIN_PATH)) claimCalls += 1
      return log.fetchFn(url, init)
    }) as unknown as typeof fetch
    const service = makeService(dir, { fetch: { urls: [], fetchFn: wrapped }, store })
    await service.tick()
    expect(claimCalls).toBe(0)
    expect((await service.summary()).doneToday).toBe(1)
    expect((await readOnlyEntry(dir)).totalCredits).toBe(25)
  })

  it('treats code 1001 and code 10001 Already checked in today as idempotent success', async () => {
    const dir1 = await makeAuthDir({ domain: 'www.workbuddy.ai', uid: 'intl-1' })
    const store1 = await addIntlManaged(dir1)
    let statusOnlyCalls = 0
    const s1 = makeService(dir1, {
      store: store1,
      fetch: { urls: [], fetchFn: (async (url: any) => {
        statusOnlyCalls += 1
        expect(String(url).endsWith(CHECKIN_STATUS_PATH)).toBe(true)
        return new Response(JSON.stringify({ code: 1001, msg: '今天已签到，请明天再来' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof fetch },
    })
    await s1.tick()
    expect(statusOnlyCalls).toBe(1)
    expect(await s1.summary()).toMatchObject({ doneToday: 1, failedToday: 0 })

    const dir2 = await makeAuthDir({ domain: 'www.workbuddy.ai', uid: 'intl-2' })
    const store2 = await addIntlManaged(dir2, 'intl-2')
    let claimHits = 0
    const s2 = makeService(dir2, {
      store: store2,
      fetch: { urls: [], fetchFn: (async (url: any) => {
        if (String(url).endsWith(CHECKIN_STATUS_PATH)) return jsonResponse({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 25 } })
        claimHits += 1
        return new Response(JSON.stringify({ code: 10001, msg: 'Already checked in today' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof fetch },
    })
    await s2.tick()
    await s2.tick()
    expect(claimHits).toBe(1)
    expect(await s2.summary()).toMatchObject({ doneToday: 1, failedToday: 0 })
  })

  it('never blind-claims when status fails and parks 41000 / 10001 enterprise / 1002 without retry', async () => {
    const dirFail = await makeAuthDir({ domain: 'www.workbuddy.ai', uid: 'intl-1' })
    const storeFail = await addIntlManaged(dirFail)
    let failClaims = 0
    const fService = makeService(dirFail, {
      store: storeFail,
      fetch: { urls: [], fetchFn: (async (url: any) => {
        if (String(url).endsWith(CHECKIN_PATH)) failClaims += 1
        return new Response(JSON.stringify({ msg: 'gateway timeout' }), { status: 504, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof fetch },
    })
    for (let i = 0; i < 5; i += 1) await fService.tick()
    expect(failClaims).toBe(0)
    expect(await fService.summary()).toMatchObject({ doneToday: 0, failedToday: 1 })

    for (const [code, msg] of [[41000, '活动未开始或已结束'], [10001, '企业账号不支持该操作'], [1002, 'not eligible']] as const) {
      const dir = await makeAuthDir({ domain: 'www.workbuddy.ai', uid: 'intl-1' })
      const store = await addIntlManaged(dir)
      let claimHits = 0
      let statusHits = 0
      const service = makeService(dir, {
        store,
        fetch: { urls: [], fetchFn: (async (url: any) => {
          if (String(url).endsWith(CHECKIN_STATUS_PATH)) {
            statusHits += 1
            return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } })
          }
          claimHits += 1
          return new Response(JSON.stringify({ code, msg }), { status: 400, headers: { 'content-type': 'application/json' } })
        }) as unknown as typeof fetch },
      })
      await service.tick()
      await service.tick()
      expect({ statusHits, claimHits }).toEqual({ statusHits: 1, claimHits: 1 })
      expect(await service.summary()).toMatchObject({ doneToday: 0, skippedToday: 1, failedToday: 0 })
    }
  })

  it('falls back to non-/v2 paths only on HTTP 404 and never on 401', async () => {
    const dir = await makeAuthDir({ domain: 'www.workbuddy.ai', uid: 'intl-1' })
    const store = await addIntlManaged(dir)
    const paths: string[] = []
    const service = makeService(dir, {
      store,
      fetch: { urls: [], fetchFn: (async (url: any) => {
        const p = new URL(String(url)).pathname
        paths.push(p)
        if (p.startsWith('/v2/')) return new Response('not found', { status: 404 })
        if (p.endsWith('checkin-activity-status')) return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } })
        return jsonResponse({ code: 0, data: { credit: 25 } })
      }) as unknown as typeof fetch },
    })
    await service.tick()
    expect(paths).toEqual([
      '/v2/billing/meter/checkin-activity-status',
      '/billing/meter/checkin-activity-status',
      '/v2/billing/meter/daily-checkin',
      '/billing/meter/daily-checkin',
    ])
    expect((await service.summary()).doneToday).toBe(1)

    const dir401 = await makeAuthDir({ domain: 'www.workbuddy.ai', uid: 'intl-9' })
    const store401 = await addIntlManaged(dir401, 'intl-9')
    const p401: string[] = []
    const s401 = makeService(dir401, {
      store: store401,
      fetch: { urls: [], fetchFn: (async (url: any) => {
        p401.push(new URL(String(url)).pathname)
        return new Response('<html>401</html>', { status: 401 })
      }) as unknown as typeof fetch },
    })
    await s401.tick()
    expect(p401).toEqual(['/v2/billing/meter/checkin-activity-status'])
    expect(await s401.summary()).toMatchObject({ doneToday: 0, skippedToday: 1, failedToday: 0 })
  })
})

/** A settings file in a private directory; the scheduler preferences live in it. */
async function makeSettings(): Promise<FileModelSettingsStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-checkin-set-'))
  temporaryDirs.push(dir)
  return new FileModelSettingsStore(path.join(dir, 'models.json'))
}

describe('WorkBuddy check-in settings', () => {
  it('tolerates a settings document written while a window was configurable', async () => {
    const settings = await makeSettings()
    // A pre-simplification document carries startHour/endHour; reading it must
    // neither fail nor resurrect the window.
    await fs.writeFile(settings.path(), JSON.stringify({
      enabled: true,
      checkin: { enabled: false, startHour: 8, endHour: 12 },
    }), 'utf8')
    const stored = await settings.read()
    expect(stored.checkin).toEqual({ enabled: false })
  })

  it('exposes check-in defaults through the preference store without a settings service', async () => {
    const settings = await makeSettings()
    const preferences = registerWorkBuddyPreferenceStore(undefined, settings)
    expect(preferences.status().checkin).toEqual({ enabled: true })
    await preferences.update({ checkin: { enabled: false } })
    expect(preferences.status().checkin).toEqual({ enabled: false })
  })
})

/** Minimal route-handler doubles, matching the sibling route tests. */
function makeRequest(method: string, url: string, body?: unknown, origin?: string) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method, url,
    headers: { host: '127.0.0.1:43120', ...(origin === undefined ? {} : { origin }), 'content-type': 'application/json' },
    on(event: string, handler: any) {
      if (event === 'data') for (const chunk of chunks) handler(chunk)
      if (event === 'end') handler()
      return this
    },
    destroy() {},
  } as any
}

function makeResponse() {
  const captured = { status: 0, body: '' }
  return {
    captured,
    writeHead(status: number) { captured.status = status; return this },
    end(body: string) { captured.body = body },
  } as any
}

function makeContext(handlers: any[]): any {
  return { webServer: { register(route: any) { handlers.push(route); return () => undefined } } }
}

describe('WorkBuddy check-in routes', () => {
  const SUMMARY = { enabled: true, totalAccounts: 2, doneToday: 1, skippedToday: 0, failedToday: 0, lastRunAt: 1700000000000 }

  it('serves the check-in summary inside the status payload', async () => {
    const dir = await makeAuthDir()
    const handlers: any[] = []
    const fetchFn = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    registerWorkBuddyRoutes(makeContext(handlers), createWorkBuddyStore(dir), await makeSettings(), undefined, {
      fetchFn, checkin: { tick: vi.fn(async () => undefined), summary: async () => ({ ...SUMMARY }) },
    })
    const res = makeResponse()
    await handlers[0]!.handler(makeRequest('GET', '/workbuddy/api/status'), res)
    expect(res.captured.status).toBe(200)
    expect(JSON.parse(res.captured.body).value.checkin).toMatchObject({ totalAccounts: 2, doneToday: 1 })
  })

  it('reports no check-in row when the host predates the scheduler', async () => {
    const dir = await makeAuthDir()
    const handlers: any[] = []
    const fetchFn = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    registerWorkBuddyRoutes(makeContext(handlers), createWorkBuddyStore(dir), await makeSettings(), undefined, { fetchFn })
    const res = makeResponse()
    await handlers[0]!.handler(makeRequest('GET', '/workbuddy/api/status'), res)
    expect(JSON.parse(res.captured.body).value.checkin).toBeNull()
  })

  it('runs a manual check-in only for a same-origin POST', async () => {
    const dir = await makeAuthDir()
    const handlers: any[] = []
    const fetchFn = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    const tick = vi.fn(async () => undefined)
    registerWorkBuddyRoutes(makeContext(handlers), createWorkBuddyStore(dir), await makeSettings(), undefined, {
      fetchFn, checkin: { tick, summary: async () => ({ ...SUMMARY }) },
    })
    const denied = makeResponse()
    await handlers[0]!.handler(makeRequest('POST', '/workbuddy/api/checkin/now', {}, 'https://evil.example'), denied)
    expect(denied.captured.status).toBe(403)
    expect(tick).not.toHaveBeenCalled()
    const wrongMethod = makeResponse()
    await handlers[0]!.handler(makeRequest('GET', '/workbuddy/api/checkin/now'), wrongMethod)
    expect(wrongMethod.captured.status).toBe(405)
    const allowed = makeResponse()
    await handlers[0]!.handler(makeRequest('POST', '/workbuddy/api/checkin/now', {}, 'http://127.0.0.1:43120'), allowed)
    expect(allowed.captured.status).toBe(200)
    expect(tick).toHaveBeenCalledWith(true)
    expect(JSON.parse(allowed.captured.body).value.checkin).toMatchObject({ totalAccounts: 2 })
  })

  it('persists the check-in toggle through the settings route', async () => {
    const dir = await makeAuthDir()
    const handlers: any[] = []
    const fetchFn = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    const settings = await makeSettings()
    registerWorkBuddyRoutes(makeContext(handlers), createWorkBuddyStore(dir), settings, undefined, {
      fetchFn, checkin: { tick: vi.fn(async () => undefined), summary: async () => ({ ...SUMMARY }) },
    })
    const res = makeResponse()
    await handlers[0]!.handler(makeRequest('POST', '/workbuddy/api/settings', { checkin: { enabled: false } }, 'http://127.0.0.1:43120'), res)
    expect(res.captured.status).toBe(200)
    expect((await settings.read()).checkin).toEqual({ enabled: false })
  })
})
