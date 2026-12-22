import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import z from '@deepseek-ai/schemastery'
import { ROUTE_PREFIX } from '../../../src/compat.ts'
import {
  KEEP_PROXY_CREDENTIALS,
  mergeLineProxies,
  redactLineProxies,
} from '../../../src/shared/preferences.ts'
import type { SubscriptionPreferencesDto } from '../../../src/shared/contracts.ts'
import { registerPreferenceStore, type SubscriptionPreferenceStore } from '../../../src/host/providers/codex-chatgpt/preferences.ts'
import { registerRoutes } from '../../../src/host/providers/codex-chatgpt/routes.ts'
import { MemoryTokenStore } from '../../../src/host/infra/storage/token-store.ts'
import { OAuthService } from '../../../src/host/providers/codex-chatgpt/oauth-service.ts'

type PreferenceSettings = Omit<SubscriptionPreferencesDto, 'writable'>

const SECRET_LINE = 'http://alice:line-secret-pw@proxy.internal:3128'
const SECRET_TOP = 'http://topuser:top-secret-pw@proxy.internal:8080'

function createStore(initial: Partial<PreferenceSettings> = {}): SubscriptionPreferenceStore {
  return registerPreferenceStore({
    register(_namespace: unknown, schema: z<PreferenceSettings>) {
      let value = schema(initial as never)
      return {
        get: () => value,
        update: async (patch: object) => { value = schema({ ...value, ...patch } as never) },
        watch: () => () => undefined,
      }
    },
  }) as unknown as SubscriptionPreferenceStore
}

describe('proxy URL credential redaction and keep contract', () => {
  const servers: http.Server[] = []
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })))
  })

  it('redacts userinfo only in DTO helpers and resolves keep sentinels to host values', () => {
    const raw = {
      'antigravity-acp': { mode: 'custom' as const, customProxyUrl: SECRET_LINE },
      'kimi-code': { mode: 'custom' as const, customProxyUrl: 'http://127.0.0.1:7002' },
    }
    const redacted = redactLineProxies(raw)
    expect(redacted['antigravity-acp']).toEqual({
      mode: 'custom', customProxyUrl: 'http://proxy.internal:3128/', customProxyUrlRedacted: true,
    })
    expect(redacted['kimi-code']).toEqual({ mode: 'custom', customProxyUrl: 'http://127.0.0.1:7002' })
    expect(JSON.stringify(redacted)).not.toContain('line-secret-pw')

    const kept = mergeLineProxies(raw, { 'antigravity-acp': { mode: 'custom', customProxyUrl: KEEP_PROXY_CREDENTIALS } })
    expect(kept?.['antigravity-acp']).toEqual({ mode: 'custom', customProxyUrl: SECRET_LINE })
    const cleared = mergeLineProxies(raw, { 'antigravity-acp': { mode: 'custom', customProxyUrl: null } })
    expect(cleared?.['antigravity-acp']).toEqual({ mode: 'custom', customProxyUrl: null })
  })

  it('never serves proxy passwords over status/proxy/update routes and preserves stored secrets on keep sentinel', async () => {
    const store = createStore({
      proxyMode: 'custom',
      customProxyUrl: SECRET_TOP,
      lineProxies: { 'antigravity-acp': { mode: 'custom', customProxyUrl: SECRET_LINE } },
    })
    const routes: Array<{ kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }> = []
    const ctx = {
      emit: () => undefined,
      llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
      webServer: { register(route: { kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }) { routes.push(route); return () => undefined } },
    }
    const oauth = new OAuthService(new MemoryTokenStore(), { logger: { info: () => undefined, warn: () => undefined } })
    const usage = { status: async () => null, refreshing: false } as never
    const proxyManager = {
      getSystemProxy: () => 'http://sysuser:sys-pass@127.0.0.1:7890',
      getSystemProxyAsync: async () => 'http://sysuser:sys-pass@127.0.0.1:7890',
      resolveActiveProxyUrl: () => 'http://activeuser:active-pass@127.0.0.1:7890',
    }
    registerRoutes(ctx as never, oauth, usage, store, proxyManager as never)
    const prefix = routes.find(route => route.kind === 'prefix')!
    const server = http.createServer((req, res) => { void prefix.handler(req, res) })
    servers.push(server)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    for (const path of ['/status', '/proxy']) {
      const response = await fetch(origin + ROUTE_PREFIX + path)
      expect(response.status).toBe(200)
      const text = await response.text()
      for (const secret of ['line-secret-pw', 'top-secret-pw', 'sys-pass', 'active-pass', 'alice:', 'topuser:']) {
        expect(text).not.toContain(secret)
      }
      const value = JSON.parse(text).value
      const prefs = path === '/proxy' ? value : value.preferences
      expect(prefs.lineProxies['antigravity-acp']).toEqual({
        mode: 'custom', customProxyUrl: 'http://proxy.internal:3128/', customProxyUrlRedacted: true,
      })
    }

    const keep = await fetch(origin + ROUTE_PREFIX + '/preferences/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        customProxyUrl: KEEP_PROXY_CREDENTIALS,
        lineProxies: { 'antigravity-acp': { mode: 'custom', customProxyUrl: KEEP_PROXY_CREDENTIALS } },
      }),
    })
    expect(keep.status).toBe(200)
    const keepText = await keep.text()
    expect(keepText).not.toContain('line-secret-pw')
    expect(keepText).not.toContain('top-secret-pw')
    // Host keeps the real credentials and never persists the sentinel.
    expect(store.status().customProxyUrl).toBe(SECRET_TOP)
    expect(store.status().lineProxies?.['antigravity-acp']?.customProxyUrl).toBe(SECRET_LINE)
    expect(JSON.stringify(store.status())).not.toContain(KEEP_PROXY_CREDENTIALS)

    // Explicit clear and explicit replacement still work.
    const clear = await fetch(origin + ROUTE_PREFIX + '/preferences/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ lineProxies: { 'antigravity-acp': { mode: 'custom', customProxyUrl: null } } }),
    })
    expect(clear.status).toBe(200)
    expect(store.status().lineProxies?.['antigravity-acp']?.customProxyUrl).toBeNull()
  })
})
