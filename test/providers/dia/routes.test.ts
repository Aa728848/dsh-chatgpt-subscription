import { afterEach, describe, expect, it } from 'vitest'
import { clearDiaRuntimeState } from '../../../src/host/providers/dia/adapter.ts'
import { Readable } from 'node:stream'
import { registerDiaRoutes } from '../../../src/host/providers/dia/routes.ts'
import { DiaCredentialStore, DiaDeviceStore, defaultDiaSettings, mergeDiaSettings, type DiaCredentials, type DiaDeviceRecord, type DiaSettings } from '../../../src/host/providers/dia/token-store.ts'
import { DiaQuotaManager } from '../../../src/host/providers/dia/quota.ts'
import { DIA_ROUTE_PREFIX } from '../../../src/shared/dia-contracts.ts'

function memoryBackend<T>(initial: T | null) {
  let value = initial
  return { load: async () => value, save: async (next: T) => { value = next }, clear: async () => { value = null } }
}
function creds(): DiaCredentials {
  return { accessToken: 'SECRET-access-token', refreshToken: 'SECRET-refresh-token', expiresAt: 1_900_000_000_000, email: 'route@example.test', accountUuid: 'acct-route', authenticatedAt: Date.now() }
}
const cleanups: Array<() => void> = []
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); clearDiaRuntimeState() })

async function harness(fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  let handler: ((request: any, response: any) => Promise<void>) | undefined
  const emitted: string[] = []
  const ctx = { webServer: { register: (definition: any) => { handler = definition.handler; return () => undefined } }, emit: (event: string) => { emitted.push(event) } } as any
  const credentialStore = new DiaCredentialStore('/nonexistent/dia-route-credentials.json', memoryBackend(creds()))
  const deviceStore = new DiaDeviceStore('/nonexistent/dia-route-device.json', memoryBackend<DiaDeviceRecord>(null))
  let settings: DiaSettings = defaultDiaSettings()
  const settingsStore = { read: async () => settings, updateSettings: async (patch: any) => { settings = mergeDiaSettings(settings, patch); return settings } } as any
  let clock = 1_800_000_000_000
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const transport = { fetch: async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    if (fetchImpl !== undefined) return fetchImpl(input, init)
    return new Response(JSON.stringify({ trialLimit: { tier: 'trial-x', currentSession: { usageLimitUnits: { minorUnits: 100, currency: 'percent' }, usedUnits: { minorUnits: 4 }, period: { endsAt: 1_800_003_600 } } } }), { status: 200 })
  } } as any
  const quota = new DiaQuotaManager(credentialStore, deviceStore, transport, { now: () => clock, cacheTtlMs: 60_000 })
  const adapter = { testConnection: async (model: string) => ({ ok: true, message: 'key exchange only', model }) } as any
  const dispose = registerDiaRoutes(ctx, { credentials: credentialStore, settingsStore, deviceStore, transport, adapter, quotaManager: quota, serving: true, conflict: null, now: () => clock })
  if (typeof dispose === 'function') cleanups.push(dispose)
  async function call(method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
    if (handler === undefined) throw new Error('route handler was not registered')
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as any
    request.method = method; request.url = DIA_ROUTE_PREFIX + route
    request.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', ...headers }
    const response = { status: 0, chunks: [] as string[], writeHead(status: number) { this.status = status }, end(chunk?: unknown) { if (chunk !== undefined) this.chunks.push(String(chunk)) } }
    await handler(request, response)
    return { status: response.status, body: JSON.parse(response.chunks.join('')) as any }
  }
  return { call, emitted, calls, credentialStore, transport, quota, advance: (ms: number) => { clock += ms } }
}

describe('Dia host routes', () => {
  it('returns a DTO-only status and validates/dedupes settings mutations', async () => {
    const h = await harness()
    const initial = await h.call('GET', '/status')
    expect(initial.status).toBe(200)
    expect(initial.body.value).toMatchObject({ providerId: 'dia', enabled: true, authenticated: true, hasCredentials: true, email: 'route@example.test', serving: true, conflict: null, quota: null, quotaSupported: true })
    expect(initial.body.value.models).toHaveLength(7)
    expect(initial.body.value).toMatchObject({ defaultReasoningEffort: null, contextWindowOverrides: {} })
    expect(initial.body.value.models.find((model: any) => model.id === 'claude-opus-5-5')).toMatchObject({ contextWindow: 200000, reasoning: true })
    expect(initial.body.value.models.find((model: any) => model.id === 'claude-haiku-5-5').reasoningEfforts).toEqual([])
    const serialized = JSON.stringify(initial.body)
    expect(serialized).not.toContain('SECRET-access-token')
    expect(serialized).not.toContain('SECRET-refresh-token')

    const patched = await h.call('POST', '/settings', { enabled: false, enabledModelIds: ['claude-opus-5-5', 'claude-sonnet-5', 'claude-opus-5-5'] })
    expect(patched.status).toBe(200)
    expect(patched.body.value.enabled).toBe(false)
    expect(patched.body.value.models.filter((model: any) => model.enabled).map((model: any) => model.id)).toEqual(['claude-opus-5-5', 'claude-sonnet-5'])
    expect(h.emitted).toEqual(['llm/adapters-updated'])

    const tuned = await h.call('PATCH', '/settings', { defaultReasoningEffort: 'high', contextWindowOverrides: { 'claude-opus-5-5': 300000 } })
    expect(tuned.status).toBe(200)
    expect(tuned.body.value.defaultReasoningEffort).toBe('high')
    expect(tuned.body.value.contextWindowOverrides).toEqual({ 'claude-opus-5-5': 300000 })
    expect(tuned.body.value.models.find((model: any) => model.id === 'claude-opus-5-5')).toMatchObject({ contextWindow: 300000, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] })
    expect(tuned.body.value.models.find((model: any) => model.id === 'claude-sonnet-5').contextWindow).toBe(200000)

    const cross = await h.call('POST', '/settings', { enabled: true }, { origin: 'http://evil.example' })
    expect(cross.status).toBe(403)
    expect(cross.body).toMatchObject({ ok: false })
    expect((await h.call('GET', '/status')).body.value.enabled).toBe(false)
    expect(h.emitted).toHaveLength(2)

    for (const bad of [{ enabled: 'yes' }, { enabledModelIds: null }, { enabledModelIds: ['unknown-model'] }, { defaultReasoningEffort: 'turbo' }, { contextWindowOverrides: { 'claude-opus-5-5': 0 } }, { contextWindowOverrides: { 'unknown-model': 1000 } }]) {
      const result = await h.call('PATCH', '/settings', bad)
      expect(result.status).toBe(400)
      expect(result.body.ok).toBe(false)
      expect(result.body.error).toBeTruthy()
    }
    const none = await h.call('PATCH', '/settings', { enabled: true, enabledModelIds: [] })
    expect(none.status).toBe(200)
    expect(none.body.value.models.every((model: any) => !model.enabled)).toBe(true)
    const reset = await h.call('PATCH', '/settings', { defaultReasoningEffort: null, contextWindowOverrides: { 'claude-opus-5-5': null } })
    expect(reset.status).toBe(200)
    expect(reset.body.value.defaultReasoningEffort).toBeNull()
    expect(reset.body.value.contextWindowOverrides).toEqual({})
    expect(reset.body.value.models.find((model: any) => model.id === 'claude-opus-5-5').contextWindow).toBe(200000)
    const connection = await h.call('POST', '/connection/test', {})
    expect(connection.body.value).toEqual({ ok: true, message: 'key exchange only', model: 'claude-opus-5-5' })
  })

  it('caches successful quota for 60 seconds, does not cache failures, and clears on logout', async () => {
    let fail = false
    const h = await harness(async (_input, init) => {
      expect(String((init?.headers as Record<string, string>).Authorization)).toBe('Bearer SECRET-access-token')
      expect(init?.body).toBe('{}')
      if (fail) return new Response('upstream failed', { status: 500 })
      return new Response(JSON.stringify({ trialLimit: { tier: 'trial-x', currentSession: { usageLimitUnits: { minorUnits: 100, currency: 'percent' }, usedUnits: { minorUnits: 4 }, period: { endsAt: 1_800_003_600 } } } }), { status: 200 })
    })
    const first = await h.call('POST', '/quota', {})
    expect(first.status).toBe(200)
    expect(first.body.value.quota).toMatchObject({ plan: 'trial-x', windows: [{ name: '试用额度', used: 4, limit: 100, unit: '%', display: '已用 4%', resetsAt: 1_800_003_600_000 }] })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].url).toContain('/subscription/v2/usage')
    const cached = await h.call('GET', '/status')
    expect(cached.body.value.quota.windows[0].used).toBe(4)
    expect(h.calls).toHaveLength(1)

    h.advance(61_000)
    expect((await h.call('GET', '/status')).body.value.quota).toBeNull()
    fail = true
    const failed = await h.call('POST', '/quota', {})
    expect(failed.status).toBe(200)
    expect(failed.body.value.quota.windows).toEqual([])
    expect(failed.body.value.quota.error).toBeTruthy()
    expect(failed.body.value.quota.error).not.toContain('upstream failed')
    expect(h.calls).toHaveLength(2)
    expect((await h.call('GET', '/status')).body.value.quota).toBeNull()

    fail = false
    await h.call('POST', '/quota', {})
    expect(h.calls).toHaveLength(3)
    const loggedOut = await h.call('POST', '/logout', {})
    expect(loggedOut.status).toBe(200)
    expect(loggedOut.body.value).toMatchObject({ authenticated: false, hasCredentials: false, email: null, quota: null })
    expect(h.emitted).toContain('llm/adapters-updated')
  })

  it('puts quota 470 and the same account login behind one shared cooldown', async () => {
    const h = await harness(async () => new Response('counterabuse', { status: 470 }))
    const first = await h.call('POST', '/quota', {})
    expect(first.status).toBe(200)
    expect(first.body.value.cooldownUntil).toBe(1_800_000_600_000)
    expect(first.body.value.quota.error).toContain('HTTP 470')
    expect(h.calls).toHaveLength(1)
    const again = await h.call('POST', '/quota', {})
    expect(again.body.value.quota.error).toContain('风控冷却中')
    expect(h.calls).toHaveLength(1)
    const login = await h.call('POST', '/login/begin', { email: 'route@example.test' })
    expect(login.status).toBe(400)
    expect(login.body.error).toContain('风控冷却')
    expect(h.calls).toHaveLength(1)
  })
})