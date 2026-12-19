/**
 * Host routes: the settings surface of this line, and the four states a card can
 * be in (no binary, signed out, synced catalogue, a write that changes nothing).
 */
import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readSettingsUpdate, readStatus, registerAntigravityAcpRoutes, visibleModels } from '../../../src/host/providers/antigravity-acp/routes.ts'
import { AntigravityAcpSettingsStore, defaultAntigravityAcpSettings } from '../../../src/host/providers/antigravity-acp/settings.ts'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A route-options object whose pieces are trivial fakes. */
function options(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-routes-test-'))
  const settings = new AntigravityAcpSettingsStore(join(dir, 'settings.json'))
  const base = {
    settings,
    catalog: {
      rehydrate: async () => ({
        models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low'] }],
        fromSnapshot: false,
        fetchedAt: 1,
      }),
      read: async () => undefined,
      invalidate: () => undefined,
    },
    resolveBinary: async () => ({ binary: { path: '/usr/local/bin/agy', kind: 'local-cli' as const, version: '1.5.3' } }),
    login: async () => ({ started: true }),
    logout: async () => ({ ok: true }),
    auth: async () => ({ authenticated: true, tier: { id: 't', name: 'Google AI Ultra' } }),
    usage: () => undefined,
    conflict: () => null,
    ...overrides,
  }
  return {
    options: base,
    dispose: () => {
      // The workspace owns files only. Remove each named entry, never a tree.
      for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry))
      rmdirSync(dir)
    },
  }
}

describe('readStatus', () => {
  it('returns the cooperative defaults and preserves a saved Auto opt-out while disabled', async () => {
    const data = { bridge: 2, native: 1, unknown: 0, reads: 1, denied: 0, autoMode: 'active' }
    const h = options({ toolActivity: () => data })
    try {
      expect(await readStatus(h.options as never)).toMatchObject({ permissionPolicy: 'allow', nativeToolPolicy: 'allow', autoMode: true })
      expect(readSettingsUpdate({ autoMode: 'true' })).toBeUndefined()
      expect(readSettingsUpdate({ autoMode: true })).toEqual({ autoMode: true })
      expect(readSettingsUpdate({ autoMode: false })).toEqual({ autoMode: false })
      await h.options.settings.update({ autoMode: false })
      const reloaded = new AntigravityAcpSettingsStore(h.options.settings.path())
      expect((await reloaded.read()).autoMode).toBe(false)
      expect(await readStatus(h.options as never)).toMatchObject({ autoMode: false, toolActivity: data })
      await h.options.settings.update({ enabled: false })
      const disabled = await readStatus(h.options as never)
      expect(disabled.autoMode).toBe(false)
      expect(disabled.toolActivity).toBeUndefined()
    } finally { h.dispose() }
  })

  it('does not claim a passive read failed to download', async () => {
    // The passive sentence already says the install happens on the first turn.
    // Wrapping it in "and the official ACP server could not be downloaded" would
    // report an attempt that never happened and contradict that sentence.
    const harness = options({
      resolveBinary: async () => ({
        error: 'No Antigravity CLI (agy) is installed yet. This line downloads the official ACP server the first time you start a turn.',
        deferred: true,
      }),
      auth: async () => ({ authenticated: false }),
    })
    try {
      const status = await readStatus(harness.options as never)
      expect(status.binary.error).toContain('is installed yet')
      expect(status.binary.error).not.toContain('could not be downloaded')
    } finally {
      harness.dispose()
    }
  })

  it('separates a passive poll from an explicit read', async () => {
    // The card, the hub overview and the composer badge poll this route. A poll
    // must not download a release, and must not force a fresh sign-in probe.
    const binaryCalls: Array<{ fresh?: boolean } | undefined> = []
    const authCalls: Array<{ force?: boolean } | undefined> = []
    const harness = options({
      resolveBinary: async (request?: { fresh?: boolean }) => {
        binaryCalls.push(request)
        return { binary: { path: '/usr/local/bin/agy', kind: 'local-cli' as const } }
      },
      auth: async (request?: { force?: boolean }) => {
        authCalls.push(request)
        return { authenticated: true }
      },
    })
    try {
      await readStatus(harness.options as never)
      expect(binaryCalls.at(-1)).toMatchObject({ fresh: false })
      expect(authCalls.at(-1)).toMatchObject({ force: false })

      await readStatus(harness.options as never, { fresh: true })
      expect(binaryCalls.at(-1)).toMatchObject({ fresh: true })
      expect(authCalls.at(-1)).toMatchObject({ force: true })
    } finally {
      harness.dispose()
    }
  })

  it('reports the executable, the tier and the catalogue', async () => {
    const harness = options()
    try {
      const status = await readStatus(harness.options as never)
      expect(status.binary).toMatchObject({ kind: 'local-cli', version: '1.5.3' })
      expect(status.auth.authenticated).toBe(true)
      expect(status.models).toHaveLength(1)
      expect(status.catalogSynced).toBe(true)
      expect(status.permissionPolicy).toBe('allow')
    } finally {
      harness.dispose()
    }
  })

  it('reports the latest recovery without exposing its internal session state', async () => {
    const harness = options({
      recovery: () => ({ source: 'load', outcome: 'restored', at: 7 }),
    })
    try {
      const status = await readStatus(harness.options as never)
      expect(status.recovery).toEqual({ source: 'load', outcome: 'restored', at: 7 })
    } finally {
      harness.dispose()
    }
  })

  it('states a missing binary with an actionable sentence and claims no sign-in', async () => {
    const harness = options({
      resolveBinary: async () => ({ error: 'no archive for this platform' }),
      auth: async () => {
        throw new Error('should not be asked')
      },
    })
    try {
      const status = await readStatus(harness.options as never)
      expect(status.binary.kind).toBe('missing')
      expect(status.binary.error).toContain('no archive for this platform')
      expect(status.auth.authenticated).toBe(false)
    } finally {
      harness.dispose()
    }
  })

  it('answers a disabled line from settings alone, without resolving or probing anything', async () => {
    // The hub overview and the composer badge poll this route; a line the user
    // switched off must not launch `agy` behind their back just to decorate a card.
    const harness = options({
      resolveBinary: async () => {
        throw new Error('a disabled line must not resolve the executable')
      },
      auth: async () => {
        throw new Error('a disabled line must not probe the sign-in')
      },
    })
    try {
      await harness.options.settings.update({ enabled: false })
      const status = await readStatus(harness.options as never)
      expect(status.enabled).toBe(false)
      expect(status.binary).toEqual({ kind: 'missing' })
      expect(status.auth).toEqual({ authenticated: false })
      expect(status.models).toEqual([])
      expect(status.catalogSynced).toBe(false)
      // The user's own choices are still reported, so the card renders the switch
      // and the selection it will apply once it is switched back on.
      expect(status.permissionPolicy).toBe('allow')
    } finally {
      harness.dispose()
    }
  })

  it('reports the switch as off while the probe is still in flight elsewhere', async () => {
    // The card must never render a disabled line as "signed in, 3 models": the
    // switch is the user's statement about the line, and every other field is a
    // fact about a process that is not running.
    const harness = options()
    try {
      const enabledStatus = await readStatus(harness.options as never)
      expect(enabledStatus.enabled).toBe(true)
      expect(enabledStatus.auth.authenticated).toBe(true)
      await harness.options.settings.update({ enabled: false })
      const disabledStatus = await readStatus(harness.options as never)
      expect(disabledStatus.enabled).toBe(false)
      expect(disabledStatus.auth.authenticated).toBe(false)
      expect(disabledStatus.models).toEqual([])
    } finally {
      harness.dispose()
    }
  })

  it('surfaces a route conflict without hiding the rest of the card', async () => {
    const harness = options({ conflict: () => 'route already owned' })
    try {
      const status = await readStatus(harness.options as never)
      expect(status.routeConflict).toBe('route already owned')
      expect(status.models).toHaveLength(1)
    } finally {
      harness.dispose()
    }
  })
})

describe('readSettingsUpdate', () => {
  it('keeps null and [] apart for the model selection', () => {
    expect(readSettingsUpdate({ enabledModelIds: null })).toEqual({ enabledModelIds: null })
    expect(readSettingsUpdate({ enabledModelIds: [] })).toEqual({ enabledModelIds: [] })
    expect(readSettingsUpdate({ enabledModelIds: ['a'] })).toEqual({ enabledModelIds: ['a'] })
  })

  it('refuses a half-valid body rather than applying the valid half', () => {
    expect(readSettingsUpdate({ enabled: true, permissionPolicy: 'yes' })).toBeUndefined()
    expect(readSettingsUpdate({ enabledModelIds: ['a', 2] })).toBeUndefined()
  })

  it('accepts only the two permission policies', () => {
    expect(readSettingsUpdate({ permissionPolicy: 'reject' })).toEqual({ permissionPolicy: 'reject' })
    expect(readSettingsUpdate({ permissionPolicy: 'allow' })).toEqual({ permissionPolicy: 'allow' })
    expect(readSettingsUpdate({ permissionPolicy: 'always' })).toBeUndefined()
    expect(readSettingsUpdate({ nativeToolPolicy: 'cancel' })).toEqual({ nativeToolPolicy: 'cancel' })
    expect(readSettingsUpdate({ nativeToolPolicy: 'sometimes' })).toBeUndefined()
  })

  it('validates the idle timeout without partially applying an invalid patch', () => {
    expect(readSettingsUpdate({ streamIdleTimeoutMs: 900_000 })).toEqual({ streamIdleTimeoutMs: 900_000 })
    expect(readSettingsUpdate({ enabled: true, streamIdleTimeoutMs: 0 })).toBeUndefined()
    expect(readSettingsUpdate({ streamIdleTimeoutMs: Number.NaN })).toBeUndefined()
    expect(readSettingsUpdate({ streamIdleTimeoutMs: Number.MAX_SAFE_INTEGER })).toBeUndefined()
  })
})

describe('visibleModels', () => {
  const models = [
    { id: 'a', name: 'A', efforts: [] },
    { id: 'b', name: 'B', efforts: [] },
  ]

  it('treats null as no filter and an empty list as none selected', () => {
    expect(visibleModels(models, { ...defaultAntigravityAcpSettings(), enabledModelIds: null })).toHaveLength(2)
    expect(visibleModels(models, { ...defaultAntigravityAcpSettings(), enabledModelIds: [] })).toHaveLength(0)
    expect(visibleModels(models, { ...defaultAntigravityAcpSettings(), enabledModelIds: ['b'] }).map((model) => model.id)).toEqual(['b'])
  })
})

describe('registerAntigravityAcpRoutes login endpoints', () => {
  async function invokeRoute(
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
    method: string,
    path: string,
    options: { body?: unknown; origin?: string; host?: string } = {},
  ) {
    const raw = options.body === undefined ? '' : JSON.stringify(options.body)
    const req = Readable.from(raw === '' ? [] : [Buffer.from(raw, 'utf8')]) as IncomingMessage
    req.method = method
    req.url = path
    req.headers = {
      host: options.host ?? '127.0.0.1:3000',
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    }
    let statusCode = 200
    let responseBody = ''
    const res = {
      writeHead(code: number) {
        statusCode = code
        return this
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) responseBody += chunk.toString()
      },
    } as unknown as ServerResponse
    await handler(req, res)
    return { statusCode, json: JSON.parse(responseBody) as { ok: boolean; value?: Record<string, unknown>; error?: string } }
  }

  it('forwards authUrl/needsCode, avoids probing while pending, enforces same-origin on code/cancel, and completes login/code', async () => {
    let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const ctx = {
      webServer: {
        register: (entry: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) => {
          handler = entry.handler
          return () => undefined
        },
      },
    }
    const authSpy = vi.fn(async () => ({ authenticated: true }))
    const loginSpy = vi.fn(async () => ({
      started: true,
      mode: 'terminal' as const,
      authUrl: 'https://accounts.google.com/o/oauth2/auth?state=1',
      needsCode: true,
    }))
    const submitSpy = vi.fn(async () => ({ ok: true }))
    const cancelSpy = vi.fn(async () => undefined)
    let session: Record<string, unknown> | undefined = {
      pending: true,
      mode: 'terminal',
      authUrl: 'https://accounts.google.com/o/oauth2/auth?state=1',
      needsCode: true,
    }
    const harness = options({
      auth: authSpy,
      login: loginSpy,
      loginSession: () => session,
      submitLoginCode: submitSpy,
      cancelLogin: cancelSpy,
    })
    try {
      registerAntigravityAcpRoutes(ctx as never, harness.options as never)

      const start = await invokeRoute(handler, 'POST', '/antigravity-acp/api/login/start', {
        body: { mode: 'terminal', relogin: true },
        origin: 'http://127.0.0.1:3000',
      })
      expect(start.statusCode).toBe(200)
      expect(loginSpy).toHaveBeenCalledWith({ mode: 'terminal', relogin: true })
      expect(start.json.value).toEqual({
        started: true,
        mode: 'terminal',
        authUrl: 'https://accounts.google.com/o/oauth2/auth?state=1',
        needsCode: true,
      })

      const pendingStatus = await invokeRoute(handler, 'GET', '/antigravity-acp/api/login/status')
      expect(pendingStatus.statusCode).toBe(200)
      expect(pendingStatus.json.value).toMatchObject({ authenticated: false, pending: true, needsCode: true })
      expect(authSpy).not.toHaveBeenCalled()

      session = { pending: false, mode: 'protocol', error: 'rundll32 missing' }
      const failedStatus = await invokeRoute(handler, 'GET', '/antigravity-acp/api/login/status')
      expect(failedStatus.json.value).toMatchObject({ authenticated: false, pending: false, error: 'rundll32 missing' })

      const crossOriginCode = await invokeRoute(handler, 'POST', '/antigravity-acp/api/login/code', {
        body: { code: 'abc' },
        origin: 'http://evil.example',
      })
      expect(crossOriginCode.statusCode).toBe(403)

      const crossOriginCancel = await invokeRoute(handler, 'POST', '/antigravity-acp/api/login/cancel', {
        body: {},
        origin: 'http://evil.example',
      })
      expect(crossOriginCancel.statusCode).toBe(403)

      const codeOk = await invokeRoute(handler, 'POST', '/antigravity-acp/api/login/code', {
        body: { code: '4/0code' },
        origin: 'http://127.0.0.1:3000',
      })
      expect(codeOk.statusCode).toBe(200)
      expect(submitSpy).toHaveBeenCalledWith('4/0code')
      expect(authSpy).toHaveBeenCalledWith({ force: true })

      const cancelOk = await invokeRoute(handler, 'POST', '/antigravity-acp/api/login/cancel', {
        body: {},
        origin: 'http://127.0.0.1:3000',
      })
      expect(cancelOk.statusCode).toBe(200)
      expect(cancelSpy).toHaveBeenCalledTimes(1)
    } finally {
      harness.dispose()
    }
  })
})
