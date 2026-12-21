import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  ManagedCredentialStore,
  isExpired,
  parseCredentialFile,
  registerWorkBuddyPreferenceStore,
  scanCredentials,
  workBuddyAccountId,
  type WorkBuddyCredentials,
} from '../../../src/host/providers/workbuddy/token-store.ts'
import { createWorkBuddyStore, memoryManagedBackend } from '../../support/workbuddy-fixtures.ts'
import {
  FALLBACK_MODELS,
  groupWorkBuddyModelsByVendor,
  modelsForRegion,
  resolveWorkBuddyModel,
  workBuddyModelVendor,
  type WorkBuddyModelEntry,
} from '../../../src/host/providers/workbuddy/model-catalog.ts'
import {
  ERROR_CODE,
  backendForDomain,
  isIntlDomain,
  regionForDomain,
  refreshSourceForDomain,
} from '../../../src/host/providers/workbuddy/types.ts'
import {
  DEFAULT_OUTBOUND_SETTING,
  OUTBOUND_IDENTITY_VERSION,
} from '../../../src/host/providers/workbuddy/outbound-identity.ts'
import {
  WORKBUDDY_MESSAGES_REGIONS,
  WORKBUDDY_RESTRICTED_ACCOUNT_CODE,
  liveWorkBuddyModelCooldowns,
  workBuddyModelRoute,
} from '../../../src/shared/workbuddy-contracts.ts'
import type { WorkBuddyPoolStateDto } from '../../../src/shared/workbuddy-contracts.ts'
import type { PoolStorageDto } from '../../../src/shared/contracts.ts'

const temporaryDirs: string[] = []

/** Build an unsigned JWT-shaped token carrying the claims under test. */
function jwtToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8')
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.signature`
}

async function makeAuthDir(files: Record<string, unknown | string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-auth-'))
  temporaryDirs.push(dir)
  for (const [name, value] of Object.entries(files)) {
    const body = typeof value === 'string' ? value : JSON.stringify(value)
    await fs.writeFile(path.join(dir, name), body, 'utf8')
  }
  return dir
}

function credentialFile(options: {
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  domain?: string
  uid?: string
  nickname?: string
  uin?: string
} = {}): unknown {
  return {
    account: {
      uid: options.uid ?? 'uid-1',
      nickname: options.nickname ?? 'tester',
      uin: options.uin ?? '100000000001',
      type: 'personal',
    },
    auth: {
      accessToken: options.accessToken ?? 'token-abc',
      refreshToken: options.refreshToken ?? 'refresh-abc',
      expiresAt: options.expiresAt ?? Date.now() + 3_600_000,
      domain: options.domain ?? 'copilot.tencent.com',
    },
  }
}

afterEach(async () => {
  for (const dir of temporaryDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('WorkBuddy region resolution', () => {
  it('routes .ai domains to the international backend and everything else domestic', () => {
    expect(isIntlDomain('www.workbuddy.ai')).toBe(true)
    expect(isIntlDomain('www.codebuddy.ai')).toBe(true)
    expect(isIntlDomain('copilot.tencent.com')).toBe(false)
    expect(isIntlDomain('')).toBe(false)

    expect(backendForDomain('www.workbuddy.ai')).toBe('https://www.workbuddy.ai')
    expect(backendForDomain('www.codebuddy.ai')).toBe('https://www.codebuddy.ai')
    expect(backendForDomain('copilot.tencent.com')).toBe('https://copilot.tencent.com')
    expect(backendForDomain('www.codebuddy.cn')).toBe('https://copilot.tencent.com')
  })

  it('classifies the region and picks the matching refresh source', () => {
    expect(regionForDomain('www.workbuddy.ai')).toBe('intl')
    expect(regionForDomain('copilot.tencent.com')).toBe('cn')
    // Measured: only the workbuddy.ai apex uses the `workbuddy` marker.
    expect(refreshSourceForDomain('www.workbuddy.ai')).toBe('workbuddy')
    expect(refreshSourceForDomain('www.codebuddy.ai')).toBe('plugin')
    expect(refreshSourceForDomain('copilot.tencent.com')).toBe('plugin')
  })
})

describe('WorkBuddy credential parsing', () => {
  it('reads the fields the plugin needs and derives the backend', () => {
    const parsed = parseCredentialFile(credentialFile({ domain: 'www.workbuddy.ai' }), '/tmp/a.info', 42)
    expect(parsed.accessToken).toBe('token-abc')
    expect(parsed.refreshToken).toBe('refresh-abc')
    expect(parsed.region).toBe('intl')
    expect(parsed.backend).toBe('https://www.workbuddy.ai')
    expect(parsed.uid).toBe('uid-1')
    expect(parsed.nickname).toBe('tester')
    expect(parsed.uin).toBe('100000000001')
    expect(parsed.sourceFile).toBe('/tmp/a.info')
    expect(parsed.sourceMtimeMs).toBe(42)
  })

  it('rejects a payload without an auth block or an access token', () => {
    expect(() => parseCredentialFile({ account: {} }, '/tmp/a.info')).toThrow(/auth block/)
    expect(() => parseCredentialFile({ auth: { refreshToken: 'r' } }, '/tmp/a.info')).toThrow(/access token/)
    expect(() => parseCredentialFile(null, '/tmp/a.info')).toThrow(/not an object/)
  })

  it('treats a token as expired one minute early', () => {
    const now = Date.now()
    expect(isExpired({ expiresAt: now + 120_000 } as any, now)).toBe(false)
    expect(isExpired({ expiresAt: now + 30_000 } as any, now)).toBe(true)
    // A credential that reports no expiry is not treated as expired.
    expect(isExpired({ expiresAt: 0 } as any, now)).toBe(false)
  })
})

describe('WorkBuddy credential scanning', () => {
  it('prefers the canonical desktop file over timestamped snapshots', async () => {
    const dir = await makeAuthDir({
      'workbuddy-desktop.2026-09-10T04-35-05-729Z.123.info': credentialFile({ accessToken: 'snapshot', expiresAt: Date.now() + 9_000_000 }),
      'workbuddy-desktop.info': credentialFile({ accessToken: 'live', expiresAt: Date.now() + 1_000_000 }),
    })
    const found = await scanCredentials(dir)
    expect(found.map((c) => c.accessToken)).toEqual(['live', 'snapshot'])
  })

  it('breaks a tie among snapshots by remaining validity', async () => {
    const dir = await makeAuthDir({
      'workbuddy-desktop.2026-01-01T00-00-00-000Z.1.info': credentialFile({ accessToken: 'older', expiresAt: Date.now() + 1_000_000 }),
      'workbuddy-desktop.2026-02-01T00-00-00-000Z.2.info': credentialFile({ accessToken: 'newer', expiresAt: Date.now() + 5_000_000 }),
    })
    const found = await scanCredentials(dir)
    expect(found.map((c) => c.accessToken)).toEqual(['newer', 'older'])
  })

  it('skips malformed files instead of failing the whole scan', async () => {
    const dir = await makeAuthDir({
      'broken.info': '{not json',
      'no-token.info': JSON.stringify({ auth: { refreshToken: 'x' } }),
      'good.info': credentialFile({ accessToken: 'good' }),
    })
    const found = await scanCredentials(dir)
    expect(found.map((c) => c.accessToken)).toEqual(['good'])
  })

  it('returns an empty list for a missing directory rather than throwing', async () => {
    expect(await scanCredentials(path.join(os.tmpdir(), 'wb-does-not-exist-xyz'))).toEqual([])
  })

  it('caches a scan but re-reads when forced', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': credentialFile({ accessToken: 'first' }) })
    const file = path.join(dir, 'workbuddy-desktop.info')
    const store = createWorkBuddyStore(dir, 60_000)
    expect((await store.read())?.accessToken).toBe('first')

    // The change detector compares mtimes, and a filesystem timestamp is coarse: two writes inside one
    // tick are recorded with the SAME value, so a rewrite that lands in the same tick as the scan is
    // invisible to it. The rewrite therefore states its modification time explicitly instead of racing the
    // clock - the behaviour under test (a file the store can SEE changed is rescanned without `force`) is
    // unchanged.
    const scannedAt = (await fs.stat(file)).mtimeMs
    await fs.writeFile(file, JSON.stringify(credentialFile({ accessToken: 'second' })), 'utf8')
    await fs.utimes(file, new Date(scannedAt + 5_000), new Date(scannedAt + 5_000))
    // The cached read notices the file changed and rescans on its own.
    expect((await store.read())?.accessToken).toBe('second')

    await fs.writeFile(file, JSON.stringify(credentialFile({ accessToken: 'third' })), 'utf8')
    expect((await store.read({ force: true }))?.accessToken).toBe('third')
  })

  it('reports no credential for an empty directory', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    expect(await store.read()).toBeNull()
  })

  it('deduplicates snapshots and selects a requested China or international account', async () => {
    const dir = await makeAuthDir({
      'cn-live.info': credentialFile({ accessToken: 'cn-live', uid: 'cn-user', domain: 'copilot.tencent.com', expiresAt: Date.now() + 5_000_000 }),
      'cn-old.info': credentialFile({ accessToken: 'cn-old', uid: 'cn-user', domain: 'copilot.tencent.com', expiresAt: Date.now() + 1_000_000 }),
      'intl-live.info': credentialFile({ accessToken: 'intl-live', uid: 'intl-user', domain: 'www.workbuddy.ai', expiresAt: Date.now() + 4_000_000 }),
    })
    const store = createWorkBuddyStore(dir)
    const accounts = await store.list()
    expect(accounts).toHaveLength(2)
    expect(accounts.map(workBuddyAccountId)).toEqual(['cn:cn-user', 'intl:intl-user'])
    expect((await store.read({ accountId: 'intl:intl-user' }))?.accessToken).toBe('intl-live')
    expect(await store.read({ accountId: 'intl:missing' })).toBeNull()
  })
})

describe('WorkBuddy managed credential store', () => {
  it('adds, replaces, and deletes credentials through the encrypted backend contract', async () => {
    let value: any = null
    const backend = {
      load: async () => value === null ? null : structuredClone(value),
      save: async (next: any) => { value = structuredClone(next) },
      clear: async () => { value = null },
    }
    const managed = new ManagedCredentialStore(path.join(os.tmpdir(), `wb-managed-${Date.now()}.json`), backend)
    const first = parseCredentialFile(credentialFile({ uid: 'managed-user', accessToken: 'first' }), '/tmp/a.info', 1)
    first.source = 'managed'
    first.sourceFile = ''
    await managed.add(first)
    expect((await managed.list())[0]?.accessToken).toBe('first')
    await managed.add({ ...first, accessToken: 'second' })
    expect(await managed.list()).toHaveLength(1)
    expect((await managed.list())[0]?.accessToken).toBe('second')
    expect(await managed.delete('cn:managed-user')).toBe(true)
    expect(await managed.list()).toEqual([])
  })

  it('keys a login-only credential and the IDE file for one account to the same id', async () => {
    // The reported defect: browser login returns a display name with no uid,
    // while the IDE's own file for the same account carries the uuid. Keying
    // the login on the name produced a second account row for one account.
    const uuid = 'd5721ab0-4d3a-42b4-ade1-f80f7381e2ca'
    const dir = await makeAuthDir({
      'workbuddy-desktop.info': {
        account: { uid: uuid, nickname: '快跑', uin: '330101607075' },
        auth: { accessToken: 'file-token', domain: 'copilot.tencent.com', expiresAt: Date.now() + 3_600_000 },
      },
    })
    let value: any = null
    const backend = {
      load: async () => value === null ? null : structuredClone(value),
      save: async (next: any) => { value = structuredClone(next) },
      clear: async () => { value = null },
    }
    const managed = new ManagedCredentialStore(path.join(os.tmpdir(), `wb-dedupe-${Date.now()}.json`), backend)
    // Exactly what the login path hands over: a token whose claims name the
    // account, and the display name the response did carry.
    await managed.add({
      accessToken: jwtToken({ sub: uuid, preferred_username: '快跑' }),
      refreshToken: 'login-refresh',
      expiresAt: Date.now() + 3_600_000,
      region: 'cn',
      domain: 'copilot.tencent.com',
      backend: 'https://copilot.tencent.com',
      nickname: '快跑',
      sourceFile: '',
      sourceMtimeMs: 0,
      source: 'managed',
    })
    const store = new FileCredentialStore(dir, 60_000, managed)
    const accounts = await store.list()
    // One account, keyed by the uuid both paths agree on.
    expect(accounts).toHaveLength(1)
    expect(accounts.map(workBuddyAccountId)).toEqual([`cn:${uuid}`])
  })

  it('recovers the uid of a managed row stored under a display name', async () => {

    // own token, which is what lets the heal re-key it without re-login.
    const uuid = '1fb74d2b-3883-43b2-a3a3-417e04e49531'
    let value: any = {
      version: 1,
      accounts: [{
        accessToken: jwtToken({ sub: uuid, preferred_username: 'cchen2422@gmail.com' }),
        refreshToken: 'refresh',
        expiresAt: Date.now() + 3_600_000,
        region: 'intl',
        domain: 'www.workbuddy.ai',
        backend: 'https://www.workbuddy.ai',
        uid: 'cchen2422@gmail.com',
        nickname: 'cchen2422@gmail.com',
        sourceFile: '',
        sourceMtimeMs: 0,
        source: 'managed',
      }],
    }
    const backend = {
      load: async () => structuredClone(value),
      save: async (next: any) => { value = structuredClone(next) },
      clear: async () => { value = null },
    }
    const managed = new ManagedCredentialStore(path.join(os.tmpdir(), `wb-heal-${Date.now()}.json`), backend)
    const healed = (await managed.list())[0]!
    expect(healed.uid).toBe(uuid)
    expect(healed.nickname).toBe('cchen2422@gmail.com')
    expect(workBuddyAccountId(healed)).toBe(`intl:${uuid}`)
  })

  it('reuses a cached managed account instead of statting an empty source path', async () => {
    let value: any = null
    const backend = {
      load: async () => value === null ? null : structuredClone(value),
      save: async (next: any) => { value = structuredClone(next) },
      clear: async () => { value = null },
    }
    const managed = new ManagedCredentialStore(path.join(os.tmpdir(), `wb-cache-${Date.now()}.json`), backend)
    const credential = parseCredentialFile(credentialFile({ uid: 'cache-user' }), '/tmp/a.info', 1)
    await managed.add({ ...credential, source: 'managed', sourceFile: '' })
    const store = new FileCredentialStore(await makeAuthDir({}), 60_000, managed)
    const first = await store.read({ accountId: 'cn:cache-user' })
    await managed.delete('cn:cache-user')
    const cached = await store.read({ accountId: 'cn:cache-user' })
    expect(first?.uid).toBe('cache-user')
    expect(cached?.uid).toBe('cache-user')
  })
})
describe('WorkBuddy credential refresh bookkeeping', () => {
  async function managedCredential(store: FileCredentialStore, expiresAt: number): Promise<WorkBuddyCredentials> {
    const parsed = parseCredentialFile(credentialFile({ expiresAt }), '')
    const credentials: WorkBuddyCredentials = { ...parsed, source: 'managed', sourceFile: '', sourceMtimeMs: 0 }
    await store.addManaged(credentials)
    return (await store.read({ force: true, accountId: workBuddyAccountId(credentials) }))!
  }

  it('never refreshes or rewrites a desktop-owned credential', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': credentialFile({ expiresAt: Date.now() - 1000 }) })
    const file = path.join(dir, 'workbuddy-desktop.info')
    const before = await fs.readFile(file, 'utf8')
    const store = createWorkBuddyStore(dir)
    const stale = (await store.read())!
    let calls = 0

    await expect(store.ensureFresh(stale, async (current) => {
      calls += 1
      return { ...current, accessToken: 'refreshed', refreshToken: 'rotated', expiresAt: Date.now() + 3_600_000 }
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })

    expect(calls).toBe(0)
    expect(await fs.readFile(file, 'utf8')).toBe(before)
  })

  it('adopts a newer generation the desktop client already wrote without refreshing', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': credentialFile({ expiresAt: Date.now() - 1000 }) })
    const store = createWorkBuddyStore(dir)
    const stale = (await store.read())!
    await fs.writeFile(path.join(dir, 'workbuddy-desktop.info'), JSON.stringify(credentialFile({
      accessToken: 'desktop-at-2', refreshToken: 'desktop-rt-2', expiresAt: Date.now() + 3_600_000,
    })), 'utf8')
    let calls = 0

    const fresh = await store.ensureFresh(stale, async (current) => {
      calls += 1
      return current
    })

    expect(calls).toBe(0)
    expect(fresh.accessToken).toBe('desktop-at-2')
    expect(fresh.refreshToken).toBe('desktop-rt-2')
  })

  it('shares one refresh between concurrent callers for a plugin-owned credential', async () => {
    const store = createWorkBuddyStore(await makeAuthDir({}))
    const stale = await managedCredential(store, Date.now() - 1000)
    let calls = 0
    const refresh = async (current: WorkBuddyCredentials) => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { ...current, accessToken: `refreshed-${calls}`, refreshToken: `rotated-${calls}`, expiresAt: Date.now() + 3_600_000 }
    }

    const [a, b] = await Promise.all([
      store.ensureFresh(stale, refresh),
      store.ensureFresh(stale, refresh),
    ])
    // The refresh token rotates, so two refreshes would invalidate each other.
    expect(calls).toBe(1)
    expect(a.accessToken).toBe(b.accessToken)
    expect(a.refreshToken).toBe('rotated-1')
  })

  it('moves a waiting store instance cache to the shared committed generation', async () => {
    const dir = await makeAuthDir({})
    const managed = new ManagedCredentialStore(path.join(dir, 'managed.json'), memoryManagedBackend())
    const first = new FileCredentialStore(dir, 15_000, managed)
    const second = new FileCredentialStore(dir, 15_000, managed)
    const parsed = parseCredentialFile(credentialFile({ expiresAt: Date.now() - 1000 }), '')
    await first.addManaged({ ...parsed, source: 'managed', sourceFile: '', sourceMtimeMs: 0 })
    const one = (await first.read())!
    const two = (await second.read())!
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const began = new Promise<void>((resolve) => { started = resolve })
    const refresh = async (current: WorkBuddyCredentials) => {
      calls += 1
      started()
      await gate
      return { ...current, accessToken: 'shared-at', refreshToken: 'shared-rt', expiresAt: Date.now() + 3_600_000 }
    }

    const a = first.ensureFresh(one, refresh)
    const b = second.ensureFresh(two, refresh)
    await began
    release()
    const [freshA, freshB] = await Promise.all([a, b])

    expect(calls).toBe(1)
    expect(freshA.refreshToken).toBe('shared-rt')
    expect(freshB.refreshToken).toBe('shared-rt')
    expect((await second.read({ accountId: workBuddyAccountId(one) }))?.refreshToken).toBe('shared-rt')
  })

  it('does not refresh a credential that is still valid', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': credentialFile({ expiresAt: Date.now() + 3_600_000 }) })
    const store = createWorkBuddyStore(dir)
    const current = (await store.read())!
    let calls = 0
    await store.ensureFresh(current, async (c) => { calls += 1; return c })
    expect(calls).toBe(0)
  })
})

describe('WorkBuddy model settings store', () => {
  it('returns the shipped defaults when the file is absent', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-set-')), 'models.json')
    const store = new FileModelSettingsStore(file)
    const settings = await store.read()
    expect(settings.enabled).toBe(true)
    expect(settings.defaultReasoningEffort).toBeNull()
    expect(settings.selectedAccountId).toBeNull()
    expect(settings.modelRules).toEqual([])
    expect(settings.preferExpiringCredits).toBe(false)
    expect(settings.enabledModelIds.length).toBeGreaterThan(0)
  })

  it('round-trips an update and merges context overrides', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-set-')), 'models.json')
    const store = new FileModelSettingsStore(file)
    await store.updateSettings({ enabledModelIds: ['glm-5.3'], defaultReasoningEffort: 'high', contextWindowOverrides: { 'glm-5.3': 500_000 } })
    await store.updateSettings({ contextWindowOverrides: { 'kimi-k3': 300_000 } })
    const settings = await store.read()
    expect(settings.enabledModelIds).toEqual(['glm-5.3'])
    expect(settings.defaultReasoningEffort).toBe('high')
    expect(settings.contextWindowOverrides).toEqual({ 'glm-5.3': 500_000, 'kimi-k3': 300_000 })

    // `null` is the restore-default patch: it deletes the key on disk rather
    // than storing a null the card would have to special-case.
    const restored = await store.updateSettings({ contextWindowOverrides: { 'glm-5.3': null, 'kimi-k3': 400_000 } })
    expect(restored.contextWindowOverrides).toEqual({ 'kimi-k3': 400_000 })
    expect((await store.read()).contextWindowOverrides).toEqual({ 'kimi-k3': 400_000 })
  })

  it('ignores an unknown reasoning level on disk', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-set-'))
    const file = path.join(dir, 'models.json')
    await fs.writeFile(file, JSON.stringify({ defaultReasoningEffort: 'nonsense' }), 'utf8')
    expect((await new FileModelSettingsStore(file).read()).defaultReasoningEffort).toBeNull()
  })

  it('round-trips model rules and the expiring-credit preference', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-set-')), 'models.json')
    const store = new FileModelSettingsStore(file)
    const rule = { id: 'rule-1', name: 'Expensive', mode: 'deny' as const, modelIds: ['model-a'], accountIds: ['cn:u1'] }
    await store.updateSettings({ modelRules: [rule], preferExpiringCredits: true })
    expect((await new FileModelSettingsStore(file).read()).modelRules).toEqual([rule])
    expect((await new FileModelSettingsStore(file).read()).preferExpiringCredits).toBe(true)
  })
})

describe('WorkBuddy outbound identity document migration', () => {
  it('rewrites a legacy cli document once, marker included', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-set-')), 'models.json')
    await fs.writeFile(file, JSON.stringify({ outboundIdentity: 'cli' }), 'utf8')
    const first = await new FileModelSettingsStore(file).read()
    expect(first.outboundIdentity).toBe(DEFAULT_OUTBOUND_SETTING)
    expect(first.outboundIdentityVersion).toBe(OUTBOUND_IDENTITY_VERSION)
    const stored = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
    expect(stored.outboundIdentity).toBe(DEFAULT_OUTBOUND_SETTING)
    expect(stored.outboundIdentityVersion).toBe(OUTBOUND_IDENTITY_VERSION)

    // The marker is on disk now, so a second read has nothing left to write.
    const before = await fs.readFile(file, 'utf8')
    await new FileModelSettingsStore(file).read()
    expect(await fs.readFile(file, 'utf8')).toBe(before)
  })

  it('keeps a cli that was pinned after the migration', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-set-')), 'models.json')
    await fs.writeFile(file, JSON.stringify({
      outboundIdentity: 'cli',
      outboundIdentityVersion: OUTBOUND_IDENTITY_VERSION,
    }), 'utf8')
    const settings = await new FileModelSettingsStore(file).read()
    expect(settings.outboundIdentity).toBe('cli')
  })

  it('stamps the marker without disturbing any other stored setting', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-set-')), 'models.json')
    await fs.writeFile(file, JSON.stringify({ enabledModelIds: ['glm-5.3'], defaultReasoningEffort: 'high' }), 'utf8')
    const settings = await new FileModelSettingsStore(file).read()
    expect(settings.outboundIdentity).toBe(DEFAULT_OUTBOUND_SETTING)
    const stored = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
    expect(stored.outboundIdentityVersion).toBe(OUTBOUND_IDENTITY_VERSION)
    expect(stored.enabledModelIds).toEqual(['glm-5.3'])
    expect(stored.defaultReasoningEffort).toBe('high')
  })

  it('carries an explicit identity across the first write', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-set-')), 'models.json')
    await fs.writeFile(file, JSON.stringify({ outboundIdentity: 'vscode' }), 'utf8')
    const updated = await new FileModelSettingsStore(file).updateSettings({ enabled: false })
    expect(updated.outboundIdentity).toBe('vscode')
    expect(updated.outboundIdentityVersion).toBe(OUTBOUND_IDENTITY_VERSION)
  })
})

describe('WorkBuddy line-private pool contracts', () => {
  it('keeps account x model parks on the line DTO and drops lifted ones', () => {
    const parks = [
      { model: 'glm-5.3', cooldownUntil: 200 },
      { model: 'kimi-k3', cooldownUntil: 50 },
    ]
    expect(liveWorkBuddyModelCooldowns(parks, 100)).toEqual([{ model: 'glm-5.3', cooldownUntil: 200 }])
    expect(liveWorkBuddyModelCooldowns(undefined, 100)).toEqual([])
  })

  it('freezes the codes the pool, the mapper and the card all name', () => {
    expect(WORKBUDDY_RESTRICTED_ACCOUNT_CODE).toBe(11140)
    expect(ERROR_CODE.ACCOUNT_RESTRICTED).toBe(11140)
    // The neighbouring codes must keep their meanings: an account bar is not a
    // wrong-region model and not a usage window.
    expect(ERROR_CODE.RATE_LIMITED).toBe(6004)
    expect(ERROR_CODE.MODEL_UNAVAILABLE).toBe(11102)
  })

  it('routes each model family to its wire protocol on both deployments', () => {
    expect(workBuddyModelRoute('claude-opus-5.5', 'cn')).toEqual({
      model: 'claude-opus-5.5',
      region: 'cn',
      protocol: 'anthropic-messages',
      reasoning: 'anthropic-thinking',
    })
    expect(workBuddyModelRoute('claude-opus-5.5', 'intl').protocol).toBe('anthropic-messages')
    expect(workBuddyModelRoute('gpt-6-astra', 'intl')).toMatchObject({ protocol: 'responses', reasoning: 'responses-reasoning' })
    expect(workBuddyModelRoute('gemini-3.8-flash', 'intl')).toMatchObject({ protocol: 'generate-content', reasoning: 'gemini-thinking' })
    expect(workBuddyModelRoute('glm-5.3', 'cn')).toMatchObject({ protocol: 'chat-completions', reasoning: 'chat-effort' })
    expect(workBuddyModelRoute('glm-5.3', 'intl').protocol).toBe('chat-completions')
    // Dynamic aliases and unknown ids stay on the original Chat path; a family
    // prefix is exact, not a loose substring or a suffix.
    for (const id of ['default-model', 'fast-model', 'not-gpt-6', 'gemini', 'claude']) {
      expect(workBuddyModelRoute(id, 'intl').protocol, id).toBe('chat-completions')
    }
    expect(WORKBUDDY_MESSAGES_REGIONS).toEqual(['cn', 'intl'])
  })
})

describe('WorkBuddy fallback catalog', () => {
  it('carries the gateway-reported context windows, not vendor guesses', () => {
    // The gateway reports both GLM-5.3 and Kimi K3 at 1M; vendor guesses of 200K/256K are wrong.
    expect(resolveWorkBuddyModel('glm-5.3').contextWindow).toBe(1_000_000)
    expect(resolveWorkBuddyModel('kimi-k3').contextWindow).toBe(1_000_000)
  })

  it('distinguishes the served default from the model maximum', () => {
    // The gateway serves deepseek-v4.1-flash at 300K by default while allowing
    // 1M; DSH must size its overflow decisions against the served default.
    const entry = resolveWorkBuddyModel('deepseek-v4.1-flash')
    expect(entry.contextWindow).toBe(300_000)
    expect(entry.maxContextWindow).toBe(1_000_000)
  })

  it('records the per-model reasoning ladder and image support', () => {
    expect(resolveWorkBuddyModel('glm-5.3').reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(resolveWorkBuddyModel('gpt-6-astra').reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    // A model the gateway describes with only `{ effort }` accepts the standard
    // three, not every level this route can name: shipping the wide set put
    // `minimal`/`xhigh` in DSH's picker on models that have neither.
    expect(resolveWorkBuddyModel('deepseek-v4.1-flash').reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(resolveWorkBuddyModel('deepseek-v4.1-flash').defaultReasoningEffort).toBe('high')
    expect(resolveWorkBuddyModel('glm-5.3').supportsImage).toBe(true)
    expect(resolveWorkBuddyModel('kimi-k2-thinking').supportsImage).toBe(false)
  })

  it('resolves every model default onto a level its own ladder exposes', () => {
    // The transcribed table keeps the gateway's own `effort` value verbatim (`medium` for a dozen entries
    // that expose only low/high/max), and the gateway itself routes such a value onto the nearest rung.
    // Resolution is the choke point that guarantees what reaches a request is a real level: a default
    // outside the ladder would otherwise be dropped, leaving the request with no `reasoning_effort` and
    // the model with empty reasoning.
    const violations = FALLBACK_MODELS
      .map((model) => resolveWorkBuddyModel(model.id))
      .filter((model) => model.defaultReasoningEffort !== null
        && !model.reasoningEfforts.includes(model.defaultReasoningEffort))
    expect(violations).toEqual([])
    // The 2026-11-16 transcription needs no convergence at all — every published
    // default is already a rung of its own ladder — so the rule is exercised on
    // the shape the live catalog can still produce: the gateway names `medium`
    // for a model that exposes only low/high/max.
    const declared: WorkBuddyModelEntry = {
      ...resolveWorkBuddyModel('kimi-k2.8-preview'),
      id: 'effort-only',
      reasoningEfforts: ['low', 'high', 'max'],
      defaultReasoningEffort: 'medium',
    }
    expect(declared.defaultReasoningEffort).toBe('medium')
    expect(resolveWorkBuddyModel('effort-only', [declared]).defaultReasoningEffort).toBe('high')
  })

  it('filters the catalog by region, since a wrong-region call is a 400', () => {
    const cn = modelsForRegion('cn').map((m) => m.id)
    const intl = modelsForRegion('intl').map((m) => m.id)
    // Both directions are real: intl serves Grok-4.7 where cn does not, and cn
    // serves Hunyuan 4 proper (`hy4std`) where intl still has only the preview.
    expect(intl).toContain('grok-4.7')
    expect(cn).not.toContain('grok-4.7')
    expect(cn).toContain('hy4std')
    expect(intl).not.toContain('hy4std')
    expect(intl).toContain('hy4-preview')
    expect(cn).not.toContain('hy4-preview')
    // The 2026-11-16 read retired `hy3-x`/`hy4free` outright, moved `hy3` to
    // intl-only, and added the cn-only `hy4flash` pair.
    expect(intl).toContain('hy3')
    expect(cn).not.toContain('hy3')
    expect(cn).not.toContain('hy3-x')
    expect(cn).not.toContain('hy4free')
    expect(cn).toContain('hy4flash')
    expect(cn).toContain('hy4flash-free')
    expect(intl).not.toContain('hy4flash')
    // Both regions serve GLM-5.3-Flash; asking a region for a model it dropped
    // is the 400 `code 11102` this filter exists to avoid.
    expect(intl).toContain('glm-5.3-flash')
    expect(cn).toContain('glm-5.3-flash')
    expect(intl).toContain('kimi-k3')
    expect(cn).toContain('kimi-k3-1')
  })

  it('reconciles a model the two regions serve with different figures', () => {
    // One entry has to cover both regions, so where the live `/v3/config` reads
    // disagree the smaller served default and the smaller output cap win: this
    // route sends no explicit context length, and over-declaring either figure
    // is a request the gateway rejects, while under-declaring only compresses a
    // conversation earlier than needed and stays overridable per model.
    const flash = resolveWorkBuddyModel('glm-5.3-flash')
    expect(flash.contextWindow).toBe(300000)
    expect(flash.maxContextWindow).toBe(1000000)
    expect(flash.maxTokens).toBe(32000)
    expect(resolveWorkBuddyModel('glm-5.3').maxTokens).toBe(48000)
    expect(resolveWorkBuddyModel('glm-5.2').maxTokens).toBe(48000)
    // Two rows that gained a second region with a larger served default: the
    // smaller default is the window both backends honour.
    expect(resolveWorkBuddyModel('minimax-m3.1-flash').contextWindow).toBe(300000)
    expect(resolveWorkBuddyModel('minimax-m3.1-flash').maxContextWindow).toBe(1000000)
    expect(resolveWorkBuddyModel('kimi-k3.1-pro').contextWindow).toBe(300000)
    expect(resolveWorkBuddyModel('kimi-k3.1-pro').maxContextWindow).toBe(1000000)
    // The 2026-11-16 read widened both `glm-5.2` ladders (intl `high`/`xhigh`,
    // cn `low`/`high`/`max`) but their intersection is still the lone `high`.
    // cn's new `max` default for `glm-5.3` likewise stays `high` in the merge,
    // and `deepseek-v4.1-flash` may switch thinking off on cn but not on intl.
    expect(resolveWorkBuddyModel('glm-5.2').reasoningEfforts).toEqual(['high'])
    expect(resolveWorkBuddyModel('glm-5.3').defaultReasoningEffort).toBe('high')
    expect(resolveWorkBuddyModel('deepseek-v4.1-flash').canDisableThinking).toBe(false)
  })

  it('groups the picker by vendor, since the gateway interleaves them', () => {
    // Measured on the international backend, `/v3/config` lists a DeepSeek row,
    // then GPT-6-Astra, then two Hunyuan rows, then Kimi, then three more GPT
    // rows — so the six OpenAI models never appear together in catalog order.
    const vendors = modelsForRegion('intl').map((m) => workBuddyModelVendor(m.id))
    // Every family is contiguous: seeing one vendor again after another means
    // the list went back to interleaving.
    const firstSeen = vendors.filter((vendor, index) => vendors.indexOf(vendor) === index)
    expect(new Set(firstSeen).size).toBe(firstSeen.length)
    expect(firstSeen.length).toBeGreaterThan(3)
    // Hunyuan reaches this line under two spellings; they are one vendor.
    expect(workBuddyModelVendor('hy3')).toBe(workBuddyModelVendor('hy4-preview-f'))
    expect(workBuddyModelVendor('hunyuan-chat')).toBe(workBuddyModelVendor('hy4-preview'))
    expect(workBuddyModelVendor('hy4-preview')).toBe(workBuddyModelVendor('hy3'))
    // An id no rule claims is its own family, not swept into a shared bucket.
    expect(workBuddyModelVendor('some-future-model')).toBe('some-future-model')
    // Within a family the newest generation leads. Catalog order alone put the
    // appended unlisted models at the bottom of their own group: gpt-6-sol
    // rendered below gpt-5.4.
    const openai = modelsForRegion('intl')
      .filter((m) => workBuddyModelVendor(m.id) === 'openai')
      .map((m) => m.id)
    expect(openai.indexOf('gpt-6-sol')).toBeLessThan(openai.indexOf('gpt-5.6-sol'))
    expect(openai.indexOf('gpt-5.6-sol')).toBeLessThan(openai.indexOf('gpt-5.4'))
    // Versions compare as numbers, so 6.0 is not read as newer than 6.6.
    expect(groupWorkBuddyModelsByVendor([{ id: 'gpt-6.6' }, { id: 'gpt-6.10' }]).map((m) => m.id))
      .toEqual(['gpt-6.10', 'gpt-6.6'])
    // An id with no readable version stays put rather than being guessed at.
    expect(groupWorkBuddyModelsByVendor([{ id: 'primary-model' }, { id: 'deep-model' }]).map((m) => m.id))
      .toEqual(['primary-model', 'deep-model'])
    // Ties keep catalog order, so the sg sibling still follows its base model.
    const deepseek = modelsForRegion('intl')
      .filter((m) => workBuddyModelVendor(m.id) === 'deepseek')
      .map((m) => m.id)
    expect(deepseek.indexOf('deepseek-v4.1-flash')).toBeLessThan(deepseek.indexOf('deepseek-v4.1-flash-sg'))
  })

  it('keeps the ids that used to be served without being published', () => {

    // 200 while `/v3/config` said nothing about them, so their windows and ladders had to be inherited
    // from a sibling.
    const intl = modelsForRegion('intl').map((m) => m.id)
    const cn = modelsForRegion('cn').map((m) => m.id)
    for (const id of ['gpt-6-sol', 'gpt-6-luna', 'gemini-3.8-flash']) {
      expect(intl).toContain(id)
      expect(cn).not.toContain(id)
    }
    expect(resolveWorkBuddyModel('gpt-6-sol').contextWindow).toBe(1_000_000)
    expect(resolveWorkBuddyModel('gpt-6-sol').reasoningEfforts)
      .toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(resolveWorkBuddyModel('gemini-3.8-flash').contextWindow).toBe(300_000)
    expect(resolveWorkBuddyModel('gemini-3.8-flash').defaultReasoningEffort).toBe('medium')
  })

  it('resolves an unknown id to a text-only entry rather than a real model', () => {
    // Reporting a real model's capabilities for an id it does not describe
    // would declare image support the endpoint then rejects.
    const unknown = resolveWorkBuddyModel('totally-made-up')
    expect(unknown.id).toBe('totally-made-up')
    expect(unknown.supportsImage).toBe(false)
    expect(unknown.reasoningEfforts).toEqual([])
  })

  it('keeps gateway aliases independent instead of canonicalising them', () => {
    const unknown = resolveWorkBuddyModel('totally-made-up')
    for (const id of ['hy4-preview-x', 'hunyuan-chat', 'hy4std', 'hy4flash', 'hy4flash-free']) {
      const entry = resolveWorkBuddyModel(id)
      expect(entry).toMatchObject({
        id,
        name: id,
        supportsImage: unknown.supportsImage,
        reasoningEfforts: unknown.reasoningEfforts,
        defaultReasoningEffort: unknown.defaultReasoningEffort,
        canDisableThinking: unknown.canDisableThinking,
        description: '',
      })
    }

    const preview = resolveWorkBuddyModel('hy4-preview')
    const previewX = resolveWorkBuddyModel('hy4-preview-x')
    expect(previewX.name).not.toBe(preview.name)
    expect(previewX.supportsImage).not.toBe(preview.supportsImage)
    expect(previewX.reasoningEfforts).not.toEqual(preview.reasoningEfforts)
    // `hunyuan-chat` is an id, not a confirmed TurboS label.
    expect(resolveWorkBuddyModel('hunyuan-chat').name).not.toBe('Hunyuan-Turbos')

    // A free suffix alone proves nothing about the sibling's shape.
    const free = resolveWorkBuddyModel('hy4flash-free')
    expect(free).toMatchObject({
      supportsImage: false,
      reasoningEfforts: [],
      defaultReasoningEffort: null,
      description: '',
    })
  })

  it('describes default-model as Auto routing without borrowing a backend', () => {
    const auto = resolveWorkBuddyModel('default-model')
    expect(auto.name).toBe('Auto')
    expect(auto.description).toContain('动态路由')
    expect(auto).toMatchObject({ supportsImage: false, reasoningEfforts: [], defaultReasoningEffort: null })
  })

  it('never lists the image-generation tools as chat models', () => {
    expect(FALLBACK_MODELS.some((m) => m.id.includes('image-alpha'))).toBe(false)
  })
})

/**
 * A settings service that behaves like the harness's register seam. The scope owns the defaults
 * exactly as the real one does: `get()` runs the namespace schema over whatever was stored, so a key
 * the user never wrote answers with its schema default — which is precisely how "the document has no
 * marker" reaches the migration.
 */
function fakeRegisterSeam(initial: Record<string, unknown> = {}) {
  let stored: Record<string, unknown> = { ...initial }
  let writes = 0
  return {
    service: {
      register(_namespace: unknown, schema: unknown) {
        const normalize = schema as (input: unknown) => Record<string, unknown>
        return {
          get: () => normalize(stored),
          update: async (patch: object) => {
            writes += 1
            stored = { ...stored, ...patch as Record<string, unknown> }
            return normalize(stored)
          },
          watch: () => () => undefined,
        }
      },
    },
    writes: () => writes,
    stored: () => stored,
  }
}

describe('WorkBuddy register-backed preference migration', () => {
  const fallbackStore = async (): Promise<FileModelSettingsStore> => new FileModelSettingsStore(
    path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-reg-')), 'fallback.json'),
  )

  it('migrates a legacy cli document through ready() and writes the marker back', async () => {
    const seam = fakeRegisterSeam({ outboundIdentity: 'cli' })
    const store = registerWorkBuddyPreferenceStore(seam.service, await fallbackStore())
    // The read path is migrated before anything is persisted...
    expect(store.status().outboundIdentity).toBe(DEFAULT_OUTBOUND_SETTING)
    expect(seam.stored().outboundIdentity).toBe('cli')
    expect(seam.writes()).toBe(0)
    // ...and ready() is what flushes it.
    await store.ready()
    expect(seam.stored().outboundIdentity).toBe(DEFAULT_OUTBOUND_SETTING)
    expect(seam.stored().outboundIdentityVersion).toBe(OUTBOUND_IDENTITY_VERSION)
    expect(seam.writes()).toBe(1)
  })

  it('does not migrate the same document again on a later ready()', async () => {
    const seam = fakeRegisterSeam({ outboundIdentity: 'cli' })
    const store = registerWorkBuddyPreferenceStore(seam.service, await fallbackStore())
    await store.ready()
    await store.ready()
    expect(seam.writes()).toBe(1)
    expect(store.status().outboundIdentity).toBe(DEFAULT_OUTBOUND_SETTING)
  })

  it('never flips a cli pinned under the current marker', async () => {
    const seam = fakeRegisterSeam({
      outboundIdentity: 'cli',
      outboundIdentityVersion: OUTBOUND_IDENTITY_VERSION,
    })
    const store = registerWorkBuddyPreferenceStore(seam.service, await fallbackStore())
    await store.ready()
    expect(store.status().outboundIdentity).toBe('cli')
    expect(seam.writes()).toBe(0)
    expect(seam.stored().outboundIdentity).toBe('cli')
  })

  it('stamps the marker on the first update and never migrates afterwards', async () => {
    const seam = fakeRegisterSeam({ outboundIdentity: 'cli' })
    const store = registerWorkBuddyPreferenceStore(seam.service, await fallbackStore())
    const updated = await store.update({ enabled: false })
    expect(updated.outboundIdentity).toBe(DEFAULT_OUTBOUND_SETTING)
    expect(updated.outboundIdentityVersion).toBe(OUTBOUND_IDENTITY_VERSION)
    expect(seam.writes()).toBe(1)
    // The update already stamped the document, so ready() has nothing to do.
    await store.ready()
    expect(seam.writes()).toBe(1)
  })

  it('round-trips the activity switches through the register seam', async () => {
    const seam = fakeRegisterSeam({ features: { activityReport: true, webActivity: true } })
    const store = registerWorkBuddyPreferenceStore(seam.service, await fallbackStore())
    expect(store.status().features).toMatchObject({ activityReport: true, webActivity: true })
    const updated = await store.update({ features: { activityReport: false } })
    expect(updated.features).toMatchObject({ activityReport: false, webActivity: true })
    expect(seam.stored().features).toMatchObject({ activityReport: false, webActivity: true })
  })

  it('round-trips model rules and the expiring-credit preference through the register seam', async () => {
    const seam = fakeRegisterSeam()
    const store = registerWorkBuddyPreferenceStore(seam.service, await fallbackStore())
    expect(store.status().modelRules).toEqual([])
    expect(store.status().preferExpiringCredits).toBe(false)
    const rule = { id: 'rule-1', name: 'Expensive', mode: 'deny' as const, modelIds: ['model-a'], accountIds: ['cn:u1'] }
    const updated = await store.update({ modelRules: [rule], preferExpiringCredits: true })
    expect(updated.modelRules).toEqual([rule])
    expect(updated.preferExpiringCredits).toBe(true)
    expect(seam.stored().modelRules).toEqual([rule])
    expect(seam.stored().preferExpiringCredits).toBe(true)
  })
})

describe('WorkBuddy pool storage reuses the shared DTO', () => {
  it('describes the resolved backend, not where a file happens to live', () => {
    // These annotations ARE the assertion: if this line went back to a private
    // { kind: 'settings' | 'file', path } shape, this file stops compiling.
    // What a card may show is the store the host RESOLVED (keyring -> DPAPI or
    // Keychain), whether that store encrypts, and why it is unusable when it is
    // — "settings vs file" is not a storage backend and answers none of that.
    const storage: PoolStorageDto = { mode: 'keyring', backend: 'dpapi', encrypted: true }
    const pool: WorkBuddyPoolStateDto = { paused: false, storage }
    expect(pool.storage?.mode).toBe('keyring')
    expect(pool.storage?.backend).toBe('dpapi')
    expect(pool.storage?.encrypted).toBe(true)
    expect(pool.storage?.unavailable).toBeUndefined()

    const unusable: PoolStorageDto = {
      mode: 'credentials',
      backend: 'credentials',
      encrypted: false,
      unavailable: 'no-credentials-service',
    }
    const pausedPool: WorkBuddyPoolStateDto = { paused: true, pauseReason: 'all restricted', storage: unusable }
    expect(pausedPool.storage?.unavailable).toBe('no-credentials-service')
    // A host that predates persistence reports no storage at all rather than a
    // default store it is not using.
    expect(({ paused: false } as WorkBuddyPoolStateDto).storage).toBeUndefined()
  })
})
describe('WorkBuddy protocol preferences', () => {
  const settingsStore = async (): Promise<FileModelSettingsStore> => new FileModelSettingsStore(
    path.join(await makeAuthDir({}), 'models.json'),
  )

  it('defaults both protocol levels to automatic without touching legacy fields', async () => {
    const store = await settingsStore()
    const read = await store.read()
    expect(read.protocol).toBe('auto')
    expect(read.accountProtocols).toEqual({})
    expect(read.outboundIdentity).toBe(DEFAULT_OUTBOUND_SETTING)
  })

  it('falls back from malformed persisted values and drops invalid account entries individually', async () => {
    const store = await settingsStore()
    await fs.writeFile(store.path(), JSON.stringify({
      protocol: 'not-a-protocol',
      accountProtocols: {
        'cn:u1': 'anthropic-messages',
        'cn:u2': 'bogus',
        'cn:u3': 'inherit',
        'cn:u4': 'auto',
        'cn:u5': 7,
      },
    }), 'utf8')
    const read = await store.read()
    expect(read.protocol).toBe('auto')
    expect(read.accountProtocols).toEqual({ 'cn:u1': 'anthropic-messages', 'cn:u3': 'inherit', 'cn:u4': 'auto' })
  })

  it('round-trips line and per-account overrides and removes them on cleanup', async () => {
    const store = await settingsStore()
    await store.updateSettings({ protocol: 'anthropic-messages', accountProtocols: { 'cn:u1': 'chat-completions' } })
    const merged = await store.updateSettings({
      protocol: 'auto',
      accountProtocols: { 'cn:u1': 'anthropic-messages', 'cn:u2': 'inherit', 'cn:u3': 'auto' },
    })
    expect(merged.protocol).toBe('auto')
    expect(merged.accountProtocols).toEqual({
      'cn:u1': 'anthropic-messages', 'cn:u2': 'inherit', 'cn:u3': 'auto',
    })
    expect((await store.read()).accountProtocols).toEqual(merged.accountProtocols)

    const cleaned = await store.updateSettings({ accountProtocolRemovals: ['cn:u1'] })
    expect(cleaned.accountProtocols).toEqual({ 'cn:u2': 'inherit', 'cn:u3': 'auto' })
    expect((await store.read()).accountProtocols).toEqual(cleaned.accountProtocols)
  })

  it('normalizes and merges the same way through the synchronous register-backed store', async () => {
    const seam = fakeRegisterSeam({
      protocol: 'smoke',
      accountProtocols: { 'cn:u1': 'anthropic-messages', 'cn:bad': 'bogus', 'cn:u2': 'inherit' },
    })
    const store = registerWorkBuddyPreferenceStore(seam.service, await settingsStore())
    expect(store.status().protocol).toBe('auto')
    expect(store.status().accountProtocols).toEqual({ 'cn:u1': 'anthropic-messages', 'cn:u2': 'inherit' })

    const updated = await store.update({
      protocol: 'anthropic-messages',
      accountProtocols: { 'cn:u1': 'chat-completions', 'cn:u3': 'auto' },
    })
    expect(updated.protocol).toBe('anthropic-messages')
    expect(updated.accountProtocols).toEqual({
      'cn:u1': 'chat-completions', 'cn:u2': 'inherit', 'cn:u3': 'auto',
    })
    expect(seam.stored().protocol).toBe('anthropic-messages')
    expect(seam.stored().accountProtocols).toEqual(updated.accountProtocols)

    const cleaned = await store.update({ accountProtocolRemovals: ['cn:u1'] })
    expect(cleaned.accountProtocols).toEqual({ 'cn:u2': 'inherit', 'cn:u3': 'auto' })
    expect(seam.stored().accountProtocols).toEqual({ 'cn:u2': 'inherit', 'cn:u3': 'auto' })
    expect(seam.stored().accountProtocolRemovals).toBeUndefined()
  })
})
