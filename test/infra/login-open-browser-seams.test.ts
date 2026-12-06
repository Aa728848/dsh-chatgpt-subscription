/**
 * Every line needs an injectable browser opener so tests never launch a real
 * window; production still falls back to the platform default.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  // Record browser launches without executing them, so missing injection fails an
  // assertion instead of opening a window. Other commands keep their real paths.
  const inert = { on: () => inert, unref: () => inert }
  const spawn = vi.fn((command: string, ...rest: unknown[]) => (['cmd', 'open', 'xdg-open'].includes(command)
    ? inert
    : (actual.spawn as (...args: unknown[]) => unknown)(command, ...rest)))
  return { ...actual, spawn }
})
vi.mock('../../src/host/providers/kimi-code/oauth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/host/providers/kimi-code/oauth.ts')>()
  return {
    ...actual,
    beginWebLogin: vi.fn(async () => ({
      status: 'pending',
      verificationUriComplete: 'https://auth.kimi.com/device?user_code=ABCD-EFGH',
      userCode: 'ABCD-EFGH',
    })),
  }
})

const childProcess = await import('node:child_process')
const spawnSpy = vi.mocked(childProcess.spawn)
const kimiOauth = await import('../../src/host/providers/kimi-code/oauth.ts')
const { registerKimiCodeRoutes } = await import('../../src/host/providers/kimi-code/routes.ts')
const KimiStores = await import('../../src/host/providers/kimi-code/token-store.ts')

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>

function tmpFile(name: string): string {
  return path.join(os.tmpdir(), name + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json')
}

/** Register one route surface and return its handler. */
function capture(register: (ctx: Context) => void): Handler {
  const routes: Array<{ handler: Handler }> = []
  const ctx = {
    webServer: { register(route: { handler: Handler }) { routes.push(route); return () => undefined } },
    emit: () => undefined,
  } as unknown as Context
  register(ctx)
  return routes[0]!.handler
}

/** A same-origin JSON POST. */
async function post(handler: Handler, url: string): Promise<{ status: number; body: { ok: boolean } }> {
  const chunks = [Buffer.from('{}')]
  const request = {
    url,
    method: 'POST',
    headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
    on(event: string, listener: (value?: unknown) => void) {
      if (event === 'data') for (const chunk of chunks) listener(chunk)
      if (event === 'end') listener()
      return request
    },
    destroy() {},
  } as unknown as IncomingMessage
  const captured = { status: 0, body: { ok: false } as { ok: boolean } }
  const response = {
    writeHead(status: number) { captured.status = status; return response },
    end(raw?: string) { if (raw !== undefined) captured.body = JSON.parse(raw) },
  } as unknown as ServerResponse
  await handler(request, response)
  return captured
}

function kimiHandler(openBrowser?: (url: string) => void): Handler {
  return capture((ctx) => registerKimiCodeRoutes(
    ctx,
    new KimiStores.FileCredentialStore(tmpFile('kimi-seam-cred')),
    new KimiStores.FileModelSettingsStore(tmpFile('kimi-seam-models')),
    undefined,
    {
      fetchFn: (async () => Response.json({})) as unknown as typeof fetch,
      ...(openBrowser === undefined ? {} : { openBrowser }),
    },
  ))
}

/** Calls that would put a browser window in front of the user. */
function browserLaunches(): unknown[][] {
  return spawnSpy.mock.calls.filter(([command]) => ['cmd', 'open', 'xdg-open'].includes(String(command)))
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('kimi-code: /login 留着一个可注入的 opener', () => {
  it('装配注入的 opener 会被原样交给登录流程', async () => {
    const opened: string[] = []
    const result = await post(kimiHandler((url) => { opened.push(url) }), '/kimi-code/api/login')
    expect(result.status).toBe(200)

    const begin = vi.mocked(kimiOauth.beginWebLogin)
    expect(begin).toHaveBeenCalledTimes(1)
    const options = begin.mock.calls[0]![1]!
    expect(options.openBrowser).toBeTypeOf('function')
    options.openBrowser!('https://auth.kimi.com/device?user_code=ABCD-EFGH')
    expect(opened).toEqual(['https://auth.kimi.com/device?user_code=ABCD-EFGH'])
    expect(browserLaunches()).toEqual([])
  })

  it('装配不注入时 opener 就是 undefined，生产仍由 oauth.ts 的平台实现来开', async () => {
    // Production passes no opener, so the injected value stays undefined and the flow
    // uses its platform default.
    const result = await post(kimiHandler(), '/kimi-code/api/login')
    expect(result.status).toBe(200)
    const options = vi.mocked(kimiOauth.beginWebLogin).mock.calls[0]![1]!
    expect(options.openBrowser).toBeUndefined()

    kimiOauth.openBrowser('https://auth.kimi.com/device?user_code=ABCD-EFGH')
    expect(browserLaunches()).toHaveLength(1)
  })
})
