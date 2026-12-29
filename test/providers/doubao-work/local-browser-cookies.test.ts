import { createCipheriv, createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createDoubaoWorkBrowserCookieImporter } from '../../../src/host/providers/doubao-work/local-browser-cookies.ts'
import { registerDoubaoWorkRoutes, type DoubaoWorkRouteOptions } from '../../../src/host/providers/doubao-work/routes.ts'
import { normalizeDoubaoWorkCookie } from '../../../src/host/providers/doubao-work/token-store.ts'
import {
  DOUBAO_WORK_PROVIDER_ID,
  DOUBAO_WORK_BROWSER_COOKIE_ROUTES,
  DOUBAO_WORK_ROUTES,
  type DoubaoWorkStatusDto,
} from '../../../src/shared/doubao-work-contracts.ts'

const HOST = '127.0.0.1:3080'
const ORIGIN = 'http://127.0.0.1:3080'
const NOW_MS = Date.UTC(2026, 0, 15)
const FUTURE_MS = Date.UTC(2030, 0, 1)
const PAST_MS = Date.UTC(2020, 0, 1)
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000
const TEST_KEY = Buffer.alloc(32, 0x5a)
const DPAPI_BLOB = Buffer.from('fake-dpapi-protected-key-material')
let nonceCounter = 0

type Prefix = 'v10' | 'v11' | 'v20' | 'v12'

interface FixtureRow {
  readonly host?: string
  /** Deliberately bind the v24 prefix to another host for a negative test. */
  readonly hashHost?: string
  readonly name: string
  readonly value: string
  /** Omit for plaintext; otherwise store value encrypted with this prefix. */
  readonly prefix?: Prefix
  readonly path?: string
  readonly expiresUtc?: bigint
}

interface BrowserRootFixture {
  readonly base: string
  readonly root: string
  readonly databases: Map<string, string>
  addProfile(profile: string, rows: readonly FixtureRow[], version?: number): string
  writeInvalidDatabase(profile: string): string
}

function encrypt(value: string, prefix: Prefix, hostKey: string, version: number): Buffer {
  const nonce = Buffer.alloc(12, nonceCounter++ % 256)
  const cipher = createCipheriv('aes-256-gcm', TEST_KEY, nonce)
  const plain = version >= 24
    ? Buffer.concat([createHash('sha256').update(hostKey, 'utf8').digest(), Buffer.from(value, 'utf8')])
    : Buffer.from(value, 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([Buffer.from(prefix, 'ascii'), nonce, ciphertext, cipher.getAuthTag()])
}

function chromeExpiry(ms: number): bigint {
  return BigInt(Math.floor(ms + CHROME_EPOCH_OFFSET_MS)) * 1000n
}

function fixtureRow(input: FixtureRow, version: number): Record<string, string | Uint8Array | bigint | null> {
  const hostKey = input.host ?? 'doubao.com'
  return {
    host_key: hostKey,
    name: input.name,
    value: input.prefix === undefined ? input.value : '',
    encrypted_value: input.prefix === undefined
      ? Buffer.alloc(0)
      : encrypt(input.value, input.prefix, input.hashHost ?? hostKey, version),
    path: input.path ?? '/',
    expires_utc: input.expiresUtc ?? chromeExpiry(FUTURE_MS),
  }
}

function makeRoot(localState: 'valid' | 'missing' = 'valid'): BrowserRootFixture {
  const base = mkdtempSync(path.join(tmpdir(), 'doubao-browser-import-'))
  const root = path.join(base, 'User Data')
  mkdirSync(root, { recursive: true })
  if (localState === 'valid') {
    const protectedKey = Buffer.concat([Buffer.from('DPAPI', 'ascii'), DPAPI_BLOB])
    writeFileSync(path.join(root, 'Local State'), JSON.stringify({
      os_crypt: { encrypted_key: protectedKey.toString('base64') },
    }))
  }
  const databases = new Map<string, string>()
  return {
    base,
    root,
    databases,
    addProfile(profile, rows, version = 23) {
      const network = path.join(root, profile, 'Network')
      mkdirSync(network, { recursive: true })
      const cookiePath = path.join(network, 'Cookies')
      const database = new DatabaseSync(cookiePath)
      try {
        database.exec(
          'CREATE TABLE meta (key TEXT NOT NULL UNIQUE PRIMARY KEY, value TEXT NOT NULL); ' +
          'CREATE TABLE cookies (' +
          'host_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT, ' +
          'encrypted_value BLOB NOT NULL, path TEXT NOT NULL, expires_utc INTEGER NOT NULL)')
        database.prepare("INSERT INTO meta (key, value) VALUES ('version', ?)").run(String(version))
        const insert = database.prepare(
          'INSERT INTO cookies (host_key, name, value, encrypted_value, path, expires_utc) VALUES (?, ?, ?, ?, ?, ?)')
        for (const input of rows) {
          const row = fixtureRow(input, version)
          insert.run(row.host_key as string, row.name as string, row.value as string, row.encrypted_value as Uint8Array,
            row.path as string, row.expires_utc as bigint)
        }
      } finally {
        database.close()
      }
      databases.set(profile, cookiePath)
      return cookiePath
    },
    writeInvalidDatabase(profile) {
      const network = path.join(root, profile, 'Network')
      mkdirSync(network, { recursive: true })
      const cookiePath = path.join(network, 'Cookies')
      writeFileSync(cookiePath, 'not a sqlite database or a browser Cookie store')
      databases.set(profile, cookiePath)
      return cookiePath
    },
  }
}

function fakeDpapi() {
  const calls: Uint8Array[] = []
  const decrypt = vi.fn(async (protectedBytes: Uint8Array): Promise<Uint8Array> => {
    calls.push(new Uint8Array(protectedBytes))
    return TEST_KEY
  })
  return { calls, decrypt }
}

function makeImporter(
  roots: readonly { browser: 'chrome' | 'edge'; path: string }[],
  dpapi = fakeDpapi(),
) {
  try {
    return createDoubaoWorkBrowserCookieImporter({
      platform: 'win32',
      now: () => NOW_MS,
      userDataRoots: roots,
      decryptDpapi: dpapi.decrypt,
    })
  } catch (error) {
    throw error
  }
}

function rootInput(fixture: BrowserRootFixture, browser: 'chrome' | 'edge' = 'chrome') {
  return [{ browser, path: fixture.root } as const]
}

function requireSessionId(importer: ReturnType<typeof createDoubaoWorkBrowserCookieImporter>) {
  return importer.candidates().then((result) => {
    expect(result.candidates).toHaveLength(1)
    return result.candidates[0]!
  })
}

describe('Doubao Work local browser Cookie import', () => {
  it('keeps candidate discovery SQL free of value and ciphertext columns', () => {
    const source = readFileSync(new URL('../../../src/host/providers/doubao-work/local-browser-cookies.ts', import.meta.url), 'utf8')
    const start = source.indexOf('function readProfileMetadata')
    const end = source.indexOf('function decodeBase64', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const discovery = source.slice(start, end)
    expect(discovery).toContain("'SELECT host_key, name FROM cookies '")
    expect(discovery).not.toMatch(/SELECT[^\n]*\bvalue\b/u)
    expect(discovery).not.toContain('encrypted_value FROM cookies')
  })

  it('filters by exact domain, path and expiry, then imports a normalized header', async () => {
    const fixture = makeRoot()
    const cookiePath = fixture.addProfile('Default', [
      { name: 'sessionid', value: 'top-secret-v10-session', prefix: 'v10' },
      { host: '.doubao.com', name: 'sid_tt', value: '', prefix: 'v11' },
      { host: 'www.doubao.com', name: 'plain', value: 'plain-secret' },
      { host: 'evil-doubao.com', name: 'wrong_domain', value: 'wrong-domain-secret' },
      { host: 'doubao.com.evil.example', name: 'suffix', value: 'suffix-secret' },
      { host: '.doubao.com', name: 'wrong_path', value: 'wrong-path-secret', path: '/chat' },
      { name: 'expired', value: 'expired-secret', expiresUtc: chromeExpiry(PAST_MS) },
      { host: '.doubao.com', name: 'sessionid', value: 'expired-session-secret', expiresUtc: chromeExpiry(PAST_MS) },
    ])
    const localState = path.join(fixture.root, 'Local State')
    const databaseBefore = readFileSync(cookiePath)
    const localStateBefore = readFileSync(localState)
    const dpapi = fakeDpapi()
    const importer = makeImporter(rootInput(fixture), dpapi)

    const candidates = await importer.candidates()
    expect(candidates.supported).toBe(true)
    expect(candidates.candidates).toHaveLength(1)
    const candidate = candidates.candidates[0]!
    expect(candidate).toMatchObject({
      id: 'chrome:default',
      browser: 'chrome',
      profile: 'Default',
      cookieCount: 3,
      hasSessionCookie: true,
      encryption: 'unknown',
      locked: false,
      importable: true,
      reason: 'ready',
    })
    // Discovery is metadata-only; DPAPI is touched only after confirmation.
    expect(dpapi.calls).toHaveLength(0)

    const imported = await importer.readCredential(candidate.id)
    expect(dpapi.calls).toHaveLength(1)
    expect(Buffer.from(dpapi.calls[0]!)).toEqual(DPAPI_BLOB)
    const header = normalizeDoubaoWorkCookie(imported.cookie)
    expect(imported.cookie).toBe(header)
    expect(header).toContain('sessionid=top-secret-v10-session')
    expect(header).toContain('sid_tt=')
    expect(header).toContain('plain=plain-secret')
    for (const excluded of ['wrong-domain-secret', 'suffix-secret', 'wrong-path-secret', 'expired-secret', 'expired-session-secret']) {
      expect(header).not.toContain(excluded)
    }
    expect(readFileSync(cookiePath)).toEqual(databaseBefore)
    expect(readFileSync(localState)).toEqual(localStateBefore)
  })

  it.each(['v10', 'v11'] as const)('decrypts a supported %s AES-256-GCM Cookie', async (prefix) => {
    const fixture = makeRoot()
    fixture.addProfile('Default', [{ name: 'sessionid', value: 'supported-secret', prefix }])
    const dpapi = fakeDpapi()
    const importer = makeImporter(rootInput(fixture), dpapi)
    const candidate = await requireSessionId(importer)
    expect(candidate.importable).toBe(true)
    expect(candidate.encryption).toBe('unknown')
    expect(candidate.reason).toBe('ready')
    expect(candidate.hasSessionCookie).toBe(true)
    const imported = await importer.readCredential(candidate.id)
    expect(imported.cookie).toBe('sessionid=supported-secret')
    // Confirmation rescans instead of accepting a client-held path or value.
    expect(dpapi.decrypt).toHaveBeenCalledTimes(1)
  })

  it('verifies and removes the Chromium v24 SHA256(host_key) prefix', async () => {
    const fixture = makeRoot()
    fixture.addProfile('Default', [{ name: 'sessionid', value: 'v24-secret', prefix: 'v10' }], 24)
    const dpapi = fakeDpapi()
    const importer = makeImporter(rootInput(fixture), dpapi)
    const candidate = await requireSessionId(importer)
    expect(candidate).toMatchObject({ importable: true, reason: 'ready', encryption: 'unknown' })
    expect(dpapi.decrypt).not.toHaveBeenCalled()
    expect((await importer.readCredential(candidate.id)).cookie).toBe('sessionid=v24-secret')
  })

  it('rejects a Chromium v24 value whose domain hash does not match host_key', async () => {
    const fixture = makeRoot()
    fixture.addProfile('Default', [{
      name: 'sessionid', value: 'mismatched-v24-secret', prefix: 'v11', hashHost: 'www.doubao.com',
    }], 24)
    const importer = makeImporter(rootInput(fixture))
    const candidate = await requireSessionId(importer)
    expect(candidate).toMatchObject({ importable: true, reason: 'ready', encryption: 'unknown' })
    await expect(importer.readCredential(candidate.id)).rejects.toThrow()
  })

  it('defers v20 App-Bound and unknown-prefix detection until confirmation', async () => {
    const fixture = makeRoot()
    fixture.addProfile('Default', [{ name: 'sessionid', value: 'bound-secret', prefix: 'v20' }])
    fixture.addProfile('Profile 1', [{ name: 'sessionid', value: 'unknown-secret', prefix: 'v12' }])
    const dpapi = fakeDpapi()
    const importer = makeImporter(rootInput(fixture), dpapi)
    const result = await importer.candidates()
    expect(result.candidates).toHaveLength(2)
    expect(result.candidates[0]).toMatchObject({
      profile: 'Default', encryption: 'unknown', importable: true, reason: 'ready', cookieCount: 1,
    })
    expect(result.candidates[1]).toMatchObject({
      profile: 'Profile 1', encryption: 'unknown', importable: true, reason: 'ready', cookieCount: 1,
    })
    expect(dpapi.decrypt).not.toHaveBeenCalled()
    await expect(importer.readCredential(result.candidates[0]!.id)).rejects.toThrow(/v20 App-Bound/u)
    await expect(importer.readCredential(result.candidates[1]!.id)).rejects.toThrow(/无法识别/u)
    expect(dpapi.decrypt).not.toHaveBeenCalled()
  })

  it('rejects a profile with no session Cookie and never touches Local State', async () => {
    const fixture = makeRoot('missing')
    fixture.addProfile('Default', [{ name: 'browser_id', value: 'not-a-session' }])
    const dpapi = fakeDpapi()
    const importer = makeImporter(rootInput(fixture), dpapi)
    const candidate = await requireSessionId(importer)
    expect(candidate).toMatchObject({
      cookieCount: 1, hasSessionCookie: false, importable: false, reason: 'session-missing',
    })
    await expect(importer.readCredential(candidate.id)).rejects.toThrow()
    expect(dpapi.decrypt).not.toHaveBeenCalled()
  })

  it('keeps a Chrome session Cookie whose expires_utc is zero', async () => {
    const fixture = makeRoot('missing')
    fixture.addProfile('Default', [
      { name: 'sessionid', value: 'session-until-browser-close', expiresUtc: 0n },
      { host: 'unrelated.example', name: 'other', value: 'not-imported', expiresUtc: 0n },
    ])
    const importer = makeImporter(rootInput(fixture))
    const candidate = await requireSessionId(importer)
    expect(candidate).toMatchObject({ cookieCount: 1, importable: true, encryption: 'unknown' })
    expect((await importer.readCredential(candidate.id)).cookie).toBe('sessionid=session-until-browser-close')
  })

  it('does not read or normalize plaintext during candidate discovery', async () => {
    const fixture = makeRoot('missing')
    fixture.addProfile('Default', [{ name: 'sessionid', value: 'bad;value' }])
    const importer = makeImporter(rootInput(fixture))
    const candidate = await requireSessionId(importer)
    // Metadata proves a non-empty plaintext session exists without exposing or parsing it.
    expect(candidate).toMatchObject({ importable: true, reason: 'ready', encryption: 'unknown' })
    await expect(importer.readCredential(candidate.id)).rejects.toThrow()
  })

  it('reports missing Local State and DPAPI failures without exposing their details', async () => {
    const missing = makeRoot('missing')
    missing.addProfile('Default', [{ name: 'sessionid', value: 'missing-state-secret', prefix: 'v10' }])
    const missingImporter = makeImporter(rootInput(missing))
    const missingCandidate = await requireSessionId(missingImporter)
    expect(missingCandidate).toMatchObject({
      encryption: 'unknown', importable: true, reason: 'ready',
    })
    await expect(missingImporter.readCredential(missingCandidate.id)).rejects.not.toThrow(/missing-state-secret|Local State|doubao-browser-import-/u)

    const failed = makeRoot()
    const failedPath = failed.addProfile('Default', [{ name: 'sessionid', value: 'failed-secret', prefix: 'v11' }])
    const dpapi = {
      calls: [] as Uint8Array[],
      decrypt: vi.fn(async () => { throw new Error('protected-dpapi-secret-detail') }),
    }
    const failedImporter = makeImporter(rootInput(failed), dpapi as unknown as ReturnType<typeof fakeDpapi>)
    const failedCandidate = await requireSessionId(failedImporter)
    // Discovery cannot know DPAPI will fail without decrypting before consent.
    expect(failedCandidate).toMatchObject({ importable: true, reason: 'ready' })
    expect(JSON.stringify(failedCandidate)).not.toContain('protected-dpapi-secret-detail')
    let failure: unknown
    try { await failedImporter.readCredential(failedCandidate.id) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(Error)
    const failureText = (failure as Error).message
    expect(failureText).not.toContain('failed-secret')
    expect(failureText).not.toContain(failed.base)
    expect(failureText).not.toContain(DPAPI_BLOB.toString('base64'))
    expect(failureText).not.toContain('protected-dpapi-secret-detail')
    expect(failedPath).toContain('Cookies')
  })

  it('reports a locked database explicitly and returns no candidate for a readable profile with no matching rows', async () => {
    const fixture = makeRoot()
    const cookiePath = fixture.addProfile('Default', [{ name: 'sessionid', value: 'locked-secret', prefix: 'v10' }])
    fixture.addProfile('Profile 1', [{ host: 'unrelated.example', name: 'other', value: 'other-secret' }])
    const before = readFileSync(cookiePath)
    const lock = new DatabaseSync(cookiePath)
    try {
      lock.exec('BEGIN EXCLUSIVE')
      const importer = makeImporter(rootInput(fixture))
      const result = await importer.candidates()
      expect(result.candidates).toHaveLength(1)
      expect(result.candidates[0]).toMatchObject({
        id: 'chrome:default', cookieCount: null, encryption: 'unknown', locked: true, importable: false, reason: 'database-locked',
      })
      expect(result.candidates.map((candidate) => candidate.profile)).not.toContain('Profile 1')
      await expect(importer.readCredential('chrome:default')).rejects.toThrow()
    } finally {
      try { lock.exec('ROLLBACK') } catch { /* the read-only scan never starts a transaction */ }
      lock.close()
    }
    expect(readFileSync(cookiePath)).toEqual(before)
  })

  it('reports an unreadable database without leaking its path', async () => {
    const fixture = makeRoot()
    const cookiePath = fixture.writeInvalidDatabase('Default')
    const importer = makeImporter(rootInput(fixture))
    const candidate = await requireSessionId(importer)
    expect(candidate).toMatchObject({
      cookieCount: null, locked: false, importable: false, reason: 'database-unavailable',
    })
    expect(JSON.stringify(candidate)).not.toContain(cookiePath)
    expect(JSON.stringify(candidate)).not.toContain(fixture.base)
  })

  it('returns no candidates when no fixed browser profile has matching Cookies', async () => {
    const fixture = makeRoot()
    fixture.addProfile('Default', [{ host: 'example.com', name: 'sessionid', value: 'other-secret' }])
    const empty = makeImporter(rootInput(fixture))
    expect((await empty.candidates()).candidates).toEqual([])
    const absent = makeImporter([{ browser: 'edge', path: path.join(fixture.base, 'no-edge-profile') }])
    expect(await absent.candidates()).toEqual({ supported: true, candidates: [] })
  })

  it('deduplicates host-derived candidates and rejects arbitrary ids or paths', async () => {
    const fixture = makeRoot()
    const cookiePath = fixture.addProfile('Default', [{ name: 'sessionid', value: 'dedupe-secret', prefix: 'v10' }])
    const importer = makeImporter([...rootInput(fixture), { browser: 'chrome', path: fixture.root }])
    const result = await importer.candidates()
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]!.id).toBe('chrome:default')
    for (const id of [cookiePath, fixture.root, '../Default/Network/Cookies', 'chrome:profile-999', '']) {
      await expect(importer.readCredential(id)).rejects.toThrow()
    }
  })

  it('stays unavailable outside Windows', async () => {
    const fixture = makeRoot()
    fixture.addProfile('Default', [{ name: 'sessionid', value: 'not-windows', prefix: 'v10' }])
    const dpapi = fakeDpapi()
    const importer = createDoubaoWorkBrowserCookieImporter({
      platform: 'linux',
      now: () => NOW_MS,
      userDataRoots: rootInput(fixture),
      decryptDpapi: dpapi.decrypt,
    })
    expect(await importer.candidates()).toEqual({ supported: false, candidates: [] })
    await expect(importer.readCredential('chrome:default')).rejects.toThrow()
    expect(dpapi.decrypt).not.toHaveBeenCalled()
  })
})

interface CapturedResponse { status: number; body: Record<string, unknown> }

function fakeResponse(): { response: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 0, body: {} }
  const response = {
    statusCode: 0,
    setHeader() { return response },
    writeHead(status: number) {
      response.statusCode = status
      return response
    },
    end(raw?: string) {
      captured.status = response.statusCode
      captured.body = raw === undefined || raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>
    },
  } as unknown as ServerResponse
  return { response, captured }
}

function fakeRequest(input: { url: string; method?: string; body?: unknown }): IncomingMessage {
  const request = new Readable({
    read() {
      this.push(input.body === undefined ? null : Buffer.from(JSON.stringify(input.body)))
      this.push(null)
    },
  })
  return Object.assign(request, {
    url: input.url,
    method: input.method ?? 'GET',
    headers: { host: HOST, origin: ORIGIN },
  }) as unknown as IncomingMessage
}

function setupRoutes(importer: ReturnType<typeof createDoubaoWorkBrowserCookieImporter>) {
  const status = {
    providerId: DOUBAO_WORK_PROVIDER_ID,
    enabled: true,
    authenticated: true,
    storagePath: 'host-only-status-marker',
  } as unknown as DoubaoWorkStatusDto
  const addMany = vi.fn(async (_inputs: readonly unknown[]) => undefined)
  const ensureSynced = vi.fn(async () => undefined)
  const getStatus = vi.fn(async () => status)
  const settings = { read: vi.fn(), update: vi.fn() } as unknown as DoubaoWorkRouteOptions['settings']
  const onAccountsChanged = vi.fn(async () => undefined)
  const registrations: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
  const ctx = {
    webServer: {
      register(options: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) {
        registrations.push(options)
        return () => undefined
      },
    },
    emit: vi.fn(),
  } as unknown as Context
  registerDoubaoWorkRoutes(ctx, {
    store: { addMany } as unknown as DoubaoWorkRouteOptions['store'],
    pool: { ensureSynced } as unknown as DoubaoWorkRouteOptions['pool'],
    settings,
    getStatus,
    browserCookies: importer,
    onAccountsChanged,
  })
  const call = async (input: { route: string; method?: string; body?: unknown }): Promise<CapturedResponse> => {
    const { response, captured } = fakeResponse()
    await registrations[0]!.handler(
      fakeRequest({ url: '/doubao-work/api/' + input.route, method: input.method, body: input.body }), response)
    return captured
  }
  return { addMany, ensureSynced, getStatus, onAccountsChanged, ctx, call, status }
}

describe('Doubao Work local browser import routes', () => {
  it('separates scan and explicit confirmation, returns metadata/status only, and preserves manual import', async () => {
    const fixture = makeRoot()
    fixture.addProfile('Default', [
      { name: 'sessionid', value: 'route-session-secret', prefix: 'v10' },
      { host: 'www.doubao.com', name: 'plain', value: 'route-plain-secret' },
    ])
    const dpapi = fakeDpapi()
    const importer = makeImporter(rootInput(fixture), dpapi)
    const routes = setupRoutes(importer)

    const scan = await routes.call({ route: DOUBAO_WORK_BROWSER_COOKIE_ROUTES.candidates })
    expect(scan.status).toBe(200)
    const scanValue = scan.body.value as {
      supported: boolean; candidates: Array<{ id: string; cookieCount: number; importable: boolean; reason: string }>
    }
    expect(scanValue.supported).toBe(true)
    expect(scanValue.candidates).toHaveLength(1)
    expect(scanValue.candidates[0]).toMatchObject({ cookieCount: 2, importable: true, reason: 'ready' })
    expect(dpapi.decrypt).not.toHaveBeenCalled()
    expect(routes.addMany).not.toHaveBeenCalled()
    for (const forbidden of [fixture.base, fixture.root, 'route-session-secret', 'route-plain-secret', DPAPI_BLOB.toString('base64')]) {
      expect(JSON.stringify(scan.body)).not.toContain(forbidden)
    }

    const confirmed = await routes.call({
      route: DOUBAO_WORK_BROWSER_COOKIE_ROUTES.import,
      method: 'POST',
      body: { candidateId: scanValue.candidates[0]!.id },
    })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.value).toStrictEqual({ imported: true, status: routes.status })
    expect(routes.addMany).toHaveBeenCalledOnce()
    const inputs = routes.addMany.mock.calls[0]![0] as Array<{ cookie: string }>
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.cookie).toContain('sessionid=route-session-secret')
    expect(inputs[0]!.cookie).toContain('plain=route-plain-secret')
    expect(routes.ensureSynced).toHaveBeenCalledOnce()
    expect(routes.onAccountsChanged).toHaveBeenCalledOnce()
    expect(routes.ctx.emit).toHaveBeenCalledWith('llm/adapters-updated')
    for (const forbidden of [fixture.base, 'route-session-secret', 'route-plain-secret', DPAPI_BLOB.toString('base64')]) {
      expect(JSON.stringify(confirmed.body)).not.toContain(forbidden)
    }

    routes.addMany.mockClear()
    const manual = await routes.call({
      route: DOUBAO_WORK_ROUTES.accountsImport,
      method: 'POST',
      body: { input: 'sessionid=manual-import-secret' },
    })
    expect(manual.status).toBe(200)
    expect(routes.addMany).toHaveBeenCalledOnce()
    const manualInputs = routes.addMany.mock.calls[0]![0] as Array<{ cookie: string }>
    expect(manualInputs[0]!.cookie).toBe('sessionid=manual-import-secret')
    expect(JSON.stringify(manual.body)).not.toContain('manual-import-secret')
  })

  it('keeps a committed import successful when synchronization and status reads fail afterwards', async () => {
    const fixture = makeRoot()
    fixture.addProfile('Default', [{ name: 'sessionid', value: 'committed-secret', prefix: 'v10' }])
    const routes = setupRoutes(makeImporter(rootInput(fixture)))
    routes.ensureSynced.mockRejectedValueOnce(new Error('synthetic sync failure'))
    routes.getStatus.mockRejectedValueOnce(new Error('synthetic status failure'))
    const confirmed = await routes.call({
      route: DOUBAO_WORK_BROWSER_COOKIE_ROUTES.import,
      method: 'POST',
      body: { candidateId: 'chrome:default' },
    })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.value).toStrictEqual({ imported: true, status: null })
    expect(routes.addMany).toHaveBeenCalledOnce()
    expect(JSON.stringify(confirmed.body)).not.toContain('committed-secret')
  })

  it('rejects arbitrary paths, empty ids, and unimportable candidates without adding credentials', async () => {
    const fixture = makeRoot()
    const cookiePath = fixture.addProfile('Default', [{ name: 'browser_id', value: 'no-session-secret' }])
    const importer = makeImporter(rootInput(fixture))
    const routes = setupRoutes(importer)
    for (const body of [{ candidateId: cookiePath }, { candidateId: fixture.root }, { candidateId: '../Default/Network/Cookies' }, { candidateId: '' }, {}]) {
      const result = await routes.call({ route: DOUBAO_WORK_BROWSER_COOKIE_ROUTES.import, method: 'POST', body })
      expect(result.status).toBe(400)
      expect(JSON.stringify(result.body)).not.toContain(fixture.base)
      expect(JSON.stringify(result.body)).not.toContain('no-session-secret')
    }
    const listed = await routes.call({ route: DOUBAO_WORK_BROWSER_COOKIE_ROUTES.candidates })
    expect((listed.body.value as { candidates: Array<{ importable: boolean }> }).candidates[0]!.importable).toBe(false)
    const refused = await routes.call({
      route: DOUBAO_WORK_BROWSER_COOKIE_ROUTES.import,
      method: 'POST',
      body: { candidateId: 'chrome:default' },
    })
    expect(refused.status).toBe(400)
    expect(routes.addMany).not.toHaveBeenCalled()
  })
})
