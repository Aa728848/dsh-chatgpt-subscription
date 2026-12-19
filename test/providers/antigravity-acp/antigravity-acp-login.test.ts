import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLoginManager, extractAuthUrl, logout, probeAuth, startLogin } from '../../../src/host/providers/antigravity-acp/login.ts'
import { AcpClient, AcpError } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import { isolatedTempEnvironment } from '../../../src/host/providers/antigravity-acp/process-temp.ts'

function workspace(): { dir: string; dispose(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'acp-login-test-'))
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

const OAUTH_SERVER = [
  "import { appendFileSync } from 'node:fs'",
  'const log = process.argv[2]',
  "let buffer = ''",
  "process.stdin.on('data', (chunk) => {",
  '  buffer += chunk.toString()',
  '  let index',
  "  while ((index = buffer.indexOf('\\n')) >= 0) {",
  '    const line = buffer.slice(0, index)',
  '    buffer = buffer.slice(index + 1)',
  "    if (line === '') continue",
  '    const message = JSON.parse(line)',
  "    appendFileSync(log, JSON.stringify(message) + '\\n')",
  "    if (message.method === 'initialize') {",
  "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } }) + '\\n')",
  "    } else if (message.method === 'authenticate') {",
  "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')",
  '    }',
  '  }',
  '})',
  "process.stdin.on('end', () => process.exit(0))",
].join('\n')

const PENDING_OAUTH_SERVER = OAUTH_SERVER.replace(
  "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')",
  "setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n'), 2500)",
)

const LOGOUT_SERVER = [
  "import { appendFileSync } from 'node:fs'",
  'const log = process.argv[2]',
  "let buffer = ''",
  "process.stdin.on('data', (chunk) => {",
  '  buffer += chunk.toString()',
  '  let index',
  "  while ((index = buffer.indexOf('\\n')) >= 0) {",
  '    const line = buffer.slice(0, index)',
  '    buffer = buffer.slice(index + 1)',
  "    if (line === '') continue",
  '    const message = JSON.parse(line)',
  "    appendFileSync(log, JSON.stringify(message) + '\\n')",
  "    if (message.method === 'initialize') {",
  "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: { auth: { logout: {} } }, authMethods: [{ id: 'oauth-personal' }] } }) + '\\n')",
  "    } else if (message.method === 'logout') {",
  "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')",
  '    }',
  '  }',
  '})',
  "process.stdin.on('end', () => process.exit(0))",
].join('\n')

const TERMINAL_SERVER = [
  "import { writeFileSync } from 'node:fs'",
  "if (process.argv.includes('--login')) {",
  "  writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)))",
  "  writeFileSync(process.argv[2] + '.env', JSON.stringify({ temp: process.env.TEMP, tmp: process.env.TMP, tmpdir: process.env.TMPDIR }))",
  '  process.exit(0)',
  '}',
  OAUTH_SERVER.replace("authMethods: [{ id: 'oauth-personal' }]", "authMethods: [{ id: 'terminal-login', type: 'terminal' }]"),
].join('\n')

describe('startLogin', () => {
  it('uses the advertised OAuth method over ACP', async () => {
    const space = workspace()
    try {
      const script = join(space.dir, 'server.mjs')
      const log = join(space.dir, 'requests.ndjson')
      writeFileSync(script, OAUTH_SERVER, 'utf8')
      const result = await startLogin({ command: process.execPath, args: [script, log] })
      expect(result).toEqual({ started: true })
      const requests = readFileSync(log, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
      expect(requests.map((request) => request.method)).toEqual(['initialize', 'authenticate'])
      expect(requests[1].params).toEqual({ methodId: 'oauth-personal' })
    } finally {
      space.dispose()
    }
  })

  it('returns while the browser authorization is still pending', async () => {
    const space = workspace()
    try {
      const script = join(space.dir, 'server.mjs')
      const log = join(space.dir, 'requests.ndjson')
      writeFileSync(script, PENDING_OAUTH_SERVER, 'utf8')
      const startedAt = Date.now()
      const result = await startLogin({ command: process.execPath, args: [script, log] })
      expect(result.started).toBe(true)
      expect(Date.now() - startedAt).toBeLessThan(2_000)
      await new Promise((resolve) => setTimeout(resolve, 1_800))
    } finally {
      space.dispose()
    }
  }, 10_000)

  it('falls back to agy acp --login only for terminal authentication', async () => {
    const space = workspace()
    try {
      const script = join(space.dir, 'server.mjs')
      const log = join(space.dir, 'args.json')
      writeFileSync(script, TERMINAL_SERVER, 'utf8')
      const result = await startLogin({
        command: process.execPath,
        args: [script, log, 'acp', '--disable-telemetry'],
      })
      expect(result.started).toBe(true)
      const args = JSON.parse(readFileSync(log, 'utf8')) as string[]
      expect(args).toEqual(['acp', '--disable-telemetry', '--login'])
      const childEnv = JSON.parse(readFileSync(log + '.env', 'utf8')) as { temp: string; tmp: string; tmpdir: string }
      expect(childEnv.tmp).toBe(childEnv.temp)
      expect(childEnv.tmpdir).toBe(childEnv.temp)
      expect(childEnv.temp).toContain('antigravity-acp')
      expect(childEnv.temp).not.toBe(process.env.TEMP)
      expect(existsSync(childEnv.temp)).toBe(false)
    } finally {
      space.dispose()
    }
  })

  it('uses the advertised ACP logout method only when supported', async () => {
    const space = workspace()
    try {
      const script = join(space.dir, 'server.mjs')
      const log = join(space.dir, 'requests.ndjson')
      writeFileSync(script, LOGOUT_SERVER, 'utf8')
      const result = await logout({ command: process.execPath, args: [script, log] })
      expect(result).toEqual({ ok: true })
      const requests = readFileSync(log, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
      expect(requests.map((request) => request.method)).toEqual(['initialize', 'logout'])
    } finally {
      space.dispose()
    }
  })

  it('refuses ACP logout when the server does not advertise it', async () => {
    const space = workspace()
    try {
      const script = join(space.dir, 'server.mjs')
      writeFileSync(script, OAUTH_SERVER, 'utf8')
      const result = await logout({ command: process.execPath, args: [script, join(space.dir, 'requests.ndjson')] })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('does not advertise ACP sign-out')
    } finally {
      space.dispose()
    }
  })

  it('reports why the server failed instead of claiming sign-in started', async () => {
    const space = workspace()
    try {
      const script = join(space.dir, 'server.mjs')
      writeFileSync(script, "process.stderr.write('unsupported flag'); process.exit(3)", 'utf8')
      const result = await startLogin({ command: process.execPath, args: [script] })
      expect(result.started).toBe(false)
      expect(result.error).toContain('code 3')
    } finally {
      space.dispose()
    }
  })

  it('captures split OAuth URLs from terminal-login, keeps stdin open, and submits the pasted code', async () => {
    const space = workspace()
    const manager = createLoginManager()
    try {
      const script = join(space.dir, 'server.mjs')
      const received = join(space.dir, 'code.txt')
      const dualServer = [
        "import { writeFileSync } from 'node:fs'",
        "if (process.argv.includes('--login')) {",
        "  process.stdout.write('Open this URL:\\nhttps://accounts.google.com/o/oauth2/auth?client_id=abc')",
        "  setTimeout(() => process.stdout.write('&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz\\nThen paste the authorization code:\\n'), 25)",
        "  let buf = ''",
        "  process.stdin.setEncoding('utf8')",
        "  process.stdin.on('data', (chunk) => {",
        '    buf += chunk',
        "    if (buf.includes('\\n')) {",
        '      writeFileSync(process.argv[2], buf.trim())',
        '      process.exit(0)',
        '    }',
        '  })',
        "  process.stdin.on('end', () => {",
        "    process.stderr.write('Error: login cancelled: no authorization code was entered\\n')",
        '    process.exit(1)',
        '  })',
        '} else {',
        "  let buffer = ''",
        "  process.stdin.on('data', (chunk) => {",
        '    buffer += chunk.toString()',
        '    let index',
        "    while ((index = buffer.indexOf('\\n')) >= 0) {",
        '      const line = buffer.slice(0, index)',
        '      buffer = buffer.slice(index + 1)',
        "      if (!line) continue",
        '      const msg = JSON.parse(line)',
        "      if (msg.method === 'initialize') {",
        "        const terminalCap = msg.params?.clientCapabilities?.auth?.terminal === true",
        "        const methods = terminalCap ? [{ id: 'oauth-personal' }, { id: 'terminal-login', type: 'terminal', args: ['--login'] }] : [{ id: 'oauth-personal' }]",
        "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: methods } }) + '\\n')",
        '      }',
        '    }',
        '  })',
        "  process.stdin.on('end', () => process.exit(0))",
        '}',
      ].join('\n')
      writeFileSync(script, dualServer, 'utf8')

      const started = await manager.start({ command: process.execPath, args: [script, received] }, { relogin: true })
      expect(started.started).toBe(true)
      expect(started.mode).toBe('terminal')
      expect(started.needsCode).toBe(true)
      expect(started.authUrl).toBe('https://accounts.google.com/o/oauth2/auth?client_id=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=xyz')
      expect(manager.snapshot()?.pending).toBe(true)

      const submitted = await manager.submitCode('  4/0test-auth-code\r\n')
      expect(submitted).toEqual({ ok: true })
      expect(readFileSync(received, 'utf8')).toBe('4/0test-auth-code')
      expect(manager.snapshot()?.pending).toBe(false)
    } finally {
      await manager.dispose()
      space.dispose()
    }
  }, 10_000)

  it('retains asynchronous authenticate errors occurring after the start-up window', async () => {
    const space = workspace()
    const manager = createLoginManager()
    try {
      const script = join(space.dir, 'server.mjs')
      const lateFailServer = OAUTH_SERVER.replace(
        "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n')",
        "setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'browser launch failed' } }) + '\\n'), 1200)",
      )
      writeFileSync(script, lateFailServer, 'utf8')
      const started = await manager.start({ command: process.execPath, args: [script, join(space.dir, 'log.ndjson')] })
      expect(started.started).toBe(true)
      expect(manager.snapshot()?.pending).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(manager.snapshot()?.pending).toBe(false)
      expect(manager.snapshot()?.error).toContain('browser launch failed')
    } finally {
      await manager.dispose()
      space.dispose()
    }
  }, 10_000)

  it('cancels an active terminal-login child process cleanly', async () => {
    const space = workspace()
    const manager = createLoginManager()
    try {
      const script = join(space.dir, 'server.mjs')
      const waitServer = [
        "if (process.argv.includes('--login')) {",
        "  process.stdout.write('https://accounts.google.com/o/oauth2/auth?client_id=wait\\n')",
        '  process.stdin.resume()',
        '} else {',
        "  let buffer = ''",
        "  process.stdin.on('data', (chunk) => {",
        '    buffer += chunk.toString()',
        '    let index',
        "    while ((index = buffer.indexOf('\\n')) >= 0) {",
        '      const line = buffer.slice(0, index)',
        '      buffer = buffer.slice(index + 1)',
        '      if (!line) continue',
        '      const msg = JSON.parse(line)',
        "      if (msg.method === 'initialize') {",
        "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'terminal-login', type: 'terminal' }] } }) + '\\n')",
        '      }',
        '    }',
        '  })',
        "  process.stdin.on('end', () => process.exit(0))",
        '}',
      ].join('\n')
      writeFileSync(script, waitServer, 'utf8')
      const started = await manager.start({ command: process.execPath, args: [script, join(space.dir, 'log.ndjson')] }, { mode: 'terminal' })
      expect(started.started).toBe(true)
      expect(manager.snapshot()?.pending).toBe(true)
      await manager.cancel()
      expect(manager.snapshot()).toBeUndefined()
      const afterCancel = await manager.submitCode('late-code')
      expect(afterCancel.ok).toBe(false)
    } finally {
      await manager.dispose()
      space.dispose()
    }
  }, 10_000)

  it('marks immediate authenticate completion as alreadyAuthenticated in manager mode', async () => {
    const space = workspace()
    const manager = createLoginManager()
    try {
      const script = join(space.dir, 'server.mjs')
      writeFileSync(script, OAUTH_SERVER, 'utf8')
      const started = await manager.start({ command: process.execPath, args: [script, join(space.dir, 'log.ndjson')] })
      expect(started).toEqual({ started: true, mode: 'protocol', alreadyAuthenticated: true })
    } finally {
      await manager.dispose()
      space.dispose()
    }
  })

  it('refuses explicit terminal mode when the server does not advertise terminal-login', async () => {
    const space = workspace()
    try {
      const script = join(space.dir, 'server.mjs')
      writeFileSync(script, OAUTH_SERVER, 'utf8')
      const started = await startLogin({ command: process.execPath, args: [script, join(space.dir, 'log.ndjson')] }, { mode: 'terminal' })
      expect(started.started).toBe(false)
      expect(started.error).toContain('terminal-login')
    } finally {
      space.dispose()
    }
  })
})

describe('probeAuth', () => {
  it('reads passive auth status and tier without opening a session or returning accounts', async () => {
    const request = vi.fn(async (method: string, _params: unknown) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: {
            auth: { status: {} },
            sessionCapabilities: { options: {} },
            promptCapabilities: { image: true },
          },
          authMethods: [{ id: 'oauth-personal' }],
        }
      }
      if (method === 'auth/status') {
        return { state: 'authenticated', accounts: [{ label: 'Private', email: 'secret@example.com' }] }
      }
      if (method === 'session/options') {
        return { configOptions: [], _meta: { antigravity: { tier: { id: 't', name: 'Google AI Ultra' } } } }
      }
      throw new Error(`unexpected ${method}`)
    })
    const client = { request } as unknown as AcpClient

    const auth = await probeAuth(client)

    expect(auth).toEqual({
      authenticated: true,
      method: 'oauth-personal',
      tier: { id: 't', name: 'Google AI Ultra' },
    })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/options'])
    expect(request.mock.calls[2][1]).toEqual({ cwd: process.cwd() })
    expect(request.mock.calls[2][1]).not.toHaveProperty('mcpServers')
    const rendered = JSON.stringify(auth)
    expect(rendered).not.toContain('secret@example.com')
    expect(rendered).not.toContain('Private')
    expect(rendered).not.toContain('accounts')
  })

  it('reports unauthenticated without opening a session or disclosing accounts', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
          authMethods: [{ id: 'oauth-personal' }],
        }
      }
      if (method === 'auth/status') {
        return { state: 'unauthenticated', accounts: [{ label: 'Private', email: 'secret@example.com' }] }
      }
      throw new Error(`unexpected ${method}`)
    })
    const client = { request } as unknown as AcpClient

    const auth = await probeAuth(client)

    expect(auth).toEqual({ authenticated: false })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status'])
    expect(JSON.stringify(auth)).not.toContain('secret@example.com')
  })

  it('falls back to one legacy session when an advertised method reports method-not-found', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
          authMethods: [{ id: 'oauth-personal' }],
        }
      }
      if (method === 'auth/status') throw new AcpError('Method not found', -32601)
      if (method === 'session/new') {
        return { sessionId: 's1', _meta: { antigravity: { tier: { id: 't', name: 'Google AI Ultra' } } } }
      }
      throw new Error(`unexpected ${method}`)
    })
    const client = { request } as unknown as AcpClient

    const auth = await probeAuth(client)

    expect(auth).toEqual({
      authenticated: true,
      method: 'oauth-personal',
      tier: { id: 't', name: 'Google AI Ultra' },
    })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/new'])
    expect(request.mock.calls.filter(([method]) => method === 'initialize')).toHaveLength(1)
  })

  it('does not initialize or open a session when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const request = vi.fn(async () => { throw new Error('no request expected') })
    const client = { request } as unknown as AcpClient

    await expect(probeAuth(client, controller.signal)).resolves.toEqual({ authenticated: false })
    expect(request).not.toHaveBeenCalled()
  })
})

describe('extractAuthUrl & isolatedTempEnvironment', () => {
  it('extracts only official https OAuth URLs and strips trailing punctuation', () => {
    expect(extractAuthUrl('Visit http://accounts.google.com/o/oauth2/auth')).toBeUndefined()
    expect(extractAuthUrl('Docs: https://example.com/login')).toBeUndefined()
    expect(extractAuthUrl('Open https://accounts.google.com/o/oauth2/auth?scope=openid&state=123.')).toBe(
      'https://accounts.google.com/o/oauth2/auth?scope=openid&state=123',
    )
  })

  it('appends System32 and HOME on Windows while scrubbing secrets and preserving GNOME keyring IPC handles', () => {
    const winEnv = isolatedTempEnvironment(
      'C:\\tmp\\run-1',
      {
        Path: 'C:\\tools',
        SystemRoot: 'C:\\Windows',
        USERPROFILE: 'C:\\Users\\demo',
        OPENAI_API_KEY: 'sk-secret',
        MY_TOKEN: 'tok',
        Temp: 'C:\\old-temp',
      },
      'win32',
    )
    expect(winEnv.Path).toBe('C:\\tools;C:\\Windows\\System32')
    expect(winEnv.HOME).toBe('C:\\Users\\demo')
    expect(winEnv.OPENAI_API_KEY).toBeUndefined()
    expect(winEnv.MY_TOKEN).toBeUndefined()
    expect(winEnv.TEMP).toBe('C:\\tmp\\run-1')
    expect(winEnv.Temp).toBeUndefined()

    const linuxEnv = isolatedTempEnvironment(
      '/tmp/run-2',
      {
        GNOME_KEYRING_CONTROL: '/run/user/1000/keyring',
        GNOME_KEYRING_PID: '1234',
        GOOGLE_API_KEY: 'secret-key',
        DB_PASSWORD: 'pw',
      },
      'linux',
    )
    expect(linuxEnv.GNOME_KEYRING_CONTROL).toBe('/run/user/1000/keyring')
    expect(linuxEnv.GNOME_KEYRING_PID).toBe('1234')
    expect(linuxEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(linuxEnv.DB_PASSWORD).toBeUndefined()
  })
})
