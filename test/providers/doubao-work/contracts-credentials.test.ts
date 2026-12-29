/** Offline contract and Cookie-store guards for the Doubao Work line. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
  DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
  DOUBAO_WORK_ORIGIN,
  DOUBAO_WORK_PROVIDER_ID,
  DOUBAO_WORK_ROUTES,
  DOUBAO_WORK_ROUTE_PREFIX,
  DOUBAO_WORK_REASONING_EFFORTS,
  DOUBAO_WORK_REASONING_EFFORT_LEVELS,
  doubaoWorkApiPath,
  isDoubaoWorkReasoningEffort,
} from '../../../src/shared/doubao-work-contracts.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  DoubaoWorkCredentialStore,
  normalizeDoubaoWorkCookie,
  normalizeDoubaoWorkCredentialInput,
  parseDoubaoWorkCredentialBatch,
  parseDoubaoWorkCredentialDocument,
  type DoubaoWorkCredentialDocument,
} from '../../../src/host/providers/doubao-work/token-store.ts'
import { parseDoubaoWorkImportBody, parseDoubaoWorkSettingsUpdate, registerDoubaoWorkRoutes } from '../../../src/host/providers/doubao-work/routes.ts'
import { DoubaoWorkAccountPool, type DoubaoWorkPoolAccount } from '../../../src/host/providers/doubao-work/account-pool.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import { classifyDoubaoWorkFailure } from '../../../src/host/providers/doubao-work/client.ts'
import {
  clearDoubaoWorkQuotaCache,
  getCachedDoubaoWorkQuota,
  parseDoubaoWorkQuota,
  rememberDoubaoWorkQuota,
} from '../../../src/host/providers/doubao-work/quota.ts'
import { DOUBAO_WORK_FALLBACK_MODELS, describeDoubaoWorkModel } from '../../../src/host/providers/doubao-work/model-catalog.ts'
import { HostLocaleRuntime, installHostLocale, localizedProviderName } from '../../../src/host/common/i18n/index.ts'
import { doubaoWorkText } from '../../../src/host/providers/doubao-work/messages.ts'

class MemoryBackend<T> implements CredentialStore<T> {
  value: T | null = null
  writes = 0
  async load(): Promise<T | null> { return this.value === null ? null : structuredClone(this.value) }
  async save(value: T): Promise<void> { this.value = structuredClone(value); this.writes += 1 }
  async clear(): Promise<void> { this.value = null }
}

const SYNTHETIC_SESSION = 'synthetic-sessionid-value-not-a-real-cookie'
const SYNTHETIC_CSRF = 'synthetic-csrf-value-not-a-real-token'
const RAW_JAR = `sessionid=${SYNTHETIC_SESSION}; passport_csrf_token=${SYNTHETIC_CSRF}; theme=light`

afterEach(() => {
  vi.restoreAllMocks()
  installHostLocale(undefined)
})

describe('Doubao Work frozen contract', () => {
  it('keeps the provider, route prefix and complete route table fixed', () => {
    expect(DOUBAO_WORK_PROVIDER_ID).toBe('doubao-work')
    expect(DOUBAO_WORK_ROUTE_PREFIX).toBe('/doubao-work/api')
    expect(DOUBAO_WORK_ORIGIN).toBe('https://www.doubao.com')
    expect(Object.keys(DOUBAO_WORK_ROUTES)).toEqual([
      'status', 'settings', 'accounts', 'accountsImport', 'accountsAction',
      'quotaRefresh', 'checkinRun', 'catalogRefresh', 'connectionTest',
    ])
    expect(doubaoWorkApiPath('accountsImport')).toBe('/doubao-work/api/accounts/import')
  })

  it('keeps reasoning vocabulary and published menu levels separate', () => {
    expect(DOUBAO_WORK_REASONING_EFFORTS).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(DOUBAO_WORK_REASONING_EFFORT_LEVELS).toEqual({ low: 3, medium: 4, high: 5, xhigh: 6, max: 7 })
    expect(isDoubaoWorkReasoningEffort('high')).toBe(true)
    expect(isDoubaoWorkReasoningEffort('auto')).toBe(false)
    expect(isDoubaoWorkReasoningEffort(5)).toBe(false)
  })

  it('labels both budgets as local conservative values', () => {
    expect(DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW).toBe(128_000)
    expect(DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS).toBe(32_768)
  })
})

describe('Doubao Work Cookie intake', () => {
  it('canonicalizes a pasted Cookie while preserving every valid pair in order', () => {
    expect(normalizeDoubaoWorkCookie('  Cookie:  sessionid = ' + SYNTHETIC_SESSION + ' ; theme=light ; passport_csrf_token=' + SYNTHETIC_CSRF + '  '))
      .toBe(`sessionid=${SYNTHETIC_SESSION}; theme=light; passport_csrf_token=${SYNTHETIC_CSRF}`)
    expect(normalizeDoubaoWorkCookie('sessionid_ss=synthetic-other-session')).toBe('sessionid_ss=synthetic-other-session')
  })

  it('accepts the documented header, JSON and wrapper input shapes', () => {
    const header = normalizeDoubaoWorkCredentialInput(`Cookie: ${RAW_JAR}\nUser-Agent: synthetic`)
    expect(header.cookie).toBe(RAW_JAR)
    expect(parseDoubaoWorkCredentialBatch(JSON.stringify({ accounts: [{ cookie: `sessionid=one` }, { cookieHeader: `sessionid=two` }] })))
      .toHaveLength(2)
    expect(parseDoubaoWorkCredentialBatch(JSON.stringify({ input: `Cookie: sessionid=wrapped; theme=dark`, alias: 'Synthetic' })))
      .toEqual([{ cookie: 'sessionid=wrapped; theme=dark', alias: 'Synthetic' }])
    expect(parseDoubaoWorkCredentialBatch('[\"sessionid=array-one\",\"sessionid=array-two\"]')).toHaveLength(2)
  })

  it('rejects missing sessions, control characters and unparseable JSON without echoing the secret', () => {
    const noSession = `theme=light; access_token=${SYNTHETIC_SESSION}`
    expect(() => normalizeDoubaoWorkCookie(noSession)).toThrow(/sessionid/)
    const withControl = `sessionid=${SYNTHETIC_SESSION}; theme=good\u0000bad`
    const badHeader = `Cookie: ${withControl}`
    let error: unknown
    try { normalizeDoubaoWorkCredentialInput(badHeader) } catch (caught) { error = caught }
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain(SYNTHETIC_SESSION)
    expect((error as Error).message).not.toContain('theme=')
    expect(() => normalizeDoubaoWorkCookie(`${'a'.repeat(70000)}=x; sessionid=${SYNTHETIC_SESSION}`)).toThrow(/超过 64 KiB|过多|过大|无效/)
    expect(() => parseDoubaoWorkCredentialBatch(JSON.stringify({ accounts: [{ token: SYNTHETIC_SESSION }] }))).toThrow()
  })

  it('rejects a stored document with duplicate ids or pair-order-only duplicate Cookies', () => {
    const base = {
      id: 'synthetic-account', alias: 'Synthetic', cookie: 'sessionid=one; theme=light',
      deviceId: 'device-one', webId: 'web-one', uid: null, nickname: null,
      createdAt: 1, updatedAt: 2,
    }
    expect(parseDoubaoWorkCredentialDocument({ version: 1, accounts: [base] }).accounts).toHaveLength(1)
    expect(() => parseDoubaoWorkCredentialDocument({ version: 1, accounts: [base, { ...base, id: 'account-two' }] }))
      .toThrow(/重复账号/)
    expect(() => parseDoubaoWorkCredentialDocument({ version: 1, accounts: [base, {
      ...base, id: 'account-two', cookie: 'theme=light; sessionid=one',
    }] })).toThrow(/重复账号/)
    expect(() => parseDoubaoWorkCredentialDocument({ version: 2, accounts: [base] })).toThrow(/无效/)
    expect(() => parseDoubaoWorkCredentialDocument({ version: 1, accounts: [{ ...base, cookie: 'theme=light' }] })).toThrow()
  })
})

describe('Doubao Work encrypted account store', () => {
  it('round-trips through its production writer and parser, deduplicates by Cookie, and keeps the account id across rotation', async () => {
    const backend = new MemoryBackend<DoubaoWorkCredentialDocument>()
    const store = new DoubaoWorkCredentialStore('/virtual/doubao-work/credentials.json', backend)
    const added = await store.add({ cookie: RAW_JAR, alias: 'Synthetic account' })
    expect(added.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(added.deviceId).toMatch(/^[0-9a-f-]{36}$/)
    expect(added.webId).toBe(added.deviceId)
    expect(backend.writes).toBe(1)

    const duplicate = await store.add({ cookie: `Cookie: theme=light; passport_csrf_token=${SYNTHETIC_CSRF}; sessionid=${SYNTHETIC_SESSION}` })
    expect(duplicate.id).toBe(added.id)
    expect(await store.list()).toHaveLength(1)

    const rotated = await store.update(added.id, { cookie: 'sessionid_ss=synthetic-rotated-session' })
    expect(rotated.id).toBe(added.id)
    expect(rotated.createdAt).toBe(added.createdAt)
    expect(rotated.cookie).toBe('sessionid_ss=synthetic-rotated-session')
    expect((await store.get(added.id))?.cookie).toBe('sessionid_ss=synthetic-rotated-session')
    await expect(store.update(added.id, { cookie: RAW_JAR })).resolves.toMatchObject({ id: added.id })

    const second = await store.add({ cookie: 'sessionid=synthetic-second-session', alias: 'Second' })
    await expect(store.update(second.id, { cookie: RAW_JAR })).rejects.toThrow(/已经使用/)
    await expect(store.add({ cookie: 'sessionid=synthetic-second-session' })).resolves.toMatchObject({ id: second.id })

    const loaded = await store.list()
    expect(loaded).toHaveLength(2)
    expect(new Set(loaded.map(account => account.id)).size).toBe(2)
    expect(backend.value?.version).toBe(1)
    expect(store.path()).not.toContain(SYNTHETIC_SESSION)
    expect(await store.remove(added.id)).toBe(true)
    expect(await store.remove(added.id)).toBe(false)
    await store.clear()
    expect(await store.list()).toEqual([])
  })

  it('guards the import batch and account limits before touching storage', async () => {
    const backend = new MemoryBackend<DoubaoWorkCredentialDocument>()
    const store = new DoubaoWorkCredentialStore('/virtual/doubao-work/limits.json', backend)
    const batch = Array.from({ length: 101 }, (_, index) => ({ cookie: `sessionid=synthetic-${index}` }))
    await expect(store.addMany(batch)).rejects.toThrow(/账号过多/)
    expect(backend.writes).toBe(0)
    await expect(store.update('', { alias: 'No id' })).rejects.toThrow(/账号标识/)
  })
})

describe('Doubao Work route input guards', () => {
  it('accepts only Cookie-bearing import bodies and never echoes a rejected secret', () => {
    expect(parseDoubaoWorkImportBody({ input: RAW_JAR, alias: 'Synthetic' })[0]).toMatchObject({
      cookie: RAW_JAR, alias: 'Synthetic',
    })
    expect(parseDoubaoWorkImportBody({ accounts: [{ input: 'Cookie: sessionid=synthetic-route-session' }] }))
      .toEqual([{ cookie: 'sessionid=synthetic-route-session' }])
    let error: unknown
    try { parseDoubaoWorkImportBody({ input: `Cookie: theme=${SYNTHETIC_SESSION}` }) } catch (caught) { error = caught }
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain(SYNTHETIC_SESSION)
    expect(() => parseDoubaoWorkImportBody({ input: '   ' })).toThrow(/没有可导入/)
    expect(() => parseDoubaoWorkImportBody({ accounts: [] })).toThrow(/没有可导入/)
  })

  it('preserves the settings tri-state and validates check-in plus reasoning values', () => {
    const known = new Set(['seed-lite-7b'])
    expect(parseDoubaoWorkSettingsUpdate({
      enabled: false, enabledModelIds: null, defaultReasoningEffort: 'high',
      contextWindowOverrides: { 'seed-lite-7b': null }, checkin: { enabled: true },
    }, known)).toEqual({
      enabled: false, enabledModelIds: null, defaultReasoningEffort: 'high',
      contextWindowOverrides: { 'seed-lite-7b': null }, checkin: { enabled: true },
    })
    expect(parseDoubaoWorkSettingsUpdate({ enabledModelIds: [] }, known)).toEqual({ enabledModelIds: [] })
    expect(() => parseDoubaoWorkSettingsUpdate({ enabledModelIds: ['not-known'] }, known)).toThrow(/未知/)
    expect(() => parseDoubaoWorkSettingsUpdate({ defaultReasoningEffort: 'auto' }, known)).toThrow(/不是 Doubao Work 支持的值/)
    expect(() => parseDoubaoWorkSettingsUpdate({ checkin: { enabled: 'yes' } }, known)).toThrow(/布尔/)
    expect(() => parseDoubaoWorkSettingsUpdate({ checkin: {} }, known)).toThrow(/布尔/)
  })
})

interface CapturedRouteResponse { status: number; body: unknown }

function routeExchange(): { response: ServerResponse; captured: CapturedRouteResponse } {
  const captured: CapturedRouteResponse = { status: 0, body: undefined }
  const response = {
    writeHead(status: number) { captured.status = status },
    end(raw?: string) { captured.body = raw === undefined ? undefined : JSON.parse(raw) },
  } as unknown as ServerResponse
  return { response, captured }
}

function routeRequest(input: {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
}): IncomingMessage {
  const listeners = new Map<string, Array<(value?: unknown) => void>>()
  const request = {
    url: input.url,
    method: input.method ?? 'GET',
    headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', ...input.headers },
    on(event: string, listener: (value?: unknown) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return request
    },
    destroy() {},
  } as unknown as IncomingMessage
  if (input.method === 'POST') {
    queueMicrotask(() => {
      if (input.body !== undefined) {
        listeners.get('data')?.forEach(listener => listener(Buffer.from(JSON.stringify(input.body))))
      }
      listeners.get('end')?.forEach(listener => listener())
    })
  }
  return request
}

describe('Doubao Work account routes', () => {
  it('renames without clearing health or quota, then replaces a Cookie under the same UUID and clears both', async () => {
    const credentialBackend = new MemoryBackend<DoubaoWorkCredentialDocument>()
    const poolBackend = new MemoryBackend<PoolData<DoubaoWorkPoolAccount>>()
    const store = new DoubaoWorkCredentialStore('/virtual/doubao-work/route-credentials.json', credentialBackend)
    const pool = new DoubaoWorkAccountPool({
      store,
      filePath: '/virtual/doubao-work/route-pool.json',
      backend: poolBackend,
    })
    const first = await store.add({ cookie: 'sessionid=synthetic-route-first; theme=light', alias: 'First' })
    const second = await store.add({ cookie: 'sessionid=synthetic-route-second', alias: 'Second' })
    await pool.ensureSynced()
    const routes: Array<{ kind: string; path: string; handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
    const ctx = {
      emit: vi.fn(),
      webServer: { register(route: typeof routes[number]) { routes.push(route); return () => undefined } },
    } as unknown as Context
    const accountsChanged = vi.fn()
    registerDoubaoWorkRoutes(ctx, {
      store, pool,
      settings: { read: async () => ({}) as never, update: async () => undefined },
      getStatus: async () => ({ providerId: 'doubao-work' }) as never,
      onAccountsChanged: accountsChanged,
    })
    expect(routes).toHaveLength(1)
    expect(routes[0]).toMatchObject({ kind: 'prefix', path: '/doubao-work/api' })
    const route = routes[0]!
    await pool.markCooldown(first.id, 60_000, 'synthetic route cooldown')
    await pool.markAuthFailed(first.id, 'synthetic expired Cookie')
    const quota = parseDoubaoWorkQuota({
      window_limit_section: { window_limit_groups: [{ window_limits: [
        { used_percent: 25, used_amount: 25, total_amount: 100 },
      ] }] },
    }, first.updatedAt)
    rememberDoubaoWorkQuota(first.id, quota, first.updatedAt)

    const renamed = routeExchange()
    await route.handler(routeRequest({
      url: '/doubao-work/api/accounts/action', method: 'POST',
      body: { action: 'rename', accountId: first.id, alias: 'Renamed account' },
    }), renamed.response)
    expect(renamed.captured.status).toBe(200)
    let summary = (await pool.poolStatus()).accounts.find(account => account.id === first.id)!
    expect(summary).toMatchObject({
      alias: 'Renamed account', cooldownReason: 'synthetic route cooldown',
      authStatus: 'expired', authFailedReason: 'synthetic expired Cookie',
    })
    expect(summary.cooldownUntil).toBeDefined()
    expect(getCachedDoubaoWorkQuota(first.id, first.updatedAt)).toBe(quota)

    const replacement = routeExchange()
    await route.handler(routeRequest({
      url: '/doubao-work/api/accounts/action', method: 'POST',
      body: { action: 'replace-cookie', accountId: first.id, cookie: 'sessionid=synthetic-route-rotated; theme=dark' },
    }), replacement.response)
    expect(replacement.captured.status).toBe(200)
    const replaced = await store.get(first.id)
    expect(replaced).toMatchObject({
      id: first.id, createdAt: first.createdAt, cookie: 'sessionid=synthetic-route-rotated; theme=dark',
    })
    expect((await store.list()).map(account => account.id)).toEqual([first.id, second.id])
    const mirrored = (await pool.read()).accounts.find(account => account.id === first.id)!
    expect(mirrored.credentials.cookie).toBe('sessionid=synthetic-route-rotated; theme=dark')
    summary = (await pool.poolStatus()).accounts.find(account => account.id === first.id)!
    expect(summary.authStatus).toBeUndefined()
    expect(summary.cooldownUntil).toBeUndefined()
    expect(summary.alias).toBe('Renamed account')
    expect(getCachedDoubaoWorkQuota(first.id, first.updatedAt)).toBeUndefined()

    await pool.markCooldown(first.id, 60_000, 'synthetic route cooldown')
    const cleared = routeExchange()
    await route.handler(routeRequest({
      url: '/doubao-work/api/accounts/action', method: 'POST',
      body: { action: 'clear-cooldown', accountId: first.id },
    }), cleared.response)
    expect(cleared.captured.status).toBe(200)
    const afterClear = (await pool.poolStatus()).accounts.find(account => account.id === first.id)!
    expect(afterClear.cooldownUntil).toBeUndefined()
    expect(afterClear.cooldownReason).toBeUndefined()

    rememberDoubaoWorkQuota(second.id, quota, first.updatedAt)
    const removal = routeExchange()
    await route.handler(routeRequest({
      url: '/doubao-work/api/accounts/action', method: 'POST',
      body: { action: 'remove', accountId: second.id },
    }), removal.response)
    expect(removal.captured.status).toBe(200)
    expect(await store.get(second.id)).toBeNull()
    expect(getCachedDoubaoWorkQuota(second.id, first.updatedAt)).toBeUndefined()
    expect((await pool.poolStatus()).accounts.map(account => account.id)).toEqual([first.id])
    expect(ctx.emit).toHaveBeenCalledTimes(4)
    expect(ctx.emit).toHaveBeenCalledWith('llm/adapters-updated')
    expect(accountsChanged).toHaveBeenCalledTimes(4)
  })

  afterEach(() => {
    clearDoubaoWorkQuotaCache()
  })
})

describe('Doubao Work host localisation', () => {
  it('switches host-visible errors, hints and model descriptions across zh, en and ru', () => {
    const runtime = new HostLocaleRuntime()
    installHostLocale(runtime)
    const flash = DOUBAO_WORK_FALLBACK_MODELS.find(model => model.id === 'deepseek-v4-1-flash')!
    runtime.set('en')
    expect(classifyDoubaoWorkFailure(401, {}).message).toContain('sign-in has expired')
    expect(describeDoubaoWorkModel(flash)).toContain('Text only')
    expect(flash.description).toContain('selectable 1M')
    expect(localizedProviderName('doubao-work', 'fallback')).toBe('Doubao Work (Cookie)')
    expect(doubaoWorkText('mapper.noVisibleOutput')).toContain('only reasoning')
    expect(doubaoWorkText('checkin.completeQueryRequired')).toContain('complete page control query')
    expect(doubaoWorkText('mapper.budget', { estimated: 1, available: 2, context: 3, output: 4 })).toContain('available')
    runtime.set('ru')
    expect(classifyDoubaoWorkFailure(401, {}).message).toContain('Вход')
    expect(describeDoubaoWorkModel(flash)).toContain('Только текст')
    expect(flash.description).toContain('выбираемым уровнем')
    expect(localizedProviderName('doubao-work', 'fallback')).toBe('Doubao Work (Cookie)')
    expect(doubaoWorkText('mapper.noVisibleOutput')).toContain('рассуждения')
    expect(doubaoWorkText('checkin.completeQueryRequired')).toContain('управляющий запрос')
    expect(doubaoWorkText('mapper.budget', { estimated: 1, available: 2, context: 3, output: 4 })).toContain('доступно')
    runtime.set('zh')
    expect(classifyDoubaoWorkFailure(401, {}).message).toContain('登录已失效')
    expect(describeDoubaoWorkModel(flash)).toContain('纯文本保守')
    expect(localizedProviderName('doubao-work', 'fallback')).toBe('豆包工作（Cookie）')
    expect(doubaoWorkText('mapper.noVisibleOutput')).toContain('只有思考')
    expect(doubaoWorkText('checkin.completeQueryRequired')).toContain('完整控制查询')
    expect(doubaoWorkText('mapper.budget', { estimated: 1, available: 2, context: 3, output: 4 })).toContain('可用')
  })
})
