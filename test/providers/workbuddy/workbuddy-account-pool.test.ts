import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage, LlmError, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { BARE_401_COOLDOWN_MS, POOL_COOLDOWN_MS, WorkBuddyAdapter } from '../../../src/host/providers/workbuddy/adapter.ts'
import type { WorkBuddyModelEntry } from '../../../src/host/providers/workbuddy/model-catalog.ts'
import {
  WORKBUDDY_POOL_PAUSE_MS,
  WORKBUDDY_POOL_PAUSED_CODE,
  WORKBUDDY_RESTRICTION_ESCALATION_WINDOW_MS,
  WorkBuddyAccountPool,
  type WorkBuddyAccountPoolOptions,
  WorkBuddyPoolPausedError,
  parseWorkBuddyPoolData,
  parseWorkBuddyPoolState,
  workBuddyPoolPath,
} from '../../../src/host/providers/workbuddy/account-pool.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  workBuddyAccountId,
  type WorkBuddyCredentials,
} from '../../../src/host/providers/workbuddy/token-store.ts'
import { createWorkBuddyStore } from '../../support/workbuddy-fixtures.ts'
import type { WorkBuddyModelRule } from '../../../src/shared/workbuddy-contracts.ts'
import { clearCachedCatalog, clearCachedQuota, fetchAccountQuota, refreshCredentials } from '../../../src/host/providers/workbuddy/client.ts'

const temporaryDirs: string[] = []

function createDeferred<T = void>() {
  let resolve!: (value?: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res as (value?: T | PromiseLike<T>) => void
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Build an unsigned JWT-shaped token carrying the claims under test. */
function jwtToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8')
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.signature`
}

afterEach(async () => {
  clearCachedQuota()
  clearCachedCatalog()
  for (const dir of temporaryDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

/** Mirrors the platform backends: JSON on disk, and the parse hook on read. */
class PoolBackend {
  private data: unknown = null
  constructor(private readonly parse: (value: unknown) => unknown) {}
  async load() { return this.data === null ? null : this.parse(JSON.parse(JSON.stringify(this.data))) }
  async save(data: unknown) { this.data = JSON.parse(JSON.stringify(data)) }
  async clear() { this.data = null }
}


/** One credential file in the IDE's own auth directory. */
function desktopFile(options: {
  uid: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  domain?: string
}): unknown {
  return {
    account: { uid: options.uid, nickname: options.uid, uin: `1000000000${options.uid.slice(-1)}`, type: 'personal' },
    auth: {
      accessToken: options.accessToken ?? `at-${options.uid}`,
      refreshToken: options.refreshToken ?? `rt-${options.uid}`,
      expiresAt: options.expiresAt ?? Date.now() + 3_600_000,
      domain: options.domain ?? 'copilot.tencent.com',
    },
  }
}

async function makeAuthDir(files: Record<string, unknown>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-pool-auth-'))
  temporaryDirs.push(dir)
  for (const [name, value] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), JSON.stringify(value), 'utf8')
  }
  return dir
}

function makePool(store: FileCredentialStore, extra: { selection?: WorkBuddyAccountPoolOptions['selection'] } = {}) {
  const backend = new PoolBackend(parseWorkBuddyPoolData)
  const pool = new WorkBuddyAccountPool({
    store,
    backend: backend as never,
    ...(extra.selection === undefined ? {} : { selection: extra.selection }),
  })
  return { pool, backend }
}

describe('WorkBuddy pool document parsing', () => {
  it('round-trips accounts and drops rows with no usable credential', () => {
    const parsed = parseWorkBuddyPoolData({
      version: 1,
      rotationStrategy: 'sticky',
      activeAccountId: 'cn:u1',
      accounts: [
        {
          id: 'cn:u1', alias: 'Personal', addedAt: 1, isPrimary: true, source: 'managed',
          credentials: { accessToken: 'at', refreshToken: 'rt', domain: 'copilot.tencent.com', expiresAt: 5 },
        },
        { id: 'cn:empty', alias: 'broken', addedAt: 1, credentials: { accessToken: '' } },
        'not-an-object',
      ],
    })
    expect(parsed.rotationStrategy).toBe('sticky')
    expect(parsed.activeAccountId).toBe('cn:u1')
    // The credential-less row is dropped rather than offered as an account.
    expect(parsed.accounts.map((account) => account.id)).toEqual(['cn:u1'])
    expect(parsed.accounts[0]!.region).toBe('cn')
    expect(parsed.accounts[0]!.credentials.backend).toBe('https://copilot.tencent.com')
  })

  it('rejects a payload that is not a pool document', () => {
    expect(() => parseWorkBuddyPoolData([])).toThrow(/invalid/)
    expect(() => parseWorkBuddyPoolData(null)).toThrow(/invalid/)
  })
})

describe('WorkBuddy pool adoption and identity', () => {
  it('adopts desktop accounts under their public account id', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': desktopFile({ uid: 'u1' }) })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)

    const accounts = await pool.syncDesktopAccounts()
    expect(accounts).toHaveLength(1)
    // The id is the same public key the settings document already stores, so a
    // pinned or hidden account keeps working with no migration.
    expect(accounts[0]!.id).toBe(workBuddyAccountId((await store.read())!))
    expect(accounts[0]!.source).toBe('desktop')
    // A desktop account is the IDE's: the card must not offer to delete it.
    expect(accounts[0]!.removable).toBe(false)
  })

  it('collapses historical snapshots of one account instead of adopting each', async () => {
    const dir = await makeAuthDir({
      'workbuddy-desktop.info': desktopFile({ uid: 'u1' }),
      'workbuddy-desktop-20260101.info': desktopFile({ uid: 'u1', expiresAt: 1 }),
      'workbuddy-desktop-20260102.info': desktopFile({ uid: 'u1', expiresAt: 2 }),
    })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    const accounts = await pool.syncDesktopAccounts()
    // One account, not one per snapshot file.
    expect(accounts).toHaveLength(1)
  })

  it('adopts a login and the IDE file for one account as a single account', async () => {
    // Symptom 1: the same account added by browser login and found by the disk
    // scan must not become two pool rows. The login response states only the
    // display name, so without the token-derived uid the two paths disagree.
    const uuid = 'd5721ab0-4d3a-42b4-ade1-f80f7381e2ca'
    const dir = await makeAuthDir({
      'workbuddy-desktop.info': {
        account: { uid: uuid, nickname: '快跑', uin: '330101607075' },
        auth: { accessToken: jwtToken({ sub: uuid, nickname: '快跑', uin: '330101607075' }), refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, domain: 'copilot.tencent.com' },
      },
    })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)

    // What the browser-login path persists: a token whose claims carry the uid,
    // plus the display name the response returned. No uid field.
    await pool.addAccount({
      accessToken: jwtToken({ sub: uuid, nickname: '快跑', uin: '330101607075' }),
      refreshToken: 'login-rt',
      expiresAt: Date.now() + 3_600_000,
      region: 'cn',
      domain: 'copilot.tencent.com',
      backend: 'https://copilot.tencent.com',
      uid: undefined,
      nickname: '快跑',
      sourceFile: '',
      sourceMtimeMs: 0,
      source: 'managed',
    } as never)

    const accounts = await pool.syncDesktopAccounts()
    expect(accounts).toHaveLength(1)
    expect(accounts[0]!.id).toBe(`cn:${uuid}`)
  })

  it('labels an account by a fact its owner can recognize, not its uuid', async () => {
    // Symptom 2 was an account displayed as "账号 1" with no real information.
    // A uuid is only marginally better than a position, so a credential that
    // states the Tencent UIN — the number a user can check on their own account
    // page — is labelled with that instead.
    const uuid = 'd5721ab0-4d3a-42b4-ade1-f80f7381e2ca'
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)

    const added = await pool.addAccount({
      accessToken: jwtToken({ sub: uuid, uin: '330101607075' }),
      refreshToken: 'rt',
      expiresAt: Date.now() + 3_600_000,
      region: 'cn',
      domain: 'copilot.tencent.com',
      backend: 'https://copilot.tencent.com',
      sourceFile: '',
      sourceMtimeMs: 0,
      source: 'managed',
    })

    expect(added.alias).toBe('330101607075')
    expect(added.alias).not.toBe('账号 1')
    expect(added.uin).toBe('330101607075')
    expect(added.id).toBe(`cn:${uuid}`)
  })

  it('collapses two stored rows that the identity heal re-keys onto one account', async () => {
    const uuid = '1fb74d2b-3883-43b2-a3a3-417e04e49531'
    const token = jwtToken({ sub: uuid, preferred_username: 'cchen2422@gmail.com' })
    const parsed = parseWorkBuddyPoolData({
      version: 1,
      activeAccountId: 'intl:cchen2422@gmail.com',
      accounts: [
        {
          id: 'intl:cchen2422@gmail.com', alias: 'cchen2422@gmail.com', addedAt: 1, isPrimary: true, source: 'managed',
          credentials: { accessToken: token, refreshToken: 'rt', domain: 'www.workbuddy.ai', expiresAt: Date.now() + 3_600_000, nickname: 'cchen2422@gmail.com' },
        },
        {
          // The desktop row is the one that carries the UIN, while the managed
          // login row carries the identity — so the merge has to keep both.
          id: `intl:${uuid}`, alias: 'desktop copy', addedAt: 2, source: 'desktop', uin: '450701882909',
          credentials: { accessToken: token, refreshToken: 'rt2', domain: 'www.workbuddy.ai', expiresAt: Date.now() + 3_600_000, uid: uuid, uin: '450701882909' },
        },
      ],
    })
    // One account, and the primary flag plus the stored pointer survive.
    expect(parsed.accounts).toHaveLength(1)
    expect(parsed.accounts[0]!.id).toBe(`intl:${uuid}`)
    expect(parsed.accounts[0]!.isPrimary).toBe(true)
    expect(parsed.activeAccountId).toBe(`intl:${uuid}`)
    // The discarded row was the only one carrying the UIN the card renders, so
    // the merge must not silently drop a display fact the user can recognize.
    expect(parsed.accounts[0]!.uin).toBe('450701882909')
  })

  it('still honors a pin and a hide stored under the pre-fix name-derived key', async () => {
    // A nickname-only account was addressable as region:<name>; stored settings still name that
    // key, and the heal must not turn a pinned or hidden account back into an automatic one.
    const uuid = 'd5721ab0-4d3a-42b4-ade1-f80f7381e2ca'
    const token = jwtToken({ sub: uuid, nickname: '快跑' })
    // The file states only the display name; the uid is in the token, which is what lets the heal
    // re-key the account without a new sign-in.
    const dir = await makeAuthDir({
      'workbuddy-desktop.info': {
        account: { nickname: '快跑' },
        auth: { accessToken: token, refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, domain: 'copilot.tencent.com' },
      },
    })
    const store = createWorkBuddyStore(dir)


    const hidden = makePool(store, { selection: () => ({ selectedAccountId: null, hiddenAccountIds: ['cn:快跑'] }) })
    await hidden.pool.syncDesktopAccounts()
    await expect(hidden.pool.getEffectiveAccount()).rejects.toThrow(LlmError)

    // The other
    // account is added first so it is the primary one — ignoring the legacy pin
    // would therefore route there, making the assertion discriminating.
    const pinned = makePool(store, { selection: () => ({ selectedAccountId: 'cn:快跑', hiddenAccountIds: [] }) })
    await pinned.pool.addAccount({
      accessToken: token, refreshToken: 'rt2', expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: 'other-user',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    await pinned.pool.syncDesktopAccounts()
    const { account } = await pinned.pool.getEffectiveAccount()
    expect(account.id).toBe(`cn:${uuid}`)
  })

  it('is idempotent when the directory is rescanned', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': desktopFile({ uid: 'u1' }) })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    await pool.syncDesktopAccounts()
    const second = await pool.syncDesktopAccounts()
    expect(second).toHaveLength(1)
  })

  it('refuses to delete a desktop account but deletes a managed one', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': desktopFile({ uid: 'u1' }) })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    const [desktop] = await pool.syncDesktopAccounts()

    await expect(pool.deleteAccount(desktop!.id)).rejects.toThrow(/隐藏/)

    const managed = await pool.addAccount({
      accessToken: 'at-managed', refreshToken: 'rt-managed', expiresAt: Date.now() + 3_600_000,
      region: 'cn', domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com',
      uid: 'managed-user', sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    expect(managed.id).toBe('cn:managed-user')
    await pool.deleteAccount(managed.id)
    expect((await pool.listAccounts()).map((account) => account.id)).toEqual([desktop!.id])
  })

  it('never touches the IDE credential file when a desktop account is hidden', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': desktopFile({ uid: 'u1' }) })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: null, hiddenAccountIds: ['cn:u1'] }),
    })
    await pool.syncDesktopAccounts()
    // Hidden means "out of rotation", never "removed from disk".
    expect(await fs.readFile(path.join(dir, 'workbuddy-desktop.info'), 'utf8')).toContain('at-u1')
    await expect(pool.getEffectiveAccount()).rejects.toThrow(LlmError)
  })

  it('syncDesktopAccounts does not overwrite a concurrent login that landed during desktop discovery', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)

    const uuid = 'd5721ab0-4d3a-42b4-ade1-f80f7381e2ca'
    const desktopCreds: WorkBuddyCredentials = {
      accessToken: jwtToken({ sub: uuid, nickname: 'DesktopUser', uin: '123456789' }),
      refreshToken: 'rt-desktop',
      expiresAt: Date.now() + 3_600_000,
      region: 'cn',
      domain: 'copilot.tencent.com',
      backend: 'https://copilot.tencent.com',
      sourceFile: path.join(dir, 'workbuddy-desktop.info'),
      sourceMtimeMs: 100,
      source: 'desktop',
      nickname: 'DesktopUser',
      uin: '123456789',
    }

    const discoveryStarted = createDeferred()
    const loginCompleted = createDeferred()

    vi.spyOn(store, 'discoverDesktopCredentials').mockImplementation(async () => {
      discoveryStarted.resolve()
      await loginCompleted.promise
      return [desktopCreds]
    })

    const syncPromise = pool.syncDesktopAccounts()
    await discoveryStarted.promise

    // Concurrently, a managed login lands in the pool for the same identity
    const managedLoginCreds: WorkBuddyCredentials = {
      accessToken: jwtToken({ sub: uuid, nickname: 'ManagedUser', uin: '123456789' }),
      refreshToken: 'rt-managed-fresh',
      expiresAt: Date.now() + 3_600_000,
      region: 'cn',
      domain: 'copilot.tencent.com',
      backend: 'https://copilot.tencent.com',
      sourceFile: '',
      sourceMtimeMs: 0,
      source: 'managed',
      nickname: 'ManagedUser',
      uin: '123456789',
    }
    await pool.addAccount(managedLoginCreds)

    const afterLogin = await pool.read()
    expect(afterLogin.accounts).toHaveLength(1)
    expect(afterLogin.accounts[0]?.source).toBe('managed')
    expect(afterLogin.accounts[0]?.credentials.refreshToken).toBe('rt-managed-fresh')

    // Now resume syncDesktopAccounts to enter updatePool
    loginCompleted.resolve()
    const summaries = await syncPromise

    // syncDesktopAccounts insert-only must NOT overwrite the existing managed account
    const finalPool = await pool.read()
    expect(finalPool.accounts).toHaveLength(1)
    expect(finalPool.accounts[0]?.source).toBe('managed')
    expect(finalPool.accounts[0]?.credentials.refreshToken).toBe('rt-managed-fresh')
    expect(finalPool.accounts[0]?.credentials.accessToken).toBe(managedLoginCreds.accessToken)
    expect(summaries[0]?.source).toBe('managed')
  })

  it('updates desktop credential via CAS without overwriting if credentials changed concurrently', async () => {
    const dir = await makeAuthDir({
      'workbuddy-desktop.info': desktopFile({ uid: 'u1', accessToken: 'at-initial', refreshToken: 'rt-initial' }),
    })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    await pool.syncDesktopAccounts()

    const readStarted = createDeferred()
    const updateCompleted = createDeferred()

    vi.spyOn(store, 'readDesktopFile').mockImplementation(async (file) => {
      readStarted.resolve()
      await updateCompleted.promise
      return {
        accessToken: 'at-desktop-live',
        refreshToken: 'rt-desktop-live',
        expiresAt: Date.now() + 3_600_000,
        region: 'cn',
        domain: 'copilot.tencent.com',
        backend: 'https://copilot.tencent.com',
        sourceFile: file,
        sourceMtimeMs: 200,
        source: 'desktop',
      }
    })

    const getCredPromise = pool.getEffectiveCredential()
    await readStarted.promise

    // Concurrently, account credentials in pool were updated
    const concurrentCreds: WorkBuddyCredentials = {
      accessToken: 'at-concurrent-token',
      refreshToken: 'rt-concurrent-token',
      expiresAt: Date.now() + 3_600_000,
      region: 'cn',
      domain: 'copilot.tencent.com',
      backend: 'https://copilot.tencent.com',
      sourceFile: path.join(dir, 'workbuddy-desktop.info'),
      sourceMtimeMs: 150,
      source: 'desktop',
    }
    const poolData = await pool.read()
    await pool.updateAccountCredentials(poolData.accounts[0]!.id, concurrentCreds)

    updateCompleted.resolve()
    const result = await getCredPromise

    // CAS failed, pool row was not overwritten with at-desktop-live
    const current = (await pool.read()).accounts[0]!
    expect(current.credentials.accessToken).toBe('at-concurrent-token')
    expect(result.credentials.accessToken).toBe('at-concurrent-token')
  })

  it('maintains legacyIds index on loadPoolData without needing read()', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const uuid = 'd5721ab0-4d3a-42b4-ade1-f80f7381e2ca'
    const token = jwtToken({ sub: uuid, nickname: '快跑' })

    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: 'cn:快跑', hiddenAccountIds: [] }),
    })

    // Add account directly via updatePool/addAccount without calling read()
    await pool.addAccount({
      accessToken: token, refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })

    // Verify selection resolves the legacy alias through loadPoolData
    const { account } = await pool.getEffectiveAccount()
    expect(account.id).toBe(`cn:${uuid}`)
  })
})

describe('WorkBuddy pool scheduling', () => {
  function credential(n: number): WorkBuddyCredentials {
    return {
      accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: Date.now() + 3_600_000,
      region: 'cn', domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com',
      uid: `u${n}`, sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    }
  }

  async function primeExpiry(store: FileCredentialStore, accountId: string, batches: { expiresAt: number; remainingCredits: number }[]) {
    await fetchAccountQuota(store, (async () => Response.json({
      code: 0,
      data: { Response: { Data: { Accounts: batches.map((batch) => ({
        Status: 0,
        CycleCapacityRemainPrecise: batch.remainingCredits,
        DeductionEndTime: batch.expiresAt,
      })) } } },
    })) as unknown as typeof fetch, true, accountId)
  }

  it('applies deny and allow model rules during real selection and reports a full rule block', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const rules: WorkBuddyModelRule[] = [{ id: 'expensive', name: 'Expensive', mode: 'deny', modelIds: ['model-a'], accountIds: ['cn:u1'] }]
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: null, hiddenAccountIds: [], modelRules: rules, preferExpiringCredits: false }),
    })
    await pool.addAccount(credential(1))
    await pool.addAccount(credential(2))

    expect((await pool.getEffectiveCredential(new Set(), fetch, 'model-a')).account.id).toBe('cn:u2')
    expect((await pool.getEffectiveCredential(new Set(), fetch, 'model-b')).account.id).toBe('cn:u1')
    expect(await pool.hasAnotherAvailableAccountFor(new Set(), 'model-a')).toBe(true)

    rules.splice(0, 1, { id: 'only', name: 'Only', mode: 'allow', modelIds: ['model-b'], accountIds: ['cn:u2'] })
    expect((await pool.getEffectiveCredential(new Set(), fetch, 'model-a')).account.id).toBe('cn:u1')
    rules.push({ id: 'deny-c', name: 'Deny C', mode: 'deny', modelIds: ['model-c'], accountIds: ['cn:u1', 'cn:u2'] })
    await expect(pool.getEffectiveCredential(new Set(), fetch, 'model-c')).rejects.toMatchObject({ code: 'PROVIDER_ERROR', failure: { status: 400 } })
    expect(await pool.hasAnotherAvailableAccountFor(new Set(), 'model-c')).toBe(false)
  })

  it('does not bypass model rules for a pinned account or when every account is cooling', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const rules = [{ id: 'deny', name: 'Deny', mode: 'deny' as const, modelIds: ['model-a'], accountIds: ['cn:u1', 'cn:u2'] }]
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [], modelRules: rules, preferExpiringCredits: false }),
    })
    await pool.addAccount(credential(1))
    await pool.addAccount(credential(2))
    await expect(pool.getEffectiveCredential(new Set(), fetch, 'model-a')).rejects.toMatchObject({ failure: { status: 400 } })

    await pool.markCooldown('cn:u1', 60_000, '429')
    await pool.markCooldown('cn:u2', 60_000, '429')
    await expect(pool.getEffectiveCredential(new Set(), fetch, 'model-a')).rejects.toMatchObject({ code: 'RATE_LIMIT', failure: { status: 429 } })
  })

  it('does not report a rule block after every permitted account was already tried', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const rules: WorkBuddyModelRule[] = [{ id: 'deny-u3', name: 'Deny u3', mode: 'deny', modelIds: ['model-a'], accountIds: ['cn:u3'] }]
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: null, hiddenAccountIds: [], modelRules: rules, preferExpiringCredits: false }),
    })
    for (const n of [1, 2, 3]) await pool.addAccount(credential(n))

    await expect(pool.getEffectiveCredential(new Set(['cn:u1', 'cn:u2']), fetch, 'model-a'))
      .rejects.toMatchObject({ code: 'RATE_LIMIT', failure: { status: 429 } })
  })

  it('does not report a rule block when the only permitted account is excluded by a guardrail', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const rules: WorkBuddyModelRule[] = [{ id: 'deny-rest', name: 'Deny rest', mode: 'deny', modelIds: ['model-a'], accountIds: ['cn:u2', 'cn:u3'] }]
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: null, hiddenAccountIds: [], modelRules: rules, preferExpiringCredits: false }),
    })
    for (const n of [1, 2, 3]) await pool.addAccount(credential(n))

    // The adapter preloads guardrail-blocked accounts into the tried set.
    await expect(pool.getEffectiveCredential(new Set(['cn:u1']), fetch, 'model-a'))
      .rejects.toMatchObject({ code: 'RATE_LIMIT', failure: { status: 429 } })
  })

  it('keeps today-expiring preference inside existing eligibility and international-first routing', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T04:00:00Z'))
    try {
    const dir = await makeAuthDir({
      'u1.info': desktopFile({ uid: 'u1' }),
      'u2.info': desktopFile({ uid: 'u2' }),
    })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: null, hiddenAccountIds: [], modelRules: [], preferExpiringCredits: true }),
    })
    await pool.syncDesktopAccounts()
    const now = Date.now()
    await primeExpiry(store, 'cn:u1', [{ expiresAt: now + 30 * 86_400_000, remainingCredits: 10 }])
    await primeExpiry(store, 'cn:u2', [
      { expiresAt: now - 1_000, remainingCredits: 50 },
      { expiresAt: now + 60_000, remainingCredits: 20 },
    ])

    expect((await pool.getEffectiveCredential(new Set(), fetch, 'model-a')).account.id).toBe('cn:u2')
    expect((await pool.getEffectiveCredential(new Set(['cn:u2']), fetch, 'model-a')).account.id).toBe('cn:u1')

    const mixedDir = await makeAuthDir({
      'u1.info': desktopFile({ uid: 'u1' }),
      'u3.info': desktopFile({ uid: 'u3', domain: 'www.codebuddy.ai' }),
    })
    const mixedStore = createWorkBuddyStore(mixedDir)
    const mixed = makePool(mixedStore, {
      selection: () => ({ selectedAccountId: null, hiddenAccountIds: [], modelRules: [], preferExpiringCredits: true }),
    }).pool
    await mixed.syncDesktopAccounts()
    await primeExpiry(mixedStore, 'cn:u1', [{ expiresAt: now + 60_000, remainingCredits: 20 }])
    expect((await mixed.getEffectiveCredential(new Set(), fetch, 'model-a')).account.id).toBe('intl:u3')
    } finally {
      vi.useRealTimers()
    }
  })

  it('honors a pinned account while it is eligible', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: 'cn:u2', hiddenAccountIds: [] }),
    })
    await pool.addAccount(credential(1))
    await pool.addAccount(credential(2))

    const { account } = await pool.getEffectiveAccount()
    expect(account.id).toBe('cn:u2')
  })

  it('falls back to automatic choice when the pinned account is cooling down', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: 'cn:u2', hiddenAccountIds: [] }),
    })
    await pool.addAccount(credential(1))
    const pinned = await pool.addAccount(credential(2))
    await pool.markCooldown(pinned.id, 60_000, '429')

    // A pinned account that is limited must not take the line offline.
    const { account } = await pool.getEffectiveAccount()
    expect(account.id).toBe('cn:u1')
  })

  it('rotates to another account after a 429 instead of failing the turn', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    await pool.addAccount(credential(1))
    await pool.addAccount(credential(2))

    const tried = new Set<string>()
    const first = await pool.getEffectiveAccount(tried)
    tried.add(first.account.id)
    const second = await pool.getEffectiveAccount(tried)
    expect(second.account.id).not.toBe(first.account.id)
  })

  it('spreads requests over the pool under round-robin', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    await pool.addAccount(credential(1))
    await pool.addAccount(credential(2))
    await pool.setStrategy('round-robin')

    const seen: string[] = []
    for (let i = 0; i < 2; i++) {
      const { account } = await pool.getEffectiveAccount()
      seen.push(account.id)
      // getEffectiveAccount records lastUsedAt, so the next pick is the other one.
    }
    expect(new Set(seen).size).toBe(2)
  })

  describe('region-scoped models', () => {
    function intlCredential(n: number): WorkBuddyCredentials {
      return { ...credential(n), region: 'intl', domain: 'www.codebuddy.ai', backend: 'https://www.codebuddy.ai' }
    }

    async function mixedPool() {
      const dir = await makeAuthDir({})
      const store = createWorkBuddyStore(dir)
      // The intl account is pinned, so a region-blind pick would always choose it.
      const { pool } = makePool(store, {
        selection: () => ({ selectedAccountId: 'intl:u2', hiddenAccountIds: [] }),
      })
      await pool.addAccount(credential(1))
      await pool.addAccount(intlCredential(2))
      return pool
    }

    it('serves a cn-only model from a cn account even while an intl account is pinned', async () => {
      const pool = await mixedPool()
      const { account } = await pool.getEffectiveCredential(new Set(), fetch, 'minimax-m4')
      expect(account.id).toBe('cn:u1')
    })

    it('keeps the pinned account for a model both regions serve and for an unknown id', async () => {
      const pool = await mixedPool()
      expect((await pool.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id).toBe('intl:u2')
      expect((await pool.getEffectiveCredential(new Set(), fetch, 'brand-new-model')).account.id).toBe('intl:u2')
      expect((await pool.getEffectiveCredential(new Set(), fetch)).account.id).toBe('intl:u2')
    })

    it('leaves the verdict to the gateway when no account of a serving region remains', async () => {
      const pool = await mixedPool()
      const { account } = await pool.getEffectiveCredential(new Set(['cn:u1']), fetch, 'minimax-m4')
      expect(account.id).toBe('intl:u2')
    })

    async function unpinnedMixedPool(): Promise<WorkBuddyAccountPool> {
      const dir = await makeAuthDir({})
      const store = createWorkBuddyStore(dir)
      const { pool } = makePool(store)
      await pool.addAccount(credential(1))
      await pool.addAccount(intlCredential(2))
      return pool
    }

    it('prefers an eligible intl account for a dual-region model without a pin', async () => {
      const pool = await unpinnedMixedPool()
      expect((await pool.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id).toBe('intl:u2')
    })

    it('lets an eligible pinned CN account override the regional preference', async () => {
      const dir = await makeAuthDir({})
      const store = createWorkBuddyStore(dir)
      const { pool } = makePool(store, {
        selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [] }),
      })
      await pool.addAccount(credential(1))
      await pool.addAccount(intlCredential(2))
      expect((await pool.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id).toBe('cn:u1')

      await pool.markCooldown('cn:u1', 60_000, '429')
      expect((await pool.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id).toBe('intl:u2')
    })

    it('falls back to CN after all eligible intl accounts are unavailable', async () => {
      const cooled = await unpinnedMixedPool()
      await cooled.markCooldown('intl:u2', 60_000, '429')
      expect((await cooled.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id).toBe('cn:u1')

      const parked = await unpinnedMixedPool()
      parked.markModelCooldown('intl:u2', 'glm-5.3', 60_000)
      expect((await parked.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id).toBe('cn:u1')

      const restricted = await unpinnedMixedPool()
      await restricted.markAccountRestriction('intl:u2', { code: 11140 })
      expect((await restricted.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id).toBe('cn:u1')

      const tried = await unpinnedMixedPool()
      expect((await tried.getEffectiveCredential(new Set(['intl:u2']), fetch, 'glm-5.3')).account.id).toBe('cn:u1')
    })

    it('keeps existing strategies inside the intl group under round-robin and sticky', async () => {
      const dir = await makeAuthDir({})
      const store = createWorkBuddyStore(dir)
      const { pool } = makePool(store)
      await pool.addAccount(credential(1))
      await pool.addAccount(intlCredential(2))
      await pool.addAccount(intlCredential(3))
      await pool.setStrategy('round-robin')

      const seen: string[] = []
      for (let i = 0; i < 3; i += 1) {
        seen.push((await pool.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id)
      }
      expect(new Set(seen)).toEqual(new Set(['intl:u2', 'intl:u3']))

      await pool.setStrategy('sticky')
      const active = (await pool.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id
      expect(active).toBe('intl:u2')
      expect((await pool.getEffectiveCredential(new Set(), fetch, 'glm-5.3')).account.id).toBe(active)
    })
  })
})

describe('WorkBuddy stale auth markers', () => {
  it('clears a marker the IDE file has outlived and adopts the newer token', async () => {
    const dir = await makeAuthDir({
      'workbuddy-desktop.info': desktopFile({ uid: 'u1', accessToken: 'at-refused' }),
    })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    await pool.syncDesktopAccounts()
    const accountId = workBuddyAccountId((await store.read())!)
    await pool.markAuthFailed(accountId, 'rejected the stored credential (401)')

    // The IDE rotates its own token while the row sits parked: the refusal was
    // about the token that was in force then, not about the sign-in.
    await fs.writeFile(
      path.join(dir, 'workbuddy-desktop.info'),
      JSON.stringify(desktopFile({ uid: 'u1', accessToken: 'at-ide-renewed' })),
      'utf8',
    )
    store.invalidate()

    // Asked on the REQUEST path first: a marker that only the card clears would
    // still leave the next turn answering "全部账号都需要重新登录".
    const { credentials } = await pool.getEffectiveAccount()
    expect(credentials.accessToken).toBe('at-ide-renewed')
    expect((await pool.listAccounts())[0]?.authStatus).toBeUndefined()
  })

  it('keeps the marker while the credential in force is still the refused one', async () => {
    const dir = await makeAuthDir({
      'workbuddy-desktop.info': desktopFile({ uid: 'u1', accessToken: 'at-refused' }),
    })
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    await pool.syncDesktopAccounts()
    const accountId = workBuddyAccountId((await store.read())!)
    await pool.markAuthFailed(accountId, 'rejected the stored credential (401)')

    // Nothing moved on disk: this one really does need a sign-in.
    expect((await pool.listAccounts())[0]?.authStatus).toBe('expired')
    await expect(pool.getEffectiveAccount()).rejects.toMatchObject({ code: 'AUTH' })
  })
})

describe('WorkBuddy 11140 restrictions and the pool-wide pause', () => {
  function credential(n: number): WorkBuddyCredentials {
    return {
      accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: Date.now() + 3_600_000,
      region: 'cn', domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com',
      uid: `u${n}`, sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    }
  }

  /** The rejection a call produces, as a record a test can inspect. */
  async function failureOf(run: Promise<unknown>): Promise<Record<string, unknown>> {
    try {
      await run
    } catch (error) {
      return error as Record<string, unknown>
    }
    throw new Error('expected the call to be refused')
  }

  /** A pool of `count` managed accounts plus the injected store they live on. */
  async function makeAccountedPool(count: number) {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const backend = new PoolBackend(parseWorkBuddyPoolData)
    const pool = new WorkBuddyAccountPool({ store, backend: backend as never })
    for (let n = 1; n <= count; n += 1) await pool.addAccount(credential(n))
    return { pool, backend, store }
  }

  it('reads the pool once for region filtering and selection', async () => {
    const { pool } = await makeAccountedPool(2)
    await pool.listAccounts()
    const reads = vi.spyOn(pool, 'read')
    await pool.getEffectiveCredential(new Set(), fetch, 'minimax-m4')
    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('takes only the barred account out of rotation and persists the restriction', async () => {
    const { pool, backend } = await makeAccountedPool(3)
    await pool.markAccountRestriction('cn:u1', { code: 11140, message: 'account restricted' })

    const barred = (await pool.listAccounts()).find((account) => account.id === 'cn:u1')
    expect(barred?.restriction).toEqual({ code: 11140, message: 'account restricted' })

    // One barred account is that account's problem: the rest keep serving and the
    // pool is NOT paused.
    expect((await pool.poolState()).paused).toBe(false)
    expect((await pool.getEffectiveAccount()).account.id).toBe('cn:u2')

    // Persisted in the pool document itself, not in this process's memory.
    const stored = await backend.load() as any
    expect(stored.pool.restrictions['cn:u1']).toMatchObject({ code: 11140, message: 'account restricted' })
    expect(typeof stored.pool.restrictions['cn:u1'].observedAt).toBe('number')
  })

  it('reports an unreadable store in the pool state instead of dropping the slice', async () => {
    const { pool, backend } = await makeAccountedPool(2)
    await pool.markAccountRestriction('cn:u1', { code: 11140 })
    vi.spyOn(backend, 'load').mockRejectedValue(new Error('keyring locked'))

    // Without the slice the card shows an empty list and no reason: "no accounts".
    const state = await pool.poolState()
    expect(state.storage?.unavailable).toBe('store-unreadable')
    expect(state.restrictedAccountIds).toEqual(['cn:u1'])
  })

  it('pauses the whole pool when a second different account is barred inside the window', async () => {
    const { pool, backend } = await makeAccountedPool(3)
    await pool.markAccountRestriction('cn:u1', { code: 11140 })
    await pool.markAccountRestriction('cn:u2', { code: 11140 })

    const state = await pool.poolState()
    expect(state.paused).toBe(true)
    expect([...(state.restrictedAccountIds ?? [])].sort()).toEqual(['cn:u1', 'cn:u2'])
    expect(state.pauseReason).toContain('11140')
    expect(state.pausedUntil).toBeGreaterThan(Date.now())
    expect(state.pausedUntil! - Date.now()).toBeLessThanOrEqual(WORKBUDDY_POOL_PAUSE_MS)

    // No account is selected at all while the pool is paused — not even the one
    // account that is still healthy.
    const failure = await failureOf(pool.getEffectiveAccount())
    expect(failure).toBeInstanceOf(WorkBuddyPoolPausedError)
    // The pool's own code, never an upstream 429: the remedy is different.
    expect(failure.code).toBe(WORKBUDDY_POOL_PAUSED_CODE)
    expect(failure.status).toBeUndefined()
    expect((await failureOf(pool.getEffectiveCredential())).code).toBe(WORKBUDDY_POOL_PAUSED_CODE)
    expect(await pool.hasAnotherAvailableAccount(new Set(['cn:u1', 'cn:u2']))).toBe(false)
    expect(await pool.hasAnotherAvailableAccountFor(new Set(), 'glm-5.3')).toBe(false)

    // The pause — with the instant it lifts — is in the document too.
    const stored = await backend.load() as any
    expect(stored.pool.pause).toMatchObject({ pausedUntil: state.pausedUntil, pausedSince: state.pausedSince })
  })

  it('does not pause when the same account is refused again', async () => {
    const { pool } = await makeAccountedPool(3)
    await pool.markAccountRestriction('cn:u1', { code: 11140 })
    await pool.markAccountRestriction('cn:u1', { code: 11140, message: 'still restricted' })

    expect((await pool.poolState()).paused).toBe(false)
    expect((await pool.getEffectiveAccount()).account.id).toBe('cn:u2')
  })

  it('does not escalate when the second account is barred outside the window', async () => {
    const { pool } = await makeAccountedPool(3)
    await pool.markAccountRestriction('cn:u1', { code: 11140 })
    vi.useFakeTimers()
    try {
      vi.advanceTimersByTime(WORKBUDDY_RESTRICTION_ESCALATION_WINDOW_MS + 1_000)
      await pool.markAccountRestriction('cn:u2', { code: 11140 })
      // The two refusals are too far apart to describe one event, so the third
      // account still serves instead of the whole line going offline.
      expect((await pool.poolState()).paused).toBe(false)
      expect((await pool.getEffectiveAccount()).account.id).toBe('cn:u3')
    } finally {
      vi.useRealTimers()
    }
  })

  it('resumes by itself when the pause expires, and keeps the barred accounts barred', async () => {
    const { pool } = await makeAccountedPool(3)
    vi.useFakeTimers()
    try {
      await pool.markAccountRestriction('cn:u1', { code: 11140 })
      await pool.markAccountRestriction('cn:u2', { code: 11140 })
      expect((await pool.poolState()).paused).toBe(true)

      vi.advanceTimersByTime(WORKBUDDY_POOL_PAUSE_MS + 1_000)

      const state = await pool.poolState()
      expect(state.paused).toBe(false)
      // The pause lifted on its own; the ACCOUNTS did not: nothing upstream said
      // they may serve again.
      expect((await pool.getEffectiveAccount()).account.id).toBe('cn:u3')
      const accounts = await pool.listAccounts()
      expect(accounts.find((account) => account.id === 'cn:u1')?.restriction).toBeDefined()
      expect([...(state.restrictedAccountIds ?? [])].sort()).toEqual(['cn:u1', 'cn:u2'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores a barred account only when it is signed in again', async () => {
    const { pool } = await makeAccountedPool(3)
    await pool.markAccountRestriction('cn:u1', { code: 11140 })
    expect((await pool.listAccounts()).find((account) => account.id === 'cn:u1')?.restriction).toBeDefined()

    await pool.addAccount(credential(1))

    expect((await pool.listAccounts()).find((account) => account.id === 'cn:u1')?.restriction).toBeUndefined()
    expect((await pool.getEffectiveAccount()).account.id).toBe('cn:u1')
  })

  it('refuses a code that is not an account bar instead of barring an account', async () => {
    const { pool, backend } = await makeAccountedPool(2)
    // 11128 is the channel/request-shape block and 11158 is one model an account
    // is not entitled to. Neither says the ACCOUNT may not serve, so the pool
    // must not record either as a restriction.
    await expect(pool.markAccountRestriction('cn:u1', { code: 11128, message: 'security blocked' }))
      .rejects.toThrow(/11128/)
    await expect(pool.markAccountRestriction('cn:u1', { code: 11158 })).rejects.toThrow(/11158/)

    const state = await pool.poolState()
    expect(state.paused).toBe(false)
    expect(state.restrictedAccountIds ?? []).toEqual([])
    expect((await backend.load() as any).pool).toBeUndefined()
    expect((await pool.getEffectiveAccount()).account.id).toBe('cn:u1')
  })

  it('reports the restriction and the pause to a SECOND pool instance over the same store', async () => {
    const { pool, backend, store } = await makeAccountedPool(3)
    await pool.markAccountRestriction('cn:u1', { code: 11140 })
    await pool.markAccountRestriction('cn:u2', { code: 11140 })

    // A fresh instance shares nothing with the first but the injected store.
    const second = new WorkBuddyAccountPool({ store, backend: backend as never })
    const state = await second.poolState()
    expect(state.paused).toBe(true)
    expect([...(state.restrictedAccountIds ?? [])].sort()).toEqual(['cn:u1', 'cn:u2'])
    expect(state.pausedUntil).toBe((await pool.poolState()).pausedUntil)
    await expect(second.getEffectiveAccount()).rejects.toBeInstanceOf(WorkBuddyPoolPausedError)
    expect((await second.listAccounts()).find((account) => account.id === 'cn:u1')?.restriction)
      .toMatchObject({ code: 11140 })
    // The storage answer travels with the state, so a card can name the store the
    // pause is held in.
    expect(state.storage).toBeDefined()
  })

  it('a second instance keeps a single barred account out of rotation', async () => {
    const { pool, backend, store } = await makeAccountedPool(3)
    await pool.markAccountRestriction('cn:u1', { code: 11140 })

    const second = new WorkBuddyAccountPool({ store, backend: backend as never })
    // Not paused — but the barred account is excluded by the PERSISTED record,
    // which an in-memory-only restriction could not do.
    expect((await second.poolState()).paused).toBe(false)
    expect((await second.getEffectiveAccount()).account.id).toBe('cn:u2')
    expect(await second.hasAnotherAvailableAccount(new Set(['cn:u2', 'cn:u3']))).toBe(false)
  })

  it('persists a model park through the production writer so a restart still honours it', async () => {
    const { pool, backend, store } = await makeAccountedPool(2)
    const until = pool.markModelCooldown('cn:u1', 'glm-5.3', 60 * 60 * 1000)
    await vi.waitFor(async () => {
      expect((await backend.load() as any)?.pool?.modelCooldowns?.['cn:u1']?.['glm-5.3']).toBe(until)
    })

    const second = new WorkBuddyAccountPool({ store, backend: backend as never })
    await second.listAccounts()
    expect(second.modelCooldownUntil('cn:u1', 'glm-5.3')).toBe(until)
    expect(second.modelCooldownUntil('cn:u1', 'other-model')).toBeUndefined()

    // The card's reset clears the park on disk too, so it cannot come back.
    await second.clearCooldown('cn:u1')
    await vi.waitFor(async () => {
      expect((await backend.load() as any)?.pool?.modelCooldowns).toBeUndefined()
    })
    const third = new WorkBuddyAccountPool({ store, backend: backend as never })
    await third.listAccounts()
    expect(third.modelCooldownUntil('cn:u1', 'glm-5.3')).toBeUndefined()
  })

  it('drops a lifted park when the document is read', () => {
    const now = 1_700_000_000_000
    const parsed = parseWorkBuddyPoolState({
      restrictions: {},
      modelCooldowns: { 'cn:u1': { live: now + 1, gone: now - 1, bad: 'x' }, 'cn:u2': { gone: now } },
    }, now)
    expect(parsed?.modelCooldowns).toEqual({ 'cn:u1': { live: now + 1 } })
    expect(parseWorkBuddyPoolState({ restrictions: {}, modelCooldowns: { 'cn:u1': { gone: now } } }, now)).toBeUndefined()
  })
})

describe('WorkBuddy pool document compatibility', () => {
  it('loads a document written before the pool-wide state existed', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    // The exact shape the previous version persisted under DPAPI / Keychain.
    // no `pool` key at all.
    const legacy = {
      version: 1,
      rotationStrategy: 'sequential',
      activeAccountId: 'cn:u1',
      accounts: [{
        id: 'cn:u1', alias: 'Legacy', addedAt: 1, isPrimary: true, source: 'managed',
        credentials: {
          accessToken: 'at-1', refreshToken: 'rt-1', domain: 'copilot.tencent.com',
          expiresAt: Date.now() + 3_600_000, uid: 'u1',
        },
      }],
    }
    const backend = new PoolBackend(parseWorkBuddyPoolData)
    await backend.save(legacy)
    const pool = new WorkBuddyAccountPool({ store, backend: backend as never })

    expect((await pool.listAccounts()).map((account) => account.id)).toEqual(['cn:u1'])
    const state = await pool.poolState()
    expect(state.paused).toBe(false)
    expect(state.restrictedAccountIds ?? []).toEqual([])
    // Reading it must not invent pool-wide state, and a normal mutation must not
    // drop the legacy document either.
    expect((await backend.load() as any).pool).toBeUndefined()
    await pool.markCooldown('cn:u1', 60_000, 'pre-existing 429')
    expect(((await backend.load() as any).accounts)).toHaveLength(1)
  })

  it('drops an unreadable pool-wide state instead of losing the accounts', async () => {
    const parsed = parseWorkBuddyPoolData({
      version: 1,
      rotationStrategy: 'sequential',
      pool: { restrictions: { 'cn:u1': { code: 'not-a-number' } }, pause: { pausedUntil: 'later' } },
      accounts: [{
        id: 'cn:u1', alias: 'A', addedAt: 1, isPrimary: true, source: 'managed',
        credentials: { accessToken: 'at', refreshToken: 'rt', domain: 'copilot.tencent.com', expiresAt: 5 },
      }],
    })
    expect(parsed.accounts).toHaveLength(1)
    expect(parsed.pool).toBeUndefined()
  })
})

describe('WorkBuddy adapter over an account pool', () => {
  const CATALOG: WorkBuddyModelEntry[] = [{
    id: 'deepseek-v4.1-flash', name: 'DeepSeek Flash', contextWindow: 300_000, maxContextWindow: 300_000,
    maxTokens: 32_000, regions: ['cn', 'intl'], supportsImage: false, reasoningEfforts: [],
    defaultReasoningEffort: null, canDisableThinking: false, description: '',
  }]
  const SSE_BODY = 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

  function options(): GenerateOptions {
    return {
      provider: 'workbuddy-subscription', model: 'deepseek-v4.1-flash',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
    }
  }

  function makeAdapter(store: FileCredentialStore, fetchFn: typeof fetch, pool?: WorkBuddyAccountPool): WorkBuddyAdapter {
    return new WorkBuddyAdapter(
      store,
      new FileModelSettingsStore(path.join(os.tmpdir(), `wb-pool-models-${Date.now()}-${Math.random()}.json`)),
      undefined,
      { fetchFn, loadCatalog: async () => CATALOG, ...(pool === undefined ? {} : { accountPool: pool }) },
    )
  }

  it('retries the same body on another account when the first is rate limited', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, { selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [] }) })
    for (const n of [1, 2]) await pool.addAccount({
      accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: `u${n}`,
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    const tokens: string[] = []
    const fetchFn = (async (_url: string, init: any) => {
      tokens.push(String(init.headers.authorization))
      return tokens.length === 1
        ? new Response(JSON.stringify({ code: 6004, msg: 'usage exceeded' }), { status: 429 })
        : new Response(SSE_BODY, { status: 200 })
    }) as unknown as typeof fetch
    const chunks: any[] = []
    for await (const chunk of makeAdapter(store, fetchFn, pool).stream(options())) chunks.push(chunk)
    expect(tokens).toEqual(['Bearer at-1', 'Bearer at-2'])
    expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')).toBe('ok')
    expect((await pool.listAccounts()).find((account) => account.id === 'cn:u1')?.cooldownUntil).toBeGreaterThan(Date.now())
  })

  it('does not retry after permitted accounts are exhausted while only a rule-denied account remains', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const rules: WorkBuddyModelRule[] = [{
      id: 'deny-third', name: 'Deny third', mode: 'deny', modelIds: ['deepseek-v4.1-flash'], accountIds: ['cn:u3'],
    }]
    const { pool } = makePool(store, {
      selection: () => ({ selectedAccountId: null, hiddenAccountIds: [], modelRules: rules, preferExpiringCredits: false }),
    })
    for (const n of [1, 2, 3]) {
      await pool.addAccount({
        accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: Date.now() + 3_600_000, region: 'cn',
        domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: `u${n}`,
        sourceFile: '', sourceMtimeMs: 0, source: 'managed',
      })
    }
    const triedTokens: string[] = []
    const fetchFn = (async (_url: string, init: any) => {
      triedTokens.push(String(init.headers.authorization))
      return new Response('upstream rate limited', { status: 429 })
    }) as unknown as typeof fetch
    let failure: unknown
    try {
      for await (const _chunk of makeAdapter(store, fetchFn, pool).stream(options())) { }
    } catch (error) { failure = error }
    expect(triedTokens).toEqual(['Bearer at-1', 'Bearer at-2'])
    expect(failure).toMatchObject({ code: 'RATE_LIMIT', failure: { status: 429 } })
  })

  it('renews once on a positive invalid_token challenge and replays on the same account with matching identity', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, { selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [] }) })
    await pool.addAccount({
      accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: 'u1',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    const sent: string[] = []
    const uas: string[] = []
    const fetchFn = (async (url: string, init: any) => {
      uas.push(String(init.headers['user-agent'] ?? ''))
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        expect(init.redirect).toBe('error')
        expect(String(init.headers.connection)).toBe('close')
        return new Response(JSON.stringify({ code: 0, data: { accessToken: 'at-1-renewed', refreshToken: 'rt-1-renewed', expiresIn: 3600 } }), { status: 200 })
      }
      sent.push(String(init.headers.authorization))
      return sent.length === 1
        ? new Response('<html>401</html>', { status: 401, headers: { 'www-authenticate': 'Bearer realm="copilot", error="invalid_token"' } })
        : new Response(SSE_BODY, { status: 200 })
    }) as unknown as typeof fetch
    const chunks: any[] = []
    for await (const chunk of makeAdapter(store, fetchFn, pool).stream(options())) chunks.push(chunk)
    expect(sent).toEqual(['Bearer at-1', 'Bearer at-1-renewed'])
    // Refresh presents the exact same User-Agent as chat (no CLI/desktop split).
    expect(uas).toHaveLength(3)
    expect(uas[1]).toBe(uas[0])
    expect(uas[2]).toBe(uas[0])
    expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')).toBe('ok')
    expect((await pool.listAccounts()).find((entry) => entry.id === 'cn:u1')?.authStatus).toBeUndefined()
    expect((await pool.read()).accounts[0]!.credentials.accessToken).toBe('at-1-renewed')
  })

  it('marks renew_dead on a confirmed 12153 refresh refusal without rotating to the next account', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, { selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [] }) })
    for (const n of [1, 2]) await pool.addAccount({
      accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: `u${n}`,
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    const sent: string[] = []
    let refreshCalls = 0
    const fetchFn = (async (url: string, init: any) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1
        return new Response(JSON.stringify({ code: 12153, msg: '12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)' }), { status: 401 })
      }
      sent.push(String(init.headers.authorization))
      return new Response('<html>401</html>', { status: 401, headers: { 'www-authenticate': 'Bearer realm="copilot", error="invalid_token"' } })
    }) as unknown as typeof fetch
    let failure: unknown
    try {
      for await (const _chunk of makeAdapter(store, fetchFn, pool).stream(options())) { }
    } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: 'INVALID_CREDENTIAL' })
    expect(sent).toEqual(['Bearer at-1'])
    expect(refreshCalls).toBe(1)
    const accounts = await pool.listAccounts()
    const first = accounts.find((entry) => entry.id === 'cn:u1')!
    expect(first.authStatus).toBe('expired')
    expect(typeof first.authFailedReason).toBe('string')
    expect(first.authFailedReason!.length).toBeGreaterThan(10)
    expect(accounts.find((entry) => entry.id === 'cn:u2')?.authStatus).toBeUndefined()
    expect(accounts.find((entry) => entry.id === 'cn:u2')?.cooldownUntil).toBeUndefined()
  })

  it('never marks renew_dead or rotates when the token endpoint only answers an HTML 401 or 403', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, { selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [] }) })
    for (const n of [1, 2]) await pool.addAccount({
      accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: `u${n}`,
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    const sent: string[] = []
    let refreshCalls = 0
    const fetchFn = (async (url: string, init: any) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1
        return new Response('<html><title>401 Authorization Required</title><body>openresty</body></html>', { status: 401 })
      }
      sent.push(String(init.headers.authorization))
      return new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } })
    }) as unknown as typeof fetch
    let failure: unknown
    try {
      for await (const _chunk of makeAdapter(store, fetchFn, pool).stream(options())) { }
    } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(sent).toEqual(['Bearer at-1'])
    expect(refreshCalls).toBe(1)
    const accounts = await pool.listAccounts()
    expect(accounts.every((account) => account.authStatus === undefined)).toBe(true)
    expect(accounts.find((entry) => entry.id === 'cn:u2')?.cooldownUntil).toBeUndefined()
  })

  it('leaves the sign-in valid and cools only the account when the renewed token is refused too', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, { selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [] }) })
    await pool.addAccount({
      accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: 'u1',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    let chatCalls = 0
    let refreshCalls = 0
    const fetchFn = (async (url: string) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1
        return new Response(JSON.stringify({ code: 0, data: { accessToken: 'at-1-renewed', expiresIn: 3600 } }), { status: 200 })
      }
      chatCalls += 1
      return new Response('<html>401</html>', { status: 401 })
    }) as unknown as typeof fetch
    let failure: unknown
    try {
      for await (const _chunk of makeAdapter(store, fetchFn, pool).stream(options())) { }
    } catch (error) { failure = error }
    expect(chatCalls).toBe(1)
    expect(refreshCalls).toBe(0)
    expect(failure).toMatchObject({ code: 'PROVIDER_ERROR' })
    const account = (await pool.listAccounts())[0]!
    expect(account.authStatus).toBeUndefined()
    expect(account.cooldownUntil).toBeGreaterThan(Date.now())
  })

  it('never spends a refresh token or rotates on bare 401s, and coalesces concurrent 401 cooldowns', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, { selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [] }) })
    for (const n of [1, 2]) {
      await pool.addAccount({
        accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: Date.now() + 3_600_000, region: 'cn',
        domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: `u${n}`,
        sourceFile: '', sourceMtimeMs: 0, source: 'managed',
      })
    }
    const chatAuth: string[] = []
    let refreshCalls = 0
    const fetchFn = (async (url: string, init: any) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) refreshCalls += 1
      chatAuth.push(String(init.headers.authorization))
      return new Response('<html><title>401 Authorization Required</title><body>APISIX</body></html>', { status: 401 })
    }) as unknown as typeof fetch
    const adapter = makeAdapter(store, fetchFn, pool)
    const cooldownSpy = vi.spyOn(pool, 'markCooldown')

    const results = await Promise.allSettled(Array.from({ length: 6 }, async () => {
      for await (const _chunk of adapter.stream(options())) { }
    }))
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    expect(chatAuth.length).toBeGreaterThan(0)
    expect(chatAuth.every((a) => a === 'Bearer at-1')).toBe(true)
    expect(refreshCalls).toBe(0)
    expect(cooldownSpy).toHaveBeenCalledTimes(1)
    const accounts = await pool.listAccounts()
    const refused = accounts.find((account) => account.id === 'cn:u1')!
    expect(refused.authStatus).toBeUndefined()
    expect(refused.cooldownUntil).toBeGreaterThan(Date.now())
    expect(accounts.find((account) => account.id === 'cn:u2')?.cooldownUntil).toBeUndefined()
  })

  it('annotates www-authenticate Session has been revoked without spending RT or rotating', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, { selection: () => ({ selectedAccountId: 'cn:u1', hiddenAccountIds: [] }) })
    for (const n of [1, 2]) await pool.addAccount({
      accessToken: `at-${n}`, refreshToken: `rt-${n}`, expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: `u${n}`,
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    const sent: string[] = []
    let refreshCalls = 0
    const fetchFn = (async (url: string, init: any) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) refreshCalls += 1
      sent.push(String(init.headers.authorization))
      return new Response('<html><title>401 Authorization Required</title></html>', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="copilot", error="invalid_token", error_description="Session has been revoked, please login again"' },
      })
    }) as unknown as typeof fetch
    let failure: unknown
    try {
      for await (const _chunk of makeAdapter(store, fetchFn, pool).stream(options())) { }
    } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(String((failure as Error).message)).toContain('Session has been revoked')
    expect(sent).toEqual(['Bearer at-1'])
    expect(refreshCalls).toBe(0)
    const accounts = await pool.listAccounts()
    expect(accounts[0]?.authStatus).toBeUndefined()
    expect(accounts[0]?.cooldownUntil).toBeGreaterThan(Date.now())
    expect(accounts[1]?.cooldownUntil).toBeUndefined()
  })

  it('never asks a pinned intl account for a cn-only model', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store, { selection: () => ({ selectedAccountId: 'intl:u2', hiddenAccountIds: [] }) })
    await pool.addAccount({
      accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: 'u1',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    await pool.addAccount({
      accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: Date.now() + 3_600_000, region: 'intl',
      domain: 'www.codebuddy.ai', backend: 'https://www.codebuddy.ai', uid: 'u2',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    })
    const sent: string[] = []
    const fetchFn = (async (url: string, init: any) => {
      sent.push(`${new URL(String(url)).host} ${String(init.headers.authorization)}`)
      return new Response(SSE_BODY, { status: 200 })
    }) as unknown as typeof fetch
    for await (const _chunk of makeAdapter(store, fetchFn, pool).stream({ ...options(), model: 'minimax-m4' })) { }
    expect(sent).toEqual(['copilot.tencent.com Bearer at-1'])
  })

  it('never refreshes or rewrites a desktop-owned credential after a bare HTTP 401', async () => {
    const file = path.join(await makeAuthDir({ 'workbuddy-desktop.info': desktopFile({ uid: 'u1', accessToken: 'desktop-at', refreshToken: 'desktop-rt' }) }), 'workbuddy-desktop.info')
    const before = await fs.readFile(file, 'utf8')
    const store = createWorkBuddyStore(path.dirname(file))
    const { pool } = makePool(store)
    await pool.syncDesktopAccounts()
    let refreshCalls = 0
    let chatCalls = 0
    const fetchFn = (async (url: string) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1
        return new Response(JSON.stringify({ code: 0, data: { accessToken: 'rotated-at', refreshToken: 'rotated-rt', expiresIn: 3600 } }), { status: 200 })
      }
      chatCalls += 1
      return new Response('<html><title>401 Authorization Required</title><body>APISIX</body></html>', { status: 401 })
    }) as unknown as typeof fetch
    let failure: unknown
    try {
      for await (const _chunk of makeAdapter(store, fetchFn, pool).stream(options())) { }
    } catch (error) { failure = error }

    expect(failure).toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(String((failure as Error).message)).toContain('NOT marked invalid')
    expect(refreshCalls).toBe(0)
    expect(chatCalls).toBe(1)
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    const accounts = await pool.listAccounts()
    expect(accounts[0]?.authStatus).toBeUndefined()
    expect(accounts[0]?.cooldownUntil).toBeGreaterThan(Date.now())
  })

  it('points at the desktop owner on invalid_token 401 without spending its token or rotating', async () => {
    const file = path.join(await makeAuthDir({ 'workbuddy-desktop.info': desktopFile({ uid: 'u1', accessToken: 'desktop-at', refreshToken: 'desktop-rt' }) }), 'workbuddy-desktop.info')
    const before = await fs.readFile(file, 'utf8')
    const store = createWorkBuddyStore(path.dirname(file))
    const { pool } = makePool(store)
    await pool.syncDesktopAccounts()
    let chatCalls = 0
    const fetchFn = (async (url: string) => {
      chatCalls += 1
      return new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } })
    }) as unknown as typeof fetch
    let failure: unknown
    try {
      for await (const _chunk of makeAdapter(store, fetchFn, pool).stream(options())) { }
    } catch (error) { failure = error }

    expect(String((failure as Error).message)).toContain('desktop owns this sign-in')
    expect(chatCalls).toBe(1)
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect((await pool.listAccounts())[0]?.authStatus).toBeUndefined()
  })

  it('adopts and replays with the desktop client replacement after a 401 without touching its file', async () => {
    const dir = await makeAuthDir({ 'workbuddy-desktop.info': desktopFile({ uid: 'u1', accessToken: 'desktop-at-1', refreshToken: 'desktop-rt-1' }) })
    const file = path.join(dir, 'workbuddy-desktop.info')
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    await pool.syncDesktopAccounts()
    const official = JSON.stringify(desktopFile({
      uid: 'u1', accessToken: 'desktop-at-2', refreshToken: 'desktop-rt-2', expiresAt: Date.now() + 7_200_000,
    }), null, 2)
    const sent: string[] = []
    let refreshCalls = 0
    const fetchFn = (async (url: string, init: any) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1
        return new Response(JSON.stringify({ code: 0, data: { accessToken: 'plugin-at', refreshToken: 'plugin-rt', expiresIn: 3600 } }), { status: 200 })
      }
      sent.push(String(init.headers.authorization))
      if (sent.length === 1) {
        await fs.writeFile(file, official, 'utf8')
        return new Response('<html>401</html>', { status: 401 })
      }
      return new Response(SSE_BODY, { status: 200 })
    }) as unknown as typeof fetch

    const chunks: any[] = []
    for await (const chunk of makeAdapter(store, fetchFn, pool).stream(options())) chunks.push(chunk)

    expect(sent).toEqual(['Bearer desktop-at-1', 'Bearer desktop-at-2'])
    expect(refreshCalls).toBe(0)
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('ok')
    expect(await fs.readFile(file, 'utf8')).toBe(official)
    const effective = await pool.getEffectiveCredential(new Set(), fetchFn)
    expect(effective.credentials.accessToken).toBe('desktop-at-2')
    expect(effective.credentials.refreshToken).toBe('desktop-rt-2')
  })

  it('shares one renewal between a pooled request and a direct credential-store refresh', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    const stale: WorkBuddyCredentials = {
      accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: 'u1',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    }
    await store.addManaged(stale)
    await pool.addAccount(stale)
    let refreshCalls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchFn = (async (url: string) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1
        await gate
        return new Response(JSON.stringify({
          code: 0,
          data: { accessToken: 'at-rotated', refreshToken: 'rt-rotated', expiresIn: 3600 },
        }), { status: 200 })
      }
      return new Response(SSE_BODY, { status: 200 })
    }) as unknown as typeof fetch
    const stored = (await store.read({ force: true, accountId: 'cn:u1' }))!
    const direct = store.ensureFresh(stored, (current) => refreshCredentials(current, { fetchFn }))
    const pooled = pool.getEffectiveCredential(new Set(), fetchFn)
    await new Promise((resolve) => setTimeout(resolve, 20))
    release()
    const [viaStore, viaPool] = await Promise.all([direct, pooled])

    expect(refreshCalls).toBe(1)
    expect(viaStore.refreshToken).toBe('rt-rotated')
    expect(viaPool.credentials.refreshToken).toBe('rt-rotated')
    expect((await store.read({ force: true, accountId: 'cn:u1' }))?.refreshToken).toBe('rt-rotated')
    const pooledRow = (await pool.read()).accounts.find((account) => account.id === 'cn:u1')
    expect(pooledRow?.credentials.refreshToken).toBe('rt-rotated')
  })

  it('keeps a fresh sign-in when an older renewal finishes later', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const old: WorkBuddyCredentials = {
      accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() + 1000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: 'u1',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    }
    await store.addManaged(old)
    const stored = (await store.read({ force: true, accountId: 'cn:u1' }))!
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let refreshStarted!: () => void
    const started = new Promise<void>((resolve) => { refreshStarted = resolve })
    const renewal = store.renew(stored, async (current) => {
      refreshStarted()
      await gate
      return { ...current, accessToken: 'at-old-refreshed', refreshToken: 'rt-old-refreshed', expiresAt: Date.now() + 3_600_000 }
    })
    await started
    const relogin = { ...stored, accessToken: 'at-relogin', refreshToken: 'rt-relogin', expiresAt: Date.now() + 7_200_000 }
    await store.addManaged(relogin)
    release()
    const result = await renewal

    expect(result.accessToken).toBe('at-relogin')
    expect(result.refreshToken).toBe('rt-relogin')
    const persisted = (await store.read({ force: true, accountId: 'cn:u1' }))!
    expect(persisted.accessToken).toBe('at-relogin')
    expect(persisted.refreshToken).toBe('rt-relogin')
  })

  it('adopts a newer sign-in from the credential store without spending the old refresh token', async () => {
    const dir = await makeAuthDir({})
    const store = createWorkBuddyStore(dir)
    const { pool } = makePool(store)
    const old: WorkBuddyCredentials = {
      accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() + 3_600_000, region: 'cn',
      domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com', uid: 'u1',
      sourceFile: '', sourceMtimeMs: 0, source: 'managed',
    }
    await store.addManaged(old)
    await pool.addAccount(old)
    await store.addManaged({ ...old, accessToken: 'at-relogin', refreshToken: 'rt-relogin', expiresAt: Date.now() + 7_200_000 })
    let refreshCalls = 0
    const fetchFn = (async () => {
      refreshCalls += 1
      throw new Error('the old refresh token must not be spent')
    }) as unknown as typeof fetch
    const effective = await pool.getEffectiveCredential(new Set(), fetchFn)

    expect(refreshCalls).toBe(0)
    expect(effective.credentials.accessToken).toBe('at-relogin')
    expect(effective.credentials.refreshToken).toBe('rt-relogin')
    expect((await pool.read()).accounts[0]?.credentials.refreshToken).toBe('rt-relogin')
  })
})
