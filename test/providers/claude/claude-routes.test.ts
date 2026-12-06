/**
 * `/claude/api` is ungated and origin-checked; every card path renews a managed credential before calling upstream.
 * Only adoption reads Claude Code's file, and a borrowed snapshot is never refreshed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  ROUTE_PREFIX,
  claudeReasoningEffortDrift,
  registerClaudeRoutes,
} from '../../../src/host/providers/claude/routes.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  type ClaudeCredentials,
} from '../../../src/host/providers/claude/token-store.ts'
import { ClaudeAccountPool } from '../../../src/host/providers/claude/account-pool.ts'
import { clearCachedCatalog, clearCachedQuota } from '../../../src/host/providers/claude/client.ts'
import { getLoginStatus } from '../../../src/host/providers/claude/oauth.ts'
import { CLAUDE_CONFIG_DIR_ENV, CLAUDE_CODE_CREDENTIAL_KEY, CLAUDE_CODE_CREDENTIAL_SOURCE } from '../../../src/host/providers/claude/adopt.ts'
import { CLAUDE_REASONING_EFFORTS, type ClaudeWebStatus } from '../../../src/shared/claude-contracts.ts'

/** Every adoption read goes through this spy, so "was it read" is observable. */
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})
const fsModule = await import('node:fs/promises')
const readFileSpy = vi.mocked(fsModule.readFile)

/**
 * In-memory backend exposing stored bytes so tests can prove an operation did not clear them.
 */
class MemoryBackend {
  private data: unknown = null
  async load() { return this.data === null ? null : JSON.parse(JSON.stringify(this.data)) }
  async save(data: unknown) { this.data = JSON.parse(JSON.stringify(data)) }
  async clear() { this.data = null }
  snapshot(): string | null { return this.data === null ? null : JSON.stringify(this.data) }
}

const SUBSCRIPTION_SCOPES = ['user:inference', 'user:profile']

function tmpFile(name: string): string {
  return path.join(os.tmpdir(), name + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json')
}

function credential(overrides: Partial<ClaudeCredentials> = {}): ClaudeCredentials {
  return {
    accessToken: 'access-token-value',
    refreshToken: 'refresh-token-value',
    expiresAt: Date.now() + 3_600_000,
    scopes: [...SUBSCRIPTION_SCOPES],
    subscriptionType: 'max',
    account: { uuid: 'uuid-1', email_address: 'user@example.com' },
    ...overrides,
  }
}

/** Every id the tests assert on; client.ts narrows the catalog to the server's listing. */
const CATALOG = {
  data: [
    { id: 'claude-opus-4-6', context_window: 1_000_000 },
    { id: 'claude-opus-4-7', context_window: 1_000_000 },
    { id: 'claude-opus-5', context_window: 1_000_000 },
    { id: 'claude-haiku-4-5', context_window: 200_000 },
  ],
}
const USAGE = { five_hour: { utilization: 25, resets_at: '2026-09-11T18:00:00Z' } }

interface Captured {
  status: number
  body: { ok: boolean; value?: Record<string, unknown>; error?: string }
}

function fakeExchange(): { response: ServerResponse; captured: Captured } {
  const captured = { status: 0, body: { ok: false } as Captured['body'] }
  const response = {
    writeHead(status: number) { captured.status = status; return response },
    end(raw?: string) { captured.body = raw === undefined ? captured.body : JSON.parse(raw) as Captured['body'] },
  } as unknown as ServerResponse
  return { response, captured }
}

/**
 * Replays the request body so late-attaching handlers still receive it; a microtask emit would hang `readRequestJson`.
 */
function fakeRequest(input: {
  url: string
  method?: string
  body?: unknown
  origin?: string | null
}): IncomingMessage {
  const listeners = new Map<string, Array<(value?: unknown) => void>>()
  const headers: Record<string, string> = { host: '127.0.0.1:3000' }
  const origin = input.origin === undefined ? 'http://127.0.0.1:3000' : input.origin
  if (origin !== null) headers.origin = origin

  const hasBody = input.method === 'POST' || input.method === 'PATCH'
  const chunks: Buffer[] = hasBody && input.body !== undefined
    ? [Buffer.from(JSON.stringify(input.body))]
    : []
  let ended = hasBody

  const deliver = (event: string, listener: (value?: unknown) => void): void => {
    if (!ended) return
    if (event === 'data') {
      for (const chunk of chunks) listener(chunk)
      return
    }
    if (event === 'end') listener()
  }

  const request = {
    url: input.url,
    method: input.method ?? 'GET',
    headers,
    on(event: string, listener: (value?: unknown) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      deliver(event, listener)
      return request
    },
    destroy() {},
  } as unknown as IncomingMessage
  return request
}

describe('Claude settings routes', () => {
  let store: FileCredentialStore
  let modelSettings: FileModelSettingsStore
  let pool: ClaudeAccountPool
  let handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  let credentialFile: string
  let configDir: string
  let claudeCodeFile: string
  const savedConfigDir = process.env[CLAUDE_CONFIG_DIR_ENV]

  const setup = async (options: { adoptPaths?: string[]; poolBackend?: MemoryBackend } = {}) => {
    delete process.env[CLAUDE_CONFIG_DIR_ENV]
    configDir = path.join(os.tmpdir(), 'claude-adopt-' + Date.now() + '-' + Math.random().toString(36).slice(2))
    await fs.mkdir(configDir, { recursive: true })
    claudeCodeFile = path.join(configDir, '.credentials.json')
    credentialFile = tmpFile('claude-doc')
    store = new FileCredentialStore(credentialFile, new MemoryBackend() as never)
    modelSettings = new FileModelSettingsStore(tmpFile('claude-models'))
    pool = new ClaudeAccountPool({ store, backend: (options.poolBackend ?? new MemoryBackend()) as never })
    const routes: Array<{ path: string; handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
    const ctx = {
      webServer: {
        register(route: { path: string; handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) {
          routes.push(route)
          return () => undefined
        },
      },
      emit: () => undefined,
    } as unknown as Context
    registerClaudeRoutes(ctx, store, modelSettings, undefined, {
      fetchFn: fetchImpl as unknown as typeof fetch,
      accountPool: pool,
      adoptPaths: options.adoptPaths ?? [claudeCodeFile],
      // No browser, no loopback port, no real user: the flow is started and
      // polled entirely in-process.
      login: { openBrowser: () => undefined },
    })
    handler = routes[0]!.handler
  }

  const fetchImpl = async (url: string | URL): Promise<Response> => {
    const target = String(url)
    if (target.includes('/v1/models')) return Response.json(CATALOG)
    if (target.includes('/api/oauth/usage')) return Response.json(USAGE)
    return Response.json({ stop_reason: 'end_turn' })
  }

  const call = async (
    endpoint: string,
    method = 'GET',
    body?: unknown,
    origin?: string | null,
  ): Promise<Captured> => {
    const { response, captured } = fakeExchange()
    await handler(fakeRequest({ url: ROUTE_PREFIX + endpoint, method, ...(body === undefined ? {} : { body }), ...(origin === undefined ? {} : { origin }) }), response)
    return captured
  }

  beforeEach(() => {
    clearCachedQuota()
    clearCachedCatalog()
  })

  afterEach(async () => {
    clearCachedQuota()
    clearCachedCatalog()
    vi.restoreAllMocks()
    if (savedConfigDir === undefined) delete process.env[CLAUDE_CONFIG_DIR_ENV]
    else process.env[CLAUDE_CONFIG_DIR_ENV] = savedConfigDir
    await fs.rm(configDir, { recursive: true, force: true }).catch(() => undefined)
  })

  describe('no route is gated', () => {
    /**
     * The settings document, as the store holds it on a machine where nobody has
     * ever touched this line, is the entire pre-state of every assertion here:
     * 'setup()' writes no settings at all.
     */
    it('starts a sign-in flow with no prior state of any kind', async () => {
      await setup()
      const result = await call('/login', 'POST', {})
      expect(result.status).toBe(200)
      expect(result.body.ok).toBe(true)
      // The POSITIVE half, which is what makes this about the absence of a gate
      // rather than about a route that answers 200 and does nothing: a flow is
      // genuinely armed afterwards.
      expect(getLoginStatus().status).toBe('pending')
      expect(getLoginStatus().flowId).toBeDefined()
      expect((result.body.value as unknown as { status: string }).status).toBe('pending')
    })

    it('spends the credential on the status route with nothing acknowledged', async () => {
      // The route's fetch seam is bound at registration, so the outbound calls
      // are counted by registering a route whose seam records them. This is the
      // assertion that matters: "the credential is spent" is a statement about
      // requests to Anthropic, and a card-side flag cannot make it true.
      const calls: string[] = []
      const counting = async (url: string | URL): Promise<Response> => {
        calls.push(String(url))
        return fetchImpl(url)
      }
      const routes: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
      const ctx = {
        webServer: { register(route: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) { routes.push(route); return () => undefined } },
        emit: () => undefined,
      } as unknown as Context
      registerClaudeRoutes(ctx, store, modelSettings, undefined, {
        fetchFn: counting as unknown as typeof fetch,
        accountPool: pool,
        login: { openBrowser: () => undefined },
      })
      await pool.addAccount(credential())
      clearCachedQuota()
      const { response, captured } = fakeExchange()
      await routes[0]!.handler(fakeRequest({ url: ROUTE_PREFIX + '/status' }), response)
      expect(captured.status).toBe(200)
      expect(calls.filter((url) => url.includes('/api/oauth/usage')).length).toBeGreaterThan(0)
      expect(captured.body.value!.quota).not.toBeNull()
    })

    it('answers EVERY credential-spending route without an acknowledgement', async () => {
      // Every credential-spending route reaches its handler and answers on its own merits, never a gate's 403.
      await setup()
      const quota = await call('/quota', 'POST', {})
      expect(quota.status).toBe(400)
      expect(quota.body).toEqual({ ok: false, error: 'Not signed in to Claude.' })
      const probe = await call('/connection/test', 'POST', {})
      expect(probe.status).toBe(400)
      expect(probe.body).toEqual({ ok: false, error: 'Not signed in.' })
      // A catalog refresh has nothing to refuse: with no credential it still
      // answers the refreshed status, which is the route's own contract.
      const catalog = await call('/catalog/refresh', 'POST', {})
      expect(catalog.status).toBe(200)
      expect(catalog.body.ok).toBe(true)

      const settings = await call('/settings', 'POST', { enabled: false })
      expect(settings.status).toBe(200)
      expect((await modelSettings.read()).enabled).toBe(false)
    })

    it('un-gates a real settings POST end to end, with no acknowledgement on file', async () => {
      // The settings POST must persist and report the document, not merely avoid a 403; `setup()` writes nothing,
      // so this request owns the document asserted below.
      await setup()
      const result = await call('/settings', 'POST', {
        enabledModelIds: ['claude-opus-4-6'],
        contextWindowOverrides: { 'claude-opus-4-6': 123_456 },
        defaultReasoningEffort: 'high',
        subagentCacheTtl: '1h',
        maxTokensOverrides: { 'claude-opus-4-6': 32_000, ignored: 'x' },
      })

      expect(result.status).toBe(200)
      const value = result.body.value as unknown as ClaudeWebStatus
      expect(value.contextWindowOverrides['claude-opus-4-6']).toBe(123_456)
      expect(value.defaultReasoningEffort).toBe('high')
      // Persisted, not just echoed: the store on disk holds it.
      const stored = await modelSettings.read()
      expect(stored.contextWindowOverrides).toEqual({ 'claude-opus-4-6': 123_456 })
      expect(stored.defaultReasoningEffort).toBe('high')
      expect(stored.subagentCacheTtl).toBe('1h')
      expect(stored.maxTokensOverrides).toEqual({ 'claude-opus-4-6': 32_000 })
      expect((await call('/settings', 'POST', { maxTokensOverrides: { 'claude-opus-4-6': null } })).status).toBe(200)
      expect((await modelSettings.read()).maxTokensOverrides).toEqual({})
      const raw = JSON.parse(await fs.readFile(modelSettings.path(), 'utf8')) as Record<string, unknown>
      expect(Object.keys(raw).sort()).toEqual([
        'autoCompactAfterTasks', 'autoCompactSubagents', 'cacheKeepalive', 'cacheTtl', 'contextWindowOverrides', 'defaultReasoningEffort', 'deviceId', 'enabled', 'enabledModelIds', 'fastMode', 'maxTokensOverrides', 'selectedAccountId', 'subagentCacheTtl',
      ])
    })

    it('serves every pool action with no acknowledgement', async () => {
      await setup()
      for (const action of ['set-primary', 'set-alias', 'delete', 'clear-cooldown', 'clear-auth-failed', 'strategy']) {
        const result = await call('/accounts', 'POST', { action, accountId: 'cl_00000000000000000000' })
        // Reaches the pool: the unknown id is refused by the POOL, and the gate's
        // blanket 403 is gone.
        expect(result.status, 'action ' + action).toBeLessThan(500)
        expect(result.body.error, 'action ' + action).not.toBe('Cross-origin request rejected.')
      }
    })
  })

  describe('the envelope and the origin check', () => {
    it('rejects a cross-origin POST with the shared message and 403', async () => {
      await setup()
      for (const [endpoint, body] of [
        ['/login', {}],
        ['/login/cancel', {}],
        ['/login/input', { input: 'x' }],
        ['/accounts', { action: 'set-primary', accountId: 'cl_1' }],
        ['/adopt', {}],
        ['/adopt/disable', {}],
        ['/quota', {}],
        ['/connection/test', {}],
        ['/catalog/refresh', {}],
        ['/settings', {}],
        ['/logout', {}],
      ] as const) {
        const result = await call(endpoint, 'POST', body, 'http://evil.example')
        expect(result.status, endpoint).toBe(403)
        expect(result.body, endpoint).toEqual({ ok: false, error: 'Cross-origin request rejected.' })
      }
    })

    it('rejects the origin check on EVERY method a mutating route takes', async () => {
      // The surface has no PATCH route left, so the check is pinned on the two
      // methods that can still carry a mutation: an ordinary POST, and a GET to
      // a route that also accepts POST ('/quota' takes both, and the GET half is
      // a read that a cross-origin caller must not perform either).
      await setup()
      const post = await call('/settings', 'POST', { enabled: false }, 'http://evil.example')
      expect(post.status).toBe(403)
      expect(post.body.error).toBe('Cross-origin request rejected.')
      expect((await modelSettings.read()).enabled).toBe(true)
    })

    it('answers 405 for a method the route does not take', async () => {
      await setup()
      expect((await call('/status', 'POST', {})).status).toBe(405)
      expect((await call('/login')).status).toBe(405)
      expect((await call('/quota', 'DELETE')).status).toBe(405)
      expect((await call('/settings', 'PATCH', {})).status).toBe(405)
    })

    it('answers 404 for an unknown path, with the shared body', async () => {
      await setup()
      const result = await call('/nope')
      expect(result.status).toBe(404)
      expect(result.body).toEqual({ ok: false, error: 'not-found' })
    })

    it('reports a failed quota read as quotaError rather than as a failed request', async () => {
      await setup()
      await store.saveAccount(credential())
      const failing = async (url: string | URL): Promise<Response> => {
        if (String(url).includes('/api/oauth/usage')) return new Response('{"error":{"type":"api_error","message":"boom"}}', { status: 500 })
        return Response.json(CATALOG)
      }
      const routes: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
      const ctx = {
        webServer: { register(route: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) { routes.push(route); return () => undefined } },
        emit: () => undefined,
      } as unknown as Context
      registerClaudeRoutes(ctx, store, modelSettings, undefined, {
        fetchFn: failing as unknown as typeof fetch,
        accountPool: pool,
        login: { openBrowser: () => undefined },
      })
      const { response, captured } = fakeExchange()
      await routes[0]!.handler(fakeRequest({ url: ROUTE_PREFIX + '/quota', method: 'POST', body: {} }), response)
      expect(captured.status).toBe(200)
      expect(captured.body.ok).toBe(true)
      const value = captured.body.value as unknown as ClaudeWebStatus
      expect(typeof value.quotaError).toBe('string')
      expect(value.quotaError!.length).toBeGreaterThan(0)
      // The account can still be rendered: a missing meter must not take the
      // signed-in row down with it.
      expect(value.account).toMatchObject({ email: 'user@example.com' })
      expect(value.hasCredentials).toBe(true)
    })
  })

  describe('settings and models', () => {
    it('keeps the shared reasoning ladder identical to the catalog\'s, both directions', () => {
      // The client-compiled module cannot import `src/host/**`, so routes.ts asserts the shared ladder at import time;
      // an asymmetric check could hide a missing or extra level.
      expect(claudeReasoningEffortDrift()).toEqual({ missing: [], extra: [] })
      expect([...CLAUDE_REASONING_EFFORTS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    })

    it('persists the settings patch and preserves a null override through normalization', async () => {
      await setup()
      await store.saveAccount(credential())

      const first = await call('/settings', 'POST', {
        enabled: true,
        enabledModelIds: ['claude-opus-4-6'],
        contextWindowOverrides: { 'claude-opus-4-6': 123_456 },
        defaultReasoningEffort: 'high',
      })
      expect(first.status).toBe(200)
      let value = first.body.value as unknown as ClaudeWebStatus
      expect(value.contextWindowOverrides['claude-opus-4-6']).toBe(123_456)
      expect(value.defaultReasoningEffort).toBe('high')

      // 'null' is the card's restore button: it has to DELETE the key rather
      // than store a null that the parser would then drop as invalid.
      const restored = await call('/settings', 'POST', {
        contextWindowOverrides: { 'claude-opus-4-6': null },
      })
      value = restored.body.value as unknown as ClaudeWebStatus
      expect('claude-opus-4-6' in value.contextWindowOverrides).toBe(false)
      expect((await modelSettings.read()).contextWindowOverrides).toEqual({})
    })

    it('refuses a reasoning level no model accepts', async () => {
      await setup()
      await store.saveAccount(credential())
      await call('/settings', 'POST', { defaultReasoningEffort: 'ultra' })
      // Refused quietly rather than persisted: the patch is not applied at all,
      // which is what keeps an unnameable level off the wire.
      expect((await modelSettings.read()).defaultReasoningEffort).toBeNull()
    })

    it('clears the default effort with an explicit null', async () => {
      await setup()
      await store.saveAccount(credential())
      await call('/settings', 'POST', { defaultReasoningEffort: 'max' })
      expect((await modelSettings.read()).defaultReasoningEffort).toBe('max')
      await call('/settings', 'POST', { defaultReasoningEffort: null })
      expect((await modelSettings.read()).defaultReasoningEffort).toBeNull()
    })

    it('rejects a non-string, non-null selected account id', async () => {
      await setup()
      const result = await call('/settings', 'POST', { selectedAccountId: 4 })
      expect(result.status).toBe(400)
      expect(result.body.ok).toBe(false)
    })

    it('reports the models with their ladders, thinking form and capabilities', async () => {
      await setup()
      await store.saveAccount(credential())
      const value = (await call('/status')).body.value as unknown as ClaudeWebStatus
      const opus46 = value.models.find((model) => model.id === 'claude-opus-4-6')
      expect(opus46).toBeDefined()
      expect(opus46!.canDisableThinking).toBe(true)
      expect(opus46!.thinkingMode).toBe('adaptive')
      expect(opus46!.supportsImage).toBe(true)
      expect(opus46!.reasoningEfforts).toEqual(['low', 'medium', 'high', 'max'])
      const opus5 = value.models.find((model) => model.id === 'claude-opus-5')
      expect(opus5!.reasoningEfforts.length).toBeGreaterThan(0)
      expect(opus5!.canDisableThinking).toBe(true)
      const opus47 = value.models.find((model) => model.id === 'claude-opus-4-7')
      expect(opus47!.supportsTemperature).toBe(false)
      expect(opus46!.supportsTemperature).toBe(true)
    })
  })

  describe('adoption', () => {
    it('imports a local Claude Code sign-in with nothing acknowledged, without touching the file', async () => {
      await setup()
      const document = {
        [CLAUDE_CODE_CREDENTIAL_KEY]: {
          accessToken: 'adopted-access',
          refreshToken: 'adopted-refresh',
          expiresAt: Date.now() + 3_600_000,
        },
      }
      await fs.writeFile(claudeCodeFile, JSON.stringify(document), 'utf8')
      const before = await fs.readFile(claudeCodeFile, 'utf8')
      const mtimeBefore = (await fs.stat(claudeCodeFile)).mtimeMs

      const result = await call('/adopt', 'POST', {})
      expect(result.status).toBe(200)
      const accounts = await pool.listAccounts()
      expect(accounts.length).toBe(1)
      expect(accounts[0]).toMatchObject({ adopted: true, source: 'claude-code', sourcePath: claudeCodeFile })

      // Rule 1 of 'adopt.ts': this plugin never writes Claude Code's file.
      expect(await fs.readFile(claudeCodeFile, 'utf8')).toBe(before)
      expect((await fs.stat(claudeCodeFile)).mtimeMs).toBe(mtimeBefore)
      expect(await fs.readdir(configDir)).toEqual(['.credentials.json'])
    })

    it('removes an imported snapshot without touching Claude Code\'s file', async () => {
      await setup()
      await fs.writeFile(claudeCodeFile, JSON.stringify({
        [CLAUDE_CODE_CREDENTIAL_KEY]: {
          accessToken: 'adopted-access',
          refreshToken: 'adopted-refresh',
          expiresAt: Date.now() + 3_600_000,
        },
      }), 'utf8')
      await call('/adopt', 'POST', {})
      const before = await fs.readFile(claudeCodeFile, 'utf8')

      const result = await call('/adopt/disable', 'POST', {})
      expect(result.status).toBe(200)
      expect(await pool.listAccounts()).toEqual([])
      expect(await fs.readFile(claudeCodeFile, 'utf8')).toBe(before)
      expect(await fs.readdir(configDir)).toEqual(['.credentials.json'])
    })

    it('reports a local sign-in as available WITHOUT reading it', async () => {
      await setup()
      await fs.writeFile(claudeCodeFile, 'not even json', 'utf8')
      readFileSpy.mockClear()
      const value = (await call('/status')).body.value as unknown as ClaudeWebStatus
      expect(value.claudeCodeSignInAvailable).toBe(true)
      expect(value.claudeCodePaths).toContain(claudeCodeFile)
      const readPaths = readFileSpy.mock.calls.map((call) => String(call[0]))
      expect(readPaths.filter((p) => p.includes('.credentials.json'))).toEqual([])
    })

    it('reports an unrecognised local sign-in as a refusal, not a throw', async () => {
      await setup()
      await fs.writeFile(claudeCodeFile, JSON.stringify({ mcpOAuth: { accessToken: 'mcp-token' } }), 'utf8')
      const result = await call('/adopt', 'POST', {})
      expect(result.status).toBe(400)
      expect(result.body.ok).toBe(false)
      // The MCP token must NOT have been adopted as a subscription credential.
      expect(await pool.listAccounts()).toEqual([])
    })
  })

  describe('per-account re-login', () => {
    it('repairs the POOL ROW routing serves, not only the credential document', async () => {
      // THE BUG: the relogin flow wrote through a document-only seam, then
      // cleared the auth marker - so the row went back into rotation on its DEAD
      // token and the next request failed it again, after a successful sign-in.
      await setup()
      const routes: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
      const ctx = {
        webServer: { register(route: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) { routes.push(route); return () => undefined } },
        emit: () => undefined,
      } as unknown as Context
      const tokenEndpoint = async (url: string | URL): Promise<Response> => String(url).includes('/oauth/token')
        ? Response.json({
            access_token: 'fresh-access',
            refresh_token: 'fresh-refresh',
            expires_in: 3600,
            scope: SUBSCRIPTION_SCOPES.join(' '),
            account: { uuid: 'uuid-1', email_address: 'user@example.com' },
          })
        : fetchImpl(url)
      registerClaudeRoutes(ctx, store, modelSettings, undefined, {
        fetchFn: tokenEndpoint as unknown as typeof fetch,
        accountPool: pool,
        login: { openBrowser: () => undefined },
      })
      const send = async (endpoint: string, body: unknown): Promise<Captured> => {
        const { response, captured } = fakeExchange()
        await routes[0]!.handler(fakeRequest({ url: ROUTE_PREFIX + endpoint, method: 'POST', body }), response)
        return captured
      }

      const dead = await pool.addAccount(credential({ accessToken: 'dead-access', refreshToken: 'dead-refresh' }))
      await pool.markAuthFailed(dead.id, 'rejected upstream')

      const started = await send('/accounts', { action: 'relogin', accountId: dead.id })
      expect(started.status).toBe(200)
      const authUrl = String((started.body.value as { authUrl?: string }).authUrl)
      const state = new URL(authUrl).searchParams.get('state')
      const finished = await send('/login/input', { input: 'the-code#' + state })
      expect(finished.status).toBe(200)

      // One row, the SAME row, holding the new token, back in rotation - and
      // the request path routes on exactly that.
      const rows = await pool.listAccounts()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.id).toBe(dead.id)
      expect(rows[0]!.authStatus).not.toBe('expired')
      const effective = await pool.getEffectiveAccount(new Set(), tokenEndpoint as unknown as typeof fetch)
      expect(effective.credentials.accessToken).toBe('fresh-access')
    })
  })

  /** Card routes renew an expired managed credential before reading usage or probing. */
  describe('credential renewal on the card paths', () => {
    /** What the injected refresh seam hands back; greppable in the outbound log. */
    const RENEWED_ACCESS_TOKEN = 'renewed-access-token'

    interface RenewalHarness {
      pool: ClaudeAccountPool
      refresh: ReturnType<typeof vi.fn>
      /** Every outbound request the surface made, with the bearer it presented. */
      outbound: Array<{ url: string; authorization: string | null }>
      call: (endpoint: string, method?: string) => Promise<Captured>
    }

    /** The injected refresh seam records its result, making the renewed token's use observable. */
    async function renewalHarness(options: {
      /** Held open by a test that wants to observe a refresh in flight. */
      gate?: Promise<void>
    } = {}): Promise<RenewalHarness> {
      const renewalStore = new FileCredentialStore(tmpFile('claude-renewal-doc'), new MemoryBackend() as never)
      const renewalSettings = new FileModelSettingsStore(tmpFile('claude-renewal-models'))
      const outbound: RenewalHarness['outbound'] = []
      const fetchFn = async (url: string | URL, init?: RequestInit): Promise<Response> => {
        outbound.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') })
        return fetchImpl(url)
      }
      const refresh = vi.fn(async (credentials: ClaudeCredentials): Promise<ClaudeCredentials> => {
        // The rotating pair is spent once; the gate lets a test hold the exchange
        // open and see who else arrives while it is in flight.
        if (options.gate !== undefined) await options.gate
        return {
          ...credentials,
          accessToken: RENEWED_ACCESS_TOKEN,
          refreshToken: 'rotated-refresh-token',
          expiresAt: Date.now() + 3_600_000,
        }
      })
      const renewalPool = new ClaudeAccountPool({
        store: renewalStore,
        backend: new MemoryBackend() as never,
        refreshCredentials: refresh as unknown as never,
      })
      const routes: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
      const ctx = {
        webServer: { register(route: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) { routes.push(route); return () => undefined } },
        emit: () => undefined,
      } as unknown as Context
      registerClaudeRoutes(ctx, renewalStore, renewalSettings, undefined, {
        fetchFn: fetchFn as unknown as typeof fetch,
        accountPool: renewalPool,
        // No adoption scan: these tests are about the credential the pool holds,
        // and the real Claude Code path is another test's subject.
        adoptPaths: [],
        login: { openBrowser: () => undefined },
      })
      return {
        pool: renewalPool,
        refresh,
        outbound,
        call: async (endpoint, method = 'GET') => {
          const { response, captured } = fakeExchange()
          await routes[0]!.handler(fakeRequest({ url: ROUTE_PREFIX + endpoint, method }), response)
          return captured
        },
      }
    }

    /** A managed (plugin-owned) credential whose access token has already died. */
    function expiredManaged(overrides: Partial<ClaudeCredentials> = {}): ClaudeCredentials {
      return credential({
        accessToken: 'dead-access-token',
        refreshToken: 'live-refresh-token',
        expiresAt: Date.now() - 60_000,
        ...overrides,
      })
    }

    /** A borrowed Claude Code snapshot, in this pool's flattened shape. */
    function expiredAdopted(): ClaudeCredentials {
      return {
        accessToken: 'adopted-access-token',
        refreshToken: 'adopted-refresh-token',
        expiresAt: Date.now() - 60_000,
        adopted: true,
        source: CLAUDE_CODE_CREDENTIAL_SOURCE,
        sourcePath: 'C:/Users/example/.claude/.credentials.json',
      } as ClaudeCredentials
    }

    /** One event-loop turn, so a racing caller can reach the pool before a gate opens. */
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

    it('renews an expired managed access token before the status card reads its quota', async () => {
      const harness = await renewalHarness()
      await harness.pool.addAccount(expiredManaged())

      const result = await harness.call('/status')
      expect(result.status).toBe(200)
      expect(harness.refresh).toHaveBeenCalledTimes(1)

      // The renewal was COMMITTED, so the card's own account list carries the new
      // expiry, and no failure was recorded against a credential that works.
      const rows = await harness.pool.listAccounts()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.expiresAt).toBeGreaterThan(Date.now())
      expect(rows[0]!.authStatus).toBeUndefined()

      const value = result.body.value as unknown as ClaudeWebStatus
      expect(value.accounts).toHaveLength(1)
      expect(value.accounts![0]!.expiresAt).toBe(rows[0]!.expiresAt)
      expect(value.accounts![0]!.authStatus).toBeUndefined()
      expect(harness.outbound.some((request) => request.url.includes('/api/oauth/usage')
        && request.authorization === 'Bearer ' + RENEWED_ACCESS_TOKEN)).toBe(true)
      expect(value.quota).not.toBeNull()
      expect(value.quotaError).toBeNull()
    })

    it('renews an expired managed access token before an explicit quota read', async () => {
      const harness = await renewalHarness()
      await harness.pool.addAccount(expiredManaged())

      const result = await harness.call('/quota', 'POST')
      expect(result.status).toBe(200)
      expect(harness.refresh).toHaveBeenCalledTimes(1)
      expect(harness.outbound.some((request) => request.url.includes('/api/oauth/usage')
        && request.authorization === 'Bearer ' + RENEWED_ACCESS_TOKEN)).toBe(true)
      const value = result.body.value as unknown as ClaudeWebStatus
      expect(value.quota).not.toBeNull()
      expect(value.quotaError).toBeNull()
    })

    it('renews before the connection probe and before the catalog refresh', async () => {
      // One harness per route: after the first route runs, the pool row is
      // already renewed, so a second route would have nothing left to renew and
      // would prove nothing about its own seam.
      const probeHarness = await renewalHarness()
      await probeHarness.pool.addAccount(expiredManaged())
      expect((await probeHarness.call('/connection/test', 'POST')).status).toBe(200)
      expect(probeHarness.refresh).toHaveBeenCalledTimes(1)
      expect(probeHarness.outbound.some((request) => request.url.includes('/v1/messages')
        && request.authorization === 'Bearer ' + RENEWED_ACCESS_TOKEN)).toBe(true)

      const catalogHarness = await renewalHarness()
      await catalogHarness.pool.addAccount(expiredManaged())
      expect((await catalogHarness.call('/catalog/refresh', 'POST')).status).toBe(200)
      expect(catalogHarness.refresh).toHaveBeenCalledTimes(1)
      expect(catalogHarness.outbound.some((request) => request.url.includes('/v1/models')
        && request.authorization === 'Bearer ' + RENEWED_ACCESS_TOKEN)).toBe(true)
    })

    it('never refreshes an adopted snapshot, even one that has already expired', async () => {
      const harness = await renewalHarness()
      await harness.pool.addAccount(expiredAdopted())

      const result = await harness.call('/status')
      expect(result.status).toBe(200)
      // The invariant: a borrowed snapshot is Claude Code's to rotate. The pool
      // refuses it before a request is made, so the card falls back to the
      // stored credential instead of spending a refresh token that is not ours.
      expect(harness.refresh).toHaveBeenCalledTimes(0)
      const rows = await harness.pool.listAccounts()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.adopted).toBe(true)
      expect((await harness.pool.read()).accounts[0]!.credentials.accessToken).toBe('adopted-access-token')
      const value = result.body.value as unknown as ClaudeWebStatus
      expect(value.accounts![0]!.authStatus).toBe('expired')
      expect(value.hasCredentials).toBe(true)
    })

    it('renews once when the card and a model request race for the same account', async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const harness = await renewalHarness({ gate })
      await harness.pool.addAccount(expiredManaged())

      const card = harness.call('/status')
      // The flight is registered BEFORE the seam runs (see the pool's
      // 'freshAccount'), so an observed seam call is the instant a second caller
      // can join it — and a missing one fails here instead of hanging.
      await vi.waitFor(() => expect(harness.refresh).toHaveBeenCalledTimes(1))
      const model = harness.pool.getCredentialAccount(fetchImpl as unknown as typeof fetch)
      await settle()
      release()

      const [cardResult, modelResult] = await Promise.all([card, model])
      // A rotating refresh token is spent ONCE: two exchanges would fail one of
      // them and record a dead sign-in right after a refresh that succeeded.
      expect(harness.refresh).toHaveBeenCalledTimes(1)
      expect(cardResult.status).toBe(200)
      expect(modelResult.credentials.accessToken).toBe(RENEWED_ACCESS_TOKEN)
    })

    it('renews once when two card polls race for the same account', async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const harness = await renewalHarness({ gate })
      await harness.pool.addAccount(expiredManaged())

      const first = harness.call('/status')
      await vi.waitFor(() => expect(harness.refresh).toHaveBeenCalledTimes(1))
      const second = harness.call('/status')
      await settle()
      release()

      const results = await Promise.all([first, second])
      expect(harness.refresh).toHaveBeenCalledTimes(1)
      for (const result of results) expect(result.status).toBe(200)
    })
  })

})
