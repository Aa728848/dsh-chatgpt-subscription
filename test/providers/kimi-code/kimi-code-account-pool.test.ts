import { afterEach, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  KimiCodeAccountPool,
  parseKimiCodePoolData,
} from '../../../src/host/providers/kimi-code/account-pool.ts'
import { KimiCodeAdapter } from '../../../src/host/providers/kimi-code/adapter.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  type KimiCodeCredentials,
} from '../../../src/host/providers/kimi-code/token-store.ts'
import {
  KimiCodeUnauthorizedError,
  ensureAccessToken,
  isRefreshTokenRejected,
  resetRefreshRejections,
  refreshAccessToken,
} from '../../../src/host/providers/kimi-code/oauth.ts'
import {
  clearCachedCatalog,
  clearCachedQuota,
  fetchAccountQuota,
  getCachedQuotaFor,
} from '../../../src/host/providers/kimi-code/client.ts'
import { registerKimiCodeRoutes } from '../../../src/host/providers/kimi-code/routes.ts'
import type { KimiCodeAccount } from '../../../src/shared/kimi-code-contracts.ts'

function tmp(prefix: string): string {
  return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}

/** Mirrors the platform backends: JSON on disk, and the parse hook on read. */
class PoolBackend {
  private data: unknown = null
  constructor(private readonly parse: (value: unknown) => unknown) {}
  async load() { return this.data === null ? null : this.parse(JSON.parse(JSON.stringify(this.data))) }
  async save(data: unknown) { this.data = JSON.parse(JSON.stringify(data)) }
  async clear() { this.data = null }
}

class CredentialBackend {
  private data: KimiCodeCredentials | null = null
  async load() { return this.data === null ? null : JSON.parse(JSON.stringify(this.data)) }
  async save(data: KimiCodeCredentials) { this.data = JSON.parse(JSON.stringify(data)) }
  async clear() { this.data = null }
}

const CATALOG = [{ id: 'k3', name: 'K3', contextWindow: 262_144 }]

function credential(n: number, overrides: Partial<KimiCodeCredentials> = {}): KimiCodeCredentials {
  return {
    accessToken: `at-${n}`,
    refreshToken: `rt-${n}`,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    expiresIn: 86_400,
    userId: `user-${n}`,
    email: `user${n}@example.com`,
    nickname: `Kimi ${n}`,
    planName: 'GOAT',
    region: 'mainland-cn',
    oauthHost: 'https://auth.kimi.com',
    baseUrl: 'https://api.kimi.com/coding',
    ...overrides,
  }
}

function harness(options: { mirror?: KimiCodeCredentials | null } = {}) {
  const mirrorBackend = new CredentialBackend()
  if (options.mirror) void mirrorBackend.save(options.mirror)
  const mirror = new FileCredentialStore(tmp('kc-mirror'), mirrorBackend as never)
  const poolBackend = new PoolBackend(parseKimiCodePoolData)
  const pool = new KimiCodeAccountPool({ store: mirror, backend: poolBackend as never })
  return { pool, mirror, mirrorBackend, poolBackend }
}

/**
 * What the pool document itself says about cooldown, read off the stored data
 * rather than off `listAccounts()`.
 *
 * The point of the overload tests is that nothing was WRITTEN, so the assertion
 * has to look at the persisted document. `listAccounts()` projects accounts for
 * the settings card and could in principle answer from a projection; this reads
 * the stored rows directly, so a cooldown that was written and then hidden would
 * still fail the test.
 */
function poolBackendDocument(data: { accounts: Array<{ cooldownUntil?: number; cooldownReason?: string }> }): {
  cooldownUntil: number[]
  cooldownReasons: string[]
} {
  return {
    cooldownUntil: data.accounts.flatMap((account) => (account.cooldownUntil === undefined ? [] : [account.cooldownUntil])),
    cooldownReasons: data.accounts.flatMap((account) => (account.cooldownReason === undefined ? [] : [account.cooldownReason])),
  }
}

function sseResponse(frames: unknown[]): Response {
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function modelSettingsStore() {
  const store = new FileModelSettingsStore(tmp('kc-models'))
  vi.spyOn(store, 'read').mockResolvedValue({
    enabled: true,
    enabledModelIds: ['k3'],
    catalogModels: [],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    autoCompactAfterTasks: false,
  })
  return store
}

async function collect(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) { /* drain */ }
}

afterEach(() => {
  clearCachedCatalog()
  clearCachedQuota()
  resetRefreshRejections()
  vi.restoreAllMocks()
})

describe('KimiCodeAccountPool', () => {

  it('exposes account ids and regions for routing without leaking any credential', async () => {
    const { pool } = harness()
    await pool.addAccount(credential(1), '账号1')
    await pool.addAccount(credential(2), '账号2')

    const scopes = await pool.accountScopes()
    expect(scopes.map((scope) => scope.region)).toEqual(['mainland-cn', 'mainland-cn'])
    expect(scopes).toHaveLength(2)
    // The projection is deliberately two fields wide: tokens must never travel
    // out of the pool, not even to a caller inside this process.
    for (const scope of scopes) {
      expect(Object.keys(scope).sort()).toEqual(['id', 'region'])
    }
    expect(JSON.stringify(scopes)).not.toContain('at-1')
    expect(JSON.stringify(scopes)).not.toContain('rt-1')
  })

  it('projects the pre-pool credential as the primary account without writing', async () => {
    const { pool, poolBackend } = harness({ mirror: credential(1) })
    const save = vi.spyOn(poolBackend, 'save')

    const data = await pool.read()
    expect(data.accounts).toHaveLength(1)
    expect(data.accounts[0]!.id).toBe('acc_primary')
    expect(data.activeAccountId).toBe('acc_primary')
    expect(save).not.toHaveBeenCalled()
    expect((await pool.listAccounts())[0]).toMatchObject({
      email: 'user1@example.com',
      nickname: 'Kimi 1',
      planName: 'GOAT',
      planLabel: 'GOAT',
      region: 'mainland-cn',
      isPrimary: true,
    })
  })

  it('dedupes by identity rather than by the rotating refresh token', async () => {
    const { pool } = harness()
    const first = await pool.addAccount(credential(1))
    const second = await pool.addAccount(credential(2))
    expect(first.isPrimary).toBe(true)
    expect(second.isPrimary).toBe(false)

    // The same account signing in again has a new refresh token and keeps its slot.
    const again = await pool.addAccount(credential(1, { refreshToken: 'rt-1-rotated', accessToken: 'at-1-new' }))
    expect(again.id).toBe(first.id)
    expect(again.credentials.refreshToken).toBe('rt-1-rotated')
    expect(await pool.listAccounts()).toHaveLength(2)
  })

  it('refreshes an expiring token in place and keeps the account own region and hosts', async () => {
    const { pool, mirror } = harness()
    const global = await pool.addAccount(credential(1, {
      expiresAt: Date.now() + 1_000,
      region: 'global',
      oauthHost: 'https://auth.moonshot.ai',
      baseUrl: 'https://api.moonshot.ai/coding',
    }))

    const tokenFetch = vi.fn(async () => Response.json({
      access_token: 'at-refreshed',
      refresh_token: 'rt-refreshed',
      expires_in: 3600,
      token_type: 'Bearer',
    }))
    const { credentials } = await pool.getEffectiveCredential(undefined, tokenFetch as unknown as typeof fetch)

    expect(tokenFetch).toHaveBeenCalledTimes(1)
    expect(credentials.accessToken).toBe('at-refreshed')
    expect(credentials.refreshToken).toBe('rt-refreshed')
    expect(credentials.region).toBe('global')
    expect(credentials.oauthHost).toBe('https://auth.moonshot.ai')
    expect(credentials.baseUrl).toBe('https://api.moonshot.ai/coding')
    const stored = (await pool.read()).accounts.find((entry) => entry.id === global.id)!
    expect(stored.credentials.accessToken).toBe('at-refreshed')
    // The primary mirror follows the refreshed credential.
    expect((await mirror.read())?.refreshToken).toBe('rt-refreshed')
  })

  it('takes an account whose refresh token was rejected out of the rotation', async () => {
    const { pool } = harness()
    const rejected = await pool.addAccount(credential(1, { refreshToken: 'rt-dead' }))
    const healthy = await pool.addAccount(credential(2))
    await pool.setPrimary(rejected.id)

    // The token layer is what records the rejection, exactly as a refresh would.
    const deadStore = new FileCredentialStore(tmp('kc-dead'), new CredentialBackend() as never)
    await deadStore.write(credential(1, { refreshToken: 'rt-dead' }))
    await ensureAccessToken(deadStore, {
      fetchFn: (async () => Response.json({ error: 'invalid_grant' }, { status: 400 })) as unknown as typeof fetch,
      force: true,
    }).catch(() => undefined)
    expect(isRefreshTokenRejected('rt-dead')).toBe(true)

    const effective = await pool.getEffectiveCredential()
    expect(effective.account.id).toBe(healthy.id)
    // The account is still listed: signing in again is what restores it.
    expect(await pool.listAccounts()).toHaveLength(2)
    expect((await pool.listAccounts()).find((entry) => entry.id === rejected.id)).toBeDefined()
  })

  it('rotates over accounts of different regions and honours the strategy', async () => {
    const { pool } = harness()
    const mainland = await pool.addAccount(credential(1, { region: 'mainland-cn' }))
    const global = await pool.addAccount(credential(2, { region: 'global' }))
    await pool.setPrimary(mainland.id)

    const first = await pool.getEffectiveCredential()
    expect(first.account.id).toBe(mainland.id)
    expect(first.credentials.region).toBe('mainland-cn')

    await pool.markCooldown(mainland.id, 600_000, 'Kimi Code 429')
    const second = await pool.getEffectiveCredential()
    expect(second.account.id).toBe(global.id)
    expect(second.credentials.region).toBe('global')

    await pool.clearCooldown(mainland.id)
    await pool.setStrategy('round-robin')
    expect((await pool.getEffectiveCredential()).account.id).toBe(mainland.id)

    await pool.markCooldown(mainland.id, 600_000, 'Kimi Code 429')
    await pool.markCooldown(global.id, 600_000, 'Kimi Code 429')
    await expect(pool.getEffectiveCredential()).rejects.toMatchObject({ code: 'RATE_LIMIT' })
  })

  it('renews an account credential on demand and mirrors it into the single store', async () => {
    // The settings card asks for a credential by account id, outside any model
    // request. It used to be handed the stored value, so an access token that
    // expired between requests made the card report a 401.
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    const account = await pool.addAccount(credential(1, { expiresAt: Date.now() + 1_000 }))

    const tokenFetch = vi.fn(async () => Response.json({
      access_token: 'at-renewed',
      refresh_token: 'rt-renewed',
      expires_in: 15 * 60,
      token_type: 'Bearer',
    }))
    const renewed = await pool.getFreshCredential(account.id, tokenFetch as unknown as typeof fetch)

    expect(tokenFetch).toHaveBeenCalledTimes(1)
    expect(renewed.accessToken).toBe('at-renewed')
    // The rotated pair is persisted, and the primary mirror follows it.
    expect((await pool.read()).accounts[0]!.credentials.refreshToken).toBe('rt-renewed')
    expect((await mirror.read())?.refreshToken).toBe('rt-renewed')
  })

  it('forces a renewal even when the stored token still looks unexpired', async () => {
    // A 401 from the service is the only evidence that a live-looking token was
    // revoked, so the renewal behind it cannot be gated on the local clock.
    const { pool } = harness()
    const account = await pool.addAccount(credential(1, { expiresAt: Date.now() + 3_600_000 }))

    const tokenFetch = vi.fn(async () => Response.json({
      access_token: 'at-forced',
      refresh_token: 'rt-forced',
      expires_in: 3_600,
      token_type: 'Bearer',
    }))
    const renewed = await pool.renewCredential(account.id, tokenFetch as unknown as typeof fetch)
    expect(renewed.accessToken).toBe('at-forced')
    expect(tokenFetch).toHaveBeenCalledTimes(1)
  })

  it('marks an account whose forced renewal is refused', async () => {
    const { pool } = harness()
    const account = await pool.addAccount(credential(1, { expiresAt: Date.now() + 1_000 }))
    const tokenFetch = vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }))

    await expect(pool.renewCredential(account.id, tokenFetch as unknown as typeof fetch))
      .rejects.toBeInstanceOf(KimiCodeUnauthorizedError)

    const marked = (await pool.listAccounts()).find((entry) => entry.id === account.id)
    expect(marked?.authStatus).toBe('expired')
  })

  it('reports a signed-out pool with the wording the route used before the pool', async () => {
    const { pool } = harness()
    await expect(pool.getEffectiveCredential()).rejects.toThrow(/Not signed in to Kimi Code/)
  })

  it('never serves one account the quota snapshot of another', async () => {
    const source = new FileCredentialStore(tmp('kc-quota'), new CredentialBackend() as never)
    const fetchMock = vi.fn(async () => Response.json({}))
    await fetchAccountQuota(source, {
      fetchFn: fetchMock as unknown as typeof fetch,
      credentials: credential(1),
      accountId: 'acc_a',
      force: true,
    }).catch(() => undefined)
    expect(getCachedQuotaFor('acc_a')).not.toBeNull()
    expect(getCachedQuotaFor('acc_b')).toBeNull()
    clearCachedQuota()
    expect(getCachedQuotaFor('acc_a')).toBeNull()
  })
})

describe('Kimi Code pool routes', () => {
  it('reports the pool and drives the account actions', async () => {
    const { pool, mirror } = harness()
    const store = new FileCredentialStore(tmp('kc-route'), new CredentialBackend() as never)
    const modelSettings = modelSettingsStore()
    await pool.addAccount(credential(1))
    const second = await pool.addAccount(credential(2))

    const routes: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
    const ctx = { webServer: { register(route: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) { routes.push(route); return () => undefined } } } as unknown as Context
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => Response.json({ data: [] })) as typeof fetch
    try {
      registerKimiCodeRoutes(ctx, store, modelSettings, undefined, {}, pool)
      const handler = routes[0]!.handler

      const status = fakeExchange()
      await handler(fakeRequest({ url: '/kimi-code/api/status' }), status.response)
      const value = (status.captured.body as { value: { accounts: unknown[]; rotationStrategy: string } }).value
      expect(value.accounts).toHaveLength(2)
      expect(value.rotationStrategy).toBe('sequential')

      const promote = fakeExchange()
      await handler(fakeRequest({ url: '/kimi-code/api/accounts', method: 'POST', body: { action: 'set-primary', accountId: second.id } }), promote.response)
      expect(promote.captured.status).toBe(200)
      expect((promote.captured.body as { value: { activeAccountId?: string } }).value.activeAccountId).toBe(second.id)

      const strategy = fakeExchange()
      await handler(fakeRequest({ url: '/kimi-code/api/accounts', method: 'POST', body: { action: 'strategy', strategy: 'round-robin' } }), strategy.response)
      expect((strategy.captured.body as { value: { rotationStrategy: string } }).value.rotationStrategy).toBe('round-robin')

      const relogin = fakeExchange()
      await handler(fakeRequest({ url: '/kimi-code/api/accounts', method: 'POST', body: { action: 'relogin', accountId: second.id } }), relogin.response)
      expect(relogin.captured.status).toBe(200)

      const crossOrigin = fakeExchange()
      await handler(fakeRequest({ url: '/kimi-code/api/accounts', method: 'POST', headers: { origin: 'https://evil.example' }, body: { action: 'delete', accountId: second.id } }), crossOrigin.response)
      expect(crossOrigin.captured.status).toBe(403)

      const signOutOne = fakeExchange()
      await handler(fakeRequest({ url: '/kimi-code/api/logout', method: 'POST', body: { accountId: second.id } }), signOutOne.response)
      expect((signOutOne.captured.body as { value: { accounts: unknown[] } }).value.accounts).toHaveLength(1)

      const signOutAll = fakeExchange()
      await handler(fakeRequest({ url: '/kimi-code/api/logout', method: 'POST', body: {} }), signOutAll.response)
      expect((signOutAll.captured.body as { value: { accounts: unknown[] } }).value.accounts).toHaveLength(0)
      expect(await mirror.read()).toBeNull()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('refreshes the pooled credential before the card asks the service for usage', async () => {
    // The credential below is still "valid" locally, so only the refresh proves
    // the card is not presenting the stored access token as-is. That is the bug
    // that made a 15-minute-old token look like a rejected account.
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1, { expiresAt: Date.now() + 1_000 }))
    await pool.addAccount(credential(1, { expiresAt: Date.now() + 1_000 }))
    const store = new FileCredentialStore(tmp('kc-route-refresh'), new CredentialBackend() as never)
    const modelSettings = modelSettingsStore()

    const authorizations: string[] = []
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/oauth/') || String(url).includes('auth.kimi.com')) {
        return Response.json({
          access_token: 'at-renewed',
          refresh_token: 'rt-renewed',
          expires_in: 900,
          token_type: 'Bearer',
        })
      }
      authorizations.push((init?.headers as Record<string, string>).authorization)
      if (String(url).includes('/usages')) return Response.json({ usages: {} })
      return Response.json({ data: [] })
    })

    const routes: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
    const ctx = { webServer: { register(route: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) { routes.push(route); return () => undefined } } } as unknown as Context
    registerKimiCodeRoutes(ctx, store, modelSettings, undefined, { fetchFn: fetchImpl as unknown as typeof fetch }, pool)

    const { response, captured } = fakeExchange()
    await routes[0]!.handler(fakeRequest({ url: '/kimi-code/api/status' }), response)

    expect(captured.status).toBe(200)
    // Every service call the card made carried the renewed token, not the one
    // the pool happened to have stored.
    expect(authorizations.length).toBeGreaterThan(0)
    expect(new Set(authorizations)).toEqual(new Set(['Bearer at-renewed']))
    // And the rotated pair was written back into the pool and its mirror.
    expect((await pool.read()).accounts[0]!.credentials.refreshToken).toBe('rt-renewed')
    expect((await mirror.read())?.refreshToken).toBe('rt-renewed')
  })
})

describe('KimiCodeAdapter account rotation', () => {
  it('keeps ordinary 429 back-pressure on the same account even when another is available', async () => {
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    const second = await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()

    const authorizations: string[] = []
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      authorizations.push(headers.authorization)
      if (headers.authorization === 'Bearer at-1') {
        return new Response(JSON.stringify({ error: { message: 'too many requests' } }), { status: 429, headers: { 'retry-after': '90' } })
      }
      return sseResponse([
        { choices: [{ delta: { content: 'served by the second account' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        '[DONE]',
      ])
    })
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    await expect(collect(adapter.stream({
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions))).rejects.toMatchObject({ code: 'RATE_LIMIT' })

    expect(authorizations).toEqual(['Bearer at-1'])
    const other = (await pool.listAccounts()).find((entry) => entry.id !== second.id)
    expect(other?.cooldownUntil).toBeUndefined()
    expect(poolBackendDocument(await pool.read())).toEqual({ cooldownUntil: [], cooldownReasons: [] })
  })

  it('cools a spent usage window down and serves the request from the next account', async () => {
    // The service reports a spent window as a 403: not a dead credential and not
    // a retryable signal, so only the rotation state can carry the verdict.
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    const second = await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()

    const authorizations: string[] = []
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      authorizations.push(headers.authorization)
      if (headers.authorization === 'Bearer at-1') {
        return new Response(JSON.stringify({
          error: { message: "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends." },
        }), { status: 403 })
      }
      return sseResponse([
        { choices: [{ delta: { content: 'served by the second account' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        '[DONE]',
      ])
    })
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    const assembled = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions)) assembled.push(chunk)

    expect(authorizations).toEqual(['Bearer at-1', 'Bearer at-2'])
    expect(assembled.blocks()).toEqual([{ type: 'text', text: 'served by the second account' }])
    const accounts = await pool.listAccounts()
    const spent = accounts.find((entry) => entry.id !== second.id)
    // The window's length, not the 15 minutes a 429 gets.
    expect(spent?.cooldownUntil).toBeGreaterThan(Date.now() + 4 * 60 * 60 * 1000)
    // And only that account: the one that answered stays eligible.
    expect(accounts.find((entry) => entry.id === second.id)?.cooldownUntil).toBeUndefined()
  })

  it('stops probing the spent window on the turns after it', async () => {
    // Before the cooldown was recorded, sequential rotation put the exhausted
    // account first again on every single turn, so one spent window took a
    // healthy account offline for its whole length.
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()

    const authorizations: string[] = []
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      authorizations.push(headers.authorization)
      if (headers.authorization === 'Bearer at-1') {
        return new Response(JSON.stringify({
          error: { message: "You've reached your 5-hour usage limit." },
        }), { status: 403 })
      }
      return sseResponse([
        { choices: [{ delta: { content: 'ok' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        '[DONE]',
      ])
    })
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    const turn = {
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions

    await collect(adapter.stream(turn))
    await collect(adapter.stream(turn))

    // The 403 is paid exactly once, by the turn that discovered the window.
    expect(authorizations).toEqual(['Bearer at-1', 'Bearer at-2', 'Bearer at-2'])
  })

  it('cools a spent window down exactly until the reset the service states', async () => {
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    const second = await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()
    const resetsAt = Date.now() + 90 * 60 * 1000

    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      if (headers.authorization === 'Bearer at-1') {
        return new Response(JSON.stringify({
          error: { message: "You've reached your 5-hour usage limit.", reset_at: Math.floor(resetsAt / 1000) },
        }), { status: 403 })
      }
      return sseResponse([
        { choices: [{ delta: { content: 'ok' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        '[DONE]',
      ])
    })
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    await collect(adapter.stream({
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions))

    const spent = (await pool.listAccounts()).find((entry) => entry.id !== second.id)
    expect(Math.abs((spent?.cooldownUntil ?? 0) - resetsAt)).toBeLessThan(3_000)
  })

  it('treats a plan-entitlement 403 as a request failure and cools nothing down', async () => {
    // Every account of one plan is refused the same model, so rotating would
    // spend the whole pool to learn the same refusal from each of them.
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()

    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'Your current subscription does not have access to this model.' } }),
      { status: 403 },
    ))
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    await expect(collect(adapter.stream({
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions))).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    for (const account of await pool.listAccounts()) {
      expect(account.cooldownUntil).toBeUndefined()
    }
  })

  it('treats a plan-scoped 429 as a request failure and cools nothing down', async () => {
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()

    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'Your current plan does not have access to this model.' } }),
      { status: 429 },
    ))
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    await expect(collect(adapter.stream({
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions))).rejects.toMatchObject({ code: 'RATE_LIMIT' })

    // One attempt only: rotating could not change a plan-scoped refusal, and
    // cooling accounts down after it would take the pool offline.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    for (const account of await pool.listAccounts()) {
      expect(account.cooldownUntil).toBeUndefined()
    }
  })

  it('keeps an account in rotation after an overloaded 429 and really re-sends the request', async () => {
    // The regression this locks: a 429 whose body names the ENGINE, not the
    // account. Read as back-pressure it cooled the only account for 15 minutes,
    // and every harness retry was then refused by isEligible before a single
    // byte went out — three backoffs (3.2s, 6.1s, pure local time) against a
    // signed-in account with a healthy quota.
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()

    const authorizations: string[] = []
    let overloaded = true
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      authorizations.push(headers.authorization)
      if (overloaded) {
        return new Response(
          JSON.stringify({ error: { message: 'The engine is currently overloaded, please try again later.' } }),
          { status: 429 },
        )
      }
      return sseResponse([
        { choices: [{ delta: { content: 'answered after the overload' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        '[DONE]',
      ])
    })
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    const turn = {
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions

    // Still retryable, so the harness keeps its backoff — but nothing about the
    // account changed, which is the whole point.
    await expect(collect(adapter.stream(turn))).rejects.toMatchObject({ code: 'SERVER' })

    // The load-bearing assertions: not "the classification field says overload"
    // but "the pool document was never written and the account is still there".
    expect(poolBackendDocument(await pool.read())).toEqual({ cooldownUntil: [], cooldownReasons: [] })
    expect((await pool.listAccounts()).every((account) => account.cooldownUntil === undefined)).toBe(true)

    // One attempt, not two: an overload is shared by every account behind the
    // endpoint, so rotating would only spend the second one to learn the same
    // answer. Neither account is written off.
    expect(authorizations).toEqual(['Bearer at-1'])
    expect(poolBackendDocument(await pool.read())).toEqual({ cooldownUntil: [], cooldownReasons: [] })

    // And the turn after it is served, on the same account, with a request that
    // actually left the process — the step that used to be blocked locally.
    overloaded = false
    const assembled = new BlockAssembler()
    for await (const chunk of adapter.stream(turn)) assembled.push(chunk)

    expect(assembled.blocks()).toEqual([{ type: 'text', text: 'answered after the overload' }])
    expect(authorizations).toEqual(['Bearer at-1', 'Bearer at-1'])
    expect((await pool.listAccounts()).every((account) => account.cooldownUntil === undefined)).toBe(true)
  })

  it('applies the same rule to an in-band overload as to a 429 overload', async () => {
    // Same signal, different delivery: the failure arrives inside a 200 stream
    // instead of as a status. Before this rule existed the two deliveries could
    // disagree about the same words, and the in-band one is what a live turn
    // actually goes through.
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()

    // The Anthropic wire authenticates with x-api-key rather than a bearer
    // header, so the account is identified by that instead.
    const tokens: string[] = []
    let overloaded = true
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      tokens.push(headers['x-api-key'])
      if (overloaded) {
        return sseResponse([
          { type: 'message_start', message: { usage: { input_tokens: 1 } } },
          {
            type: 'error',
            error: {
              type: 'rate_limit_error',
              message: 'The engine is currently overloaded, please try again later.',
            },
          },
        ])
      }
      return sseResponse([
        { type: 'message_start', message: { usage: { input_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answered after the in-band overload' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_stop' },
      ])
    })
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      // The Anthropic wire, which reports a failure as an event and maps
      // rate_limit_error onto a synthesized 429 — the arm that has to consult
      // the classification rather than the status.
      loadCatalog: async () => [{ id: 'k3', name: 'K3', contextWindow: 262_144, protocol: 'anthropic' }],
    }, pool)

    const turn = {
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions

    await expect(collect(adapter.stream(turn))).rejects.toMatchObject({ code: 'SERVER' })
    expect(poolBackendDocument(await pool.read())).toEqual({ cooldownUntil: [], cooldownReasons: [] })
    expect(tokens).toEqual(['at-1'])

    overloaded = false
    const assembled = new BlockAssembler()
    for await (const chunk of adapter.stream(turn)) assembled.push(chunk)

    expect(assembled.blocks()).toEqual([{ type: 'text', text: 'answered after the in-band overload' }])
    expect(tokens).toEqual(['at-1', 'at-1'])
    expect((await pool.listAccounts()).every((account) => account.cooldownUntil === undefined)).toBe(true)
  })

  it('does not cool or rotate on generic back-pressure without account-owned evidence', async () => {
    // A shared 429 says nothing about which account is at fault. The harness may
    // retry it with backoff, but this attempt must neither cool nor switch.
    const { pool, mirror, mirrorBackend } = harness()
    await mirrorBackend.save(credential(1))
    const second = await pool.addAccount(credential(2))
    const modelSettings = modelSettingsStore()

    const authorizations: string[] = []
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      authorizations.push(headers.authorization)
      if (headers.authorization === 'Bearer at-1') {
        return new Response(JSON.stringify({ error: { message: 'too many requests' } }), { status: 429, headers: { 'retry-after': '90' } })
      }
      return sseResponse([
        { choices: [{ delta: { content: 'served by the second account' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        '[DONE]',
      ])
    })
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: fetchMock as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    await expect(collect(adapter.stream({
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions))).rejects.toMatchObject({ code: 'RATE_LIMIT' })

    expect(authorizations).toEqual(['Bearer at-1'])
    const other = (await pool.listAccounts()).find((entry) => entry.id !== second.id)
    expect(other?.cooldownUntil).toBeUndefined()
    expect(poolBackendDocument(await pool.read())).toEqual({ cooldownUntil: [], cooldownReasons: [] })
  })

  it('stops routing to an account whose refresh was rejected and uses the other one', async () => {
    const { pool, mirror } = harness()
    const dead = await pool.addAccount(credential(1, { expiresAt: Date.now() + 1_000, refreshToken: 'rt-dead' }))
    await pool.addAccount(credential(2))
    await pool.setPrimary(dead.id)
    const modelSettings = modelSettingsStore()

    const tokenFetch = vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }))
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      if (headers.authorization === 'Bearer at-2') {
        return sseResponse([
          { choices: [{ delta: { content: 'from the healthy account' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
          '[DONE]',
        ])
      }
      return new Response('unexpected', { status: 500 })
    })
    // A pool's refresh goes through the adapter's fetch, which routes the token
    // endpoint to the OAuth mock.
    const adapter = new KimiCodeAdapter(mirror, modelSettings, undefined, {
      fetchFn: (async (url: unknown, init?: RequestInit) => (
        String(url).includes('/oauth/') || String(url).includes('auth.kimi.com')
          ? tokenFetch()
          : fetchMock(url, init)
      )) as unknown as typeof fetch,
      loadCatalog: async () => CATALOG,
    }, pool)

    const assembled = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: 'kimi-code',
      model: 'k3',
      messages: [{ role: 'user', content: 'hi' } as never],
    } as unknown as GenerateOptions)) assembled.push(chunk)

    expect(assembled.blocks()).toEqual([{ type: 'text', text: 'from the healthy account' }])
    // A rejected refresh marks the account rather than deleting it.
    const marked = (await pool.listAccounts()).find((entry) => entry.id === dead.id)
    expect(marked).toBeDefined()
  })
})

interface FakeResponse { status: number; body: unknown }

function fakeExchange(): { response: ServerResponse; captured: FakeResponse } {
  const captured: FakeResponse = { status: 0, body: undefined }
  const response = {
    writeHead(status: number) { captured.status = status },
    end(raw?: string) { captured.body = raw === undefined ? undefined : JSON.parse(raw) },
  } as unknown as ServerResponse
  return { response, captured }
}

function fakeRequest(input: { url: string; method?: string; headers?: Record<string, string>; body?: unknown }): IncomingMessage {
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
      if (input.body !== undefined) listeners.get('data')?.forEach((listener) => listener(Buffer.from(JSON.stringify(input.body))))
      listeners.get('end')?.forEach((listener) => listener())
    })
  }
  return request
}

/**
 * The card's title is the row's alias, and sign-in can only mint that alias
 * from what the token carries. A phone-signed-in account carries no address at
 * all, which is exactly the row that read `账号 N` forever: the nickname lives
 * on `/me`, only the quota read asks, and nothing used to carry the answer back
 * to the row. These pin the seam that does.
 */
describe('KimiCodeAccountPool learning the profile', () => {

  function profile(overrides: Partial<KimiCodeAccount> = {}): KimiCodeAccount {
    return {
      userId: 'user-1',
      nickname: '月光',
      email: 'moon@example.com',
      planName: 'Allegretto',
      planLevel: null,
      region: 'mainland-cn',
      authenticatedAt: null,
      ...overrides,
    }
  }

  it('titles a placeholder row with the nickname the profile reported', async () => {
    const { pool } = harness()
    // No address and no name: what a phone sign-in leaves on the credential.
    const added = await pool.addAccount(credential(1, { email: undefined, nickname: undefined }))
    expect(added.alias).toBe('账号 1')

    await pool.learnAccount(added.id, profile())

    const row = (await pool.listAccounts())[0]!
    expect(row.alias).toBe('月光')
    expect(row.nickname).toBe('月光')
    expect(row.email).toBe('moon@example.com')
    expect(row.planLabel).toBe('Allegretto')
  })

  it('leaves a name the user chose alone', async () => {
    const { pool } = harness()
    const added = await pool.addAccount(credential(1, { email: undefined, nickname: undefined }))
    await pool.setAlias(added.id, '我的小号')

    await pool.learnAccount(added.id, profile())

    const row = (await pool.listAccounts())[0]!
    expect(row.alias).toBe('我的小号')
    // The facts are still learned; only the title is the user's.
    expect(row.nickname).toBe('月光')
  })

  it('keeps the learned name on the credential so signing in again keeps it', async () => {
    const { pool } = harness()
    const added = await pool.addAccount(credential(1, { email: undefined, nickname: undefined }))
    await pool.learnAccount(added.id, profile())

    // The same account signs in again with a fresh pair that names nobody; the
    // alias is minted from the credential, so the stored name is what survives.
    const again = await pool.addAccount(credential(1, { email: undefined, nickname: undefined }))
    expect(again.id).toBe(added.id)
    expect(again.alias).toBe('月光')
  })

  it('takes a name a later sign-in does bring', async () => {
    const { pool } = harness()
    const added = await pool.addAccount(credential(1, { email: undefined, nickname: undefined }))
    expect(added.alias).toBe('账号 1')

    // This time the token carries an address: a minted name beats a placeholder.
    const again = await pool.addAccount(credential(1, { nickname: undefined }))
    expect(again.alias).toBe('user1@example.com')
  })

  it('keeps an address the row already showed rather than inventing a name', async () => {
    const { pool } = harness()
    const added = await pool.addAccount(credential(1, { nickname: undefined }))
    expect(added.alias).toBe('user1@example.com')

    await pool.learnAccount(added.id, profile({ nickname: null }))

    expect((await pool.listAccounts())[0]!.alias).toBe('user1@example.com')
  })
})
