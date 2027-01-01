import { describe, expect, it, beforeEach, vi } from 'vitest'
import {
  AccountPoolCore,
  DEFAULT_MAX_POOL_ACCOUNTS,
  LAST_USED_PERSIST_INTERVAL_MS,
  POOL_REFRESH_MARGIN_MS,
  type AccountPoolHooks,
} from '../../src/host/common/account-pool.ts'
import type { PoolAccountSummaryDto } from '../../src/shared/account-pool-contracts.ts'

class FinalRefreshError extends Error {}

interface ToyCredentials {
  access: string
  refresh: string
  expiresAt: number
  email: string
}

interface ToyAccount {
  id: string
  alias: string
  credentials: ToyCredentials
  addedAt: number
  lastUsedAt?: number
  isPrimary?: boolean
  cooldownUntil?: number
  cooldownReason?: string
  authStatus?: 'ok' | 'expired' | 'invalid'
  authFailedReason?: string
  email?: string
}

class MemoryBackend {
  private data: unknown = null
  async load() { return this.data === null ? null : JSON.parse(JSON.stringify(this.data)) }
  async save(data: unknown) { this.data = JSON.parse(JSON.stringify(data)) }
  async clear() { this.data = null }
}

class CountingBackend extends MemoryBackend {
  fullWrites = 0
  bookkeepingWrites = 0
  override async save(data: unknown) {
    this.fullWrites += 1
    await super.save(data)
  }
  async saveBookkeeping(data: unknown) {
    this.bookkeepingWrites += 1
    await super.save(data)
    return true
  }
}

function parseCredentials(value: unknown): ToyCredentials {
  if (typeof value !== 'object' || value === null) throw new Error('invalid credential payload')
  const record = value as Record<string, unknown>
  if (typeof record.access !== 'string' || typeof record.refresh !== 'string') {
    throw new Error('invalid credential tokens')
  }
  return {
    access: record.access,
    refresh: record.refresh,
    expiresAt: typeof record.expiresAt === 'number' ? record.expiresAt : 0,
    email: typeof record.email === 'string' ? record.email : '',
  }
}

function parsePoolData(value: unknown): { version: 1; activeAccountId?: string; rotationStrategy: 'sequential' | 'round-robin' | 'sticky'; accounts: ToyAccount[] } {
  if (typeof value !== 'object' || value === null) throw new Error('invalid pool payload')
  const record = value as Record<string, unknown>
  const accounts: ToyAccount[] = []
  for (const item of Array.isArray(record.accounts) ? record.accounts : []) {
    if (typeof item !== 'object' || item === null) continue
    const raw = item as Record<string, unknown>
    if (typeof raw.id !== 'string') continue
    accounts.push({
      id: raw.id,
      alias: typeof raw.alias === 'string' ? raw.alias : '账号',
      credentials: parseCredentials(raw.credentials),
      addedAt: typeof raw.addedAt === 'number' ? raw.addedAt : Date.now(),
      ...(typeof raw.lastUsedAt === 'number' ? { lastUsedAt: raw.lastUsedAt } : {}),
      ...(raw.isPrimary === true ? { isPrimary: true } : {}),
      ...(typeof raw.cooldownUntil === 'number' ? { cooldownUntil: raw.cooldownUntil } : {}),
      ...(typeof raw.cooldownReason === 'string' ? { cooldownReason: raw.cooldownReason } : {}),
      ...(raw.authStatus === 'expired' || raw.authStatus === 'invalid' ? { authStatus: raw.authStatus } : {}),
      ...(typeof raw.authFailedReason === 'string' ? { authFailedReason: raw.authFailedReason } : {}),
    })
  }
  return {
    version: 1,
    ...(typeof record.activeAccountId === 'string' ? { activeAccountId: record.activeAccountId } : {}),
    rotationStrategy: record.rotationStrategy === 'round-robin' || record.rotationStrategy === 'sticky'
      ? record.rotationStrategy
      : 'sequential',
    accounts,
  }
}

function makeCredential(n: number, expiresInMs = 3600_000): ToyCredentials {
  return { access: `access-${n}`, refresh: `refresh-${n}`, expiresAt: Date.now() + expiresInMs, email: `acc${n}@example.com` }
}

describe('AccountPoolCore', () => {
  let backend: MemoryBackend
  let refreshCalls: ToyCredentials[]
  let mirrored: Array<ToyCredentials | null>
  let legacy: ToyAccount | null

  const build = (
    overrides: Partial<AccountPoolHooks<ToyCredentials, ToyAccount, PoolAccountSummaryDto>> = {},
  ) => new AccountPoolCore<ToyCredentials, ToyAccount, PoolAccountSummaryDto>({
    providerId: 'toy',
    displayName: 'Toy',
    poolFile: '/tmp/toy-pool.json',
    keychainService: 'dsh-toy-pool',
    parsePoolData,
    createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({
      id,
      alias,
      credentials,
      addedAt,
      isPrimary,
      email: credentials.email,
    }),
    dedupeKey: (credentials) => credentials.email || undefined,
    defaultAlias: (credentials, position) => credentials.email || `账号 ${position}`,
    expiresAt: (credentials) => credentials.expiresAt,
    extendSummary: (account, base) => ({ ...base, email: account.email ?? account.credentials.email }),
    refresh: async (credentials) => {
      refreshCalls.push(credentials)
      return { ...credentials, access: `refreshed-${credentials.access}`, expiresAt: Date.now() + 3600_000 }
    },
    legacyAccount: async () => legacy,
    mirrorPrimary: async (credentials) => { mirrored.push(credentials) },
    backend: backend as never,
    ...overrides,
  })

  beforeEach(() => {
    backend = new MemoryBackend()
    refreshCalls = []
    mirrored = []
    legacy = null
  })

  it('projects the pre-pool single credential as primary without writing on read', async () => {
    legacy = {
      id: 'acc_primary',
      alias: '主账号',
      credentials: makeCredential(1),
      addedAt: Date.now(),
      isPrimary: true,
    }
    const save = vi.spyOn(backend, 'save')
    const pool = build()
    const data = await pool.read()
    expect(data.accounts).toHaveLength(1)
    expect(data.accounts[0]!.isPrimary).toBe(true)
    expect(data.activeAccountId).toBe('acc_primary')
    expect(save).not.toHaveBeenCalled()
    const summaries = await pool.listAccounts()
    expect(summaries).toHaveLength(1)
    expect(summaries[0]!.email).toBe('acc1@example.com')
  })

  it('adds accounts, dedupes by identity and promotes the first one', async () => {
    const pool = build()
    const first = await pool.addAccount(makeCredential(1))
    const second = await pool.addAccount(makeCredential(2), '备用')
    expect(first.isPrimary).toBe(true)
    expect(second.isPrimary).toBe(false)
    expect(mirrored[0]?.email).toBe('acc1@example.com')

    const replaced = await pool.addAccount(makeCredential(2), '备用号')
    expect(replaced.id).toBe(second.id)
    expect(replaced.isPrimary).toBe(false)
    const data = await pool.read()
    expect(data.accounts).toHaveLength(2)
    expect(data.accounts[1]!.alias).toBe('备用号')
  })

  it('refuses more accounts than the pool limit allows', async () => {
    const pool = build({ maxAccounts: 2 })
    await pool.addAccount(makeCredential(1))
    await pool.addAccount(makeCredential(2))
    await expect(pool.addAccount(makeCredential(3))).rejects.toThrow(/最多支持 2 个账号/)
    expect(DEFAULT_MAX_POOL_ACCOUNTS).toBe(20)
  })

  it('sequential prefers the primary, fails over on cooldown, round-robin uses the LRU account', async () => {
    const pool = build()
    const a1 = await pool.addAccount(makeCredential(1), '账号1')
    const a2 = await pool.addAccount(makeCredential(2), '账号2')
    await pool.setPrimary(a1.id)

    expect((await pool.getEffectiveAccount()).account.id).toBe(a1.id)

    await pool.markCooldown(a1.id, 600_000, '429 Rate Limit')
    expect((await pool.getEffectiveAccount()).account.id).toBe(a2.id)
    const cooling = (await pool.listAccounts()).find((account) => account.id === a1.id)
    expect(cooling?.cooldownUntil).toBeGreaterThan(Date.now())
    expect(cooling?.cooldownReason).toBe('429 Rate Limit')

    await pool.clearCooldown(a1.id)
    await pool.setStrategy('round-robin')
    expect((await pool.getEffectiveAccount()).account.id).toBe(a1.id)
  })

  it('sticky keeps the account that served the previous request', async () => {
    const pool = build()
    const a1 = await pool.addAccount(makeCredential(1), '账号1')
    const a2 = await pool.addAccount(makeCredential(2), '账号2')
    await pool.setPrimary(a2.id)
    await pool.setStrategy('sticky')

    expect((await pool.getEffectiveAccount()).account.id).toBe(a2.id)
    await pool.markCooldown(a2.id, 600_000, '429')
    expect((await pool.getEffectiveAccount()).account.id).toBe(a1.id)
    // Sticky holds the active account after cooldown so an upstream prefix cache survives one conversation.
    await pool.clearCooldown(a2.id)
    expect((await pool.getEffectiveAccount()).account.id).toBe(a1.id)
    await pool.setPrimary(a2.id)
    await pool.setStrategy('sequential')
    expect((await pool.getEffectiveAccount()).account.id).toBe(a2.id)
  })

  it('lets a request preference outrank the rotation strategy without overriding a pin', async () => {
    let pinned: string | null = null
    const pool = build({ preferAccountId: () => pinned })
    const a1 = await pool.addAccount(makeCredential(1), '账号1')
    const a2 = await pool.addAccount(makeCredential(2), '账号2')
    await pool.setPrimary(a1.id)

    expect((await pool.getEffectiveAccount(undefined, fetch, false, undefined, {
      preferAccountIds: [a2.id],
    })).account.id).toBe(a2.id)

    // A pin is a standing user decision and outranks a cheaper-account hint.
    pinned = a1.id
    expect((await pool.getEffectiveAccount(undefined, fetch, false, undefined, {
      preferAccountIds: [a2.id],
    })).account.id).toBe(a1.id)
  })

  it('skips a preferred account that cannot serve the request and falls back to the strategy', async () => {
    const pool = build()
    const a1 = await pool.addAccount(makeCredential(1), '账号1')
    const a2 = await pool.addAccount(makeCredential(2), '账号2')
    await pool.setPrimary(a1.id)
    await pool.markCooldown(a2.id, 600_000, '429')

    expect((await pool.getEffectiveAccount(undefined, fetch, false, undefined, {
      preferAccountIds: [a2.id],
    })).account.id).toBe(a1.id)

    expect((await pool.getEffectiveAccount(new Set([a2.id]), fetch, false, undefined, {
      preferAccountIds: [a2.id],
    })).account.id).toBe(a1.id)
  })

  it('treats a preference naming no eligible account as no preference at all', async () => {
    const pool = build()
    const a1 = await pool.addAccount(makeCredential(1), '账号1')
    await pool.addAccount(makeCredential(2), '账号2')
    await pool.setPrimary(a1.id)

    expect((await pool.getEffectiveAccount(undefined, fetch, false, undefined, {
      preferAccountIds: ['missing'],
    })).account.id).toBe(a1.id)
    expect((await pool.getEffectiveAccount(undefined, fetch, false, undefined, {
      preferAccountIds: [],
    })).account.id).toBe(a1.id)
  })

  it('raises a RATE_LIMIT error naming the provider when every account is cooling down', async () => {
    const pool = build()
    const a1 = await pool.addAccount(makeCredential(1), '账号1')
    await pool.markCooldown(a1.id, 600_000, 'Quota Exhausted')
    const failure = await pool.getEffectiveAccount().then(
      () => undefined,
      (error: unknown) => error as { code?: string; failure?: { status?: number }; message: string },
    )
    expect(failure?.code).toBe('RATE_LIMIT')
    expect(failure?.failure?.status).toBe(429)
    expect(failure?.message).toMatch(/全部 1 个 Toy 账号均处于配额限制或冷却中/)
  })

  it('reports a rejected pool as AUTH instead of inventing a rate limit and a wait', async () => {
    // No account is usable: report that honestly instead of inventing a cooldown
    // or telling a signed-in user to sign in again.
    const pool = build()
    const a1 = await pool.addAccount(makeCredential(1))
    await pool.addAccount(makeCredential(2))
    await pool.markAuthFailed(a1.id, 'refresh token rejected')
    const second = (await pool.read()).accounts[1]!
    await pool.markAuthFailed(second.id, 'refresh token rejected')

    const failure = await pool.getEffectiveAccount().then(
      () => undefined,
      (error: unknown) => error as { code?: string; failure?: { status?: number }; message: string },
    )
    expect(failure?.code).toBe('AUTH')
    expect(failure?.failure?.status).toBe(401)
    expect(failure?.message).not.toMatch(/429/)
    expect(failure?.message).not.toMatch(/15 分钟/)
    expect(failure?.message).toMatch(/需要重新登录/)
  })

  it('does not call a merely-tried-out pool a credential failure', async () => {
    // The tried set records retries, not credential validity, so it must not demand a new sign-in.
    const pool = build()
    const a1 = await pool.addAccount(makeCredential(1))
    const a2 = await pool.addAccount(makeCredential(2))
    const tried = new Set([a1.id, a2.id])

    const failure = await pool.getEffectiveAccount(tried).then(
      () => undefined,
      (error: unknown) => error as { code?: string; failure?: { status?: number } },
    )
    expect(failure?.code).toBe('RATE_LIMIT')
    expect(failure?.failure?.status).toBe(429)
  })

  it('never names a wait when no cooldown was measured', async () => {
    // The hint receives null when no cooldown could be measured, never a fabricated number.
    const seen: Array<number | null> = []
    const pool = build({
      allUnavailableMessage: (count, waitMinutes) => {
        seen.push(waitMinutes)
        return `${count} unavailable (${waitMinutes})`
      },
    })
    const account = await pool.addAccount(makeCredential(1))
    await pool.markAuthFailed(account.id, 'rejected')

    await expect(pool.getEffectiveAccount()).rejects.toMatchObject({ code: 'AUTH' })
    expect(seen).toEqual([])

    const cooling = await pool.addAccount(makeCredential(2))
    await pool.clearAuthFailed(account.id)
    await pool.markCooldown(account.id, 600_000, '429')
    await pool.markCooldown(cooling.id, 600_000, '429')
    await expect(pool.getEffectiveAccount()).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(seen).toEqual([10])
  })

  it('keeps a failed account in the pool but out of rotation, and restores it on sign-in', async () => {
    const pool = build()
    const a1 = await pool.addAccount(makeCredential(1), '账号1')
    const a2 = await pool.addAccount(makeCredential(2), '账号2')
    await pool.setPrimary(a1.id)

    await pool.markAuthFailed(a1.id, 'Refresh token rejected')
    let accounts = await pool.listAccounts()
    const failed = accounts.find((account) => account.id === a1.id)
    expect(failed?.authStatus).toBe('expired')
    expect(failed?.authFailedReason).toBe('Refresh token rejected')
    expect((await pool.getEffectiveAccount()).account.id).toBe(a2.id)

    const restored = await pool.addAccount(makeCredential(1))
    expect(restored.id).toBe(a1.id)
    accounts = await pool.listAccounts()
    expect(accounts.find((account) => account.id === a1.id)?.authStatus).toBeUndefined()
  })

  it('refreshes an expiring credential and writes it back into the pool', async () => {
    const pool = build()
    await pool.addAccount(makeCredential(1, 10_000), '账号1')
    const { credentials } = await pool.getEffectiveAccount()
    expect(credentials.access).toBe('refreshed-access-1')
    expect(refreshCalls).toHaveLength(1)
    const stored = (await pool.read()).accounts[0]!
    expect(stored.credentials.access).toBe('refreshed-access-1')
    expect(mirrored.at(-1)?.access).toBe('refreshed-access-1')
    expect(POOL_REFRESH_MARGIN_MS).toBe(60_000)
  })

  it('marks an account whose refresh is final and serves the request from another one', async () => {
    const pool = build({
      // The provider classifies a refresh failure; the pool owns marking the account.
      refreshFailureStatus: (error) => (error instanceof FinalRefreshError ? 'expired' : undefined),
      refresh: async () => { throw new FinalRefreshError('refresh token rejected') },
    })
    const dead = await pool.addAccount(makeCredential(1, 0), '账号1')
    const healthy = await pool.addAccount(makeCredential(2), '账号2')
    await pool.setPrimary(dead.id)

    const { account } = await pool.getEffectiveAccount()
    expect(account.id).toBe(healthy.id)
    const marked = (await pool.listAccounts()).find((entry) => entry.id === dead.id)
    expect(marked).toMatchObject({ authStatus: 'expired', authFailedReason: 'refresh token rejected' })
  })

  it('still hands out a credential when only the bookkeeping write fails', async () => {
    const pool = build()
    const account = await pool.addAccount(makeCredential(1), '账号1')
    const failing = new MemoryBackend()
    vi.spyOn(failing, 'load').mockImplementation(async () => JSON.parse(JSON.stringify(await backend.load())))
    vi.spyOn(failing, 'save').mockRejectedValue(new Error('DPAPI credential write failed'))
    const degraded = build({ backend: failing as never })

    const effective = await degraded.getEffectiveAccount()
    expect(effective.account.id).toBe(account.id)
    expect(effective.credentials.access).toBe('access-1')

    // Intent writes stay strict; dropping a cooldown silently would return a rate-limited account to rotation.
    await expect(degraded.markCooldown(account.id, 60_000, '429')).rejects.toThrow()
  })

  it('uses the store bookkeeping commit for usage changes and a full save for credential or policy changes', async () => {
    class BookkeepingBackend extends MemoryBackend {
      fullWrites = 0
      bookkeepingWrites = 0
      override async save(data: unknown) {
        this.fullWrites += 1
        await super.save(data)
      }
      async saveBookkeeping(data: unknown) {
        this.bookkeepingWrites += 1
        await super.save(data)
        return true
      }
    }
    const bookkeeping = new BookkeepingBackend()
    const pool = build({ backend: bookkeeping as never })
    const first = await pool.addAccount(makeCredential(1))
    await pool.addAccount(makeCredential(2))
    bookkeeping.fullWrites = 0

    const picked = await pool.getEffectiveAccount()
    expect(picked.account.id).toBe(first.id)
    expect(bookkeeping.bookkeepingWrites).toBe(1)
    expect(bookkeeping.fullWrites).toBe(0)
    const stored = await bookkeeping.load() as { activeAccountId?: string; accounts: ToyAccount[] }
    expect(stored.activeAccountId).toBe(first.id)
    expect(stored.accounts[0]!.lastUsedAt).toBeTypeOf('number')

    await pool.markCooldown(first.id, 60_000, '429')
    expect(bookkeeping.bookkeepingWrites).toBe(1)
    expect(bookkeeping.fullWrites).toBe(1)
  })

  it('falls back to the verified full save when a store declines the bookkeeping shortcut', async () => {
    class DecliningBackend extends MemoryBackend {
      fullWrites = 0
      attempts = 0
      override async save(data: unknown) {
        this.fullWrites += 1
        await super.save(data)
      }
      async saveBookkeeping() {
        this.attempts += 1
        return false
      }
    }
    const backendWithFallback = new DecliningBackend()
    const pool = build({ backend: backendWithFallback as never })
    const account = await pool.addAccount(makeCredential(1))
    backendWithFallback.fullWrites = 0

    await pool.getEffectiveAccount()
    expect(backendWithFallback.attempts).toBe(1)
    expect(backendWithFallback.fullWrites).toBe(1)
    const stored = await backendWithFallback.load() as { accounts: ToyAccount[] }
    expect(stored.accounts[0]!.id).toBe(account.id)
    expect(stored.accounts[0]!.lastUsedAt).toBeTypeOf('number')
  })

  it('throttles informational last-used writes while routing stays unchanged', async () => {
    let clock = 1_800_000_000_000
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const backend = new CountingBackend()
      const pool = build({ backend: backend as never })
      const account = await pool.addAccount(makeCredential(1))
      backend.fullWrites = 0
      backend.bookkeepingWrites = 0

      for (let index = 0; index < 4; index += 1) {
        clock += 100
        expect((await pool.getEffectiveAccount()).account.id).toBe(account.id)
      }
      expect(backend.bookkeepingWrites).toBe(1)
      expect(backend.fullWrites).toBe(0)
      const stored = await backend.load() as { accounts: ToyAccount[] }
      expect(stored.accounts[0]!.lastUsedAt).toBe(1_800_000_000_100)

      clock = stored.accounts[0]!.lastUsedAt! + LAST_USED_PERSIST_INTERVAL_MS
      await pool.getEffectiveAccount()
      expect(backend.bookkeepingWrites).toBe(2)
      expect((await pool.read()).accounts[0]!.lastUsedAt).toBe(clock)
    } finally {
      now.mockRestore()
    }
  })

  it('keeps a single-account pool on the throttled path when round-robin is selected', async () => {
    let clock = 1_800_000_000_000
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const backend = new CountingBackend()
      const pool = build({ backend: backend as never })
      await pool.addAccount(makeCredential(1))
      await pool.setStrategy('round-robin')
      backend.fullWrites = 0
      backend.bookkeepingWrites = 0

      clock += 100
      await pool.getEffectiveAccount()
      clock += 100
      await pool.getEffectiveAccount()

      expect(backend.bookkeepingWrites).toBe(1)
      expect(backend.fullWrites).toBe(0)
      expect((await pool.read()).rotationStrategy).toBe('round-robin')
      expect((await pool.read()).accounts[0]!.lastUsedAt).toBe(1_800_000_000_100)
    } finally {
      now.mockRestore()
    }
  })

  it('records every round-robin pick so the next request rotates', async () => {
    let clock = 1_800_000_000_000
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const backend = new CountingBackend()
      const pool = build({ backend: backend as never })
      const first = await pool.addAccount(makeCredential(1))
      const second = await pool.addAccount(makeCredential(2))
      await pool.setStrategy('round-robin')
      backend.fullWrites = 0
      backend.bookkeepingWrites = 0

      const picked: string[] = []
      for (let index = 0; index < 3; index += 1) {
        clock += 100
        picked.push((await pool.getEffectiveAccount()).account.id)
      }
      expect(picked).toEqual([first.id, second.id, first.id])
      expect(backend.bookkeepingWrites).toBe(3)
      expect(backend.fullWrites).toBe(0)
      const stored = await backend.load() as { accounts: ToyAccount[] }
      expect(stored.accounts.find((entry) => entry.id === first.id)?.lastUsedAt).toBe(1_800_000_000_300)
      expect(stored.accounts.find((entry) => entry.id === second.id)?.lastUsedAt).toBe(1_800_000_000_200)
    } finally {
      now.mockRestore()
    }
  })

  it('commits an active-account change immediately inside the usage interval', async () => {
    let clock = 1_800_000_000_000
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const backend = new CountingBackend()
      const pool = build({ backend: backend as never })
      const first = await pool.addAccount(makeCredential(1))
      const second = await pool.addAccount(makeCredential(2))
      await pool.write({
        version: 1,
        rotationStrategy: 'sequential',
        activeAccountId: second.id,
        accounts: [
          {
            id: first.id, alias: first.alias, credentials: first.credentials, addedAt: first.addedAt,
            isPrimary: true, lastUsedAt: clock - 1_000,
          },
          {
            id: second.id, alias: second.alias, credentials: second.credentials, addedAt: second.addedAt,
            lastUsedAt: clock - 1_000,
          },
        ],
      })
      backend.fullWrites = 0
      backend.bookkeepingWrites = 0

      clock += 100
      expect((await pool.getEffectiveAccount()).account.id).toBe(first.id)
      expect(backend.bookkeepingWrites).toBe(1)
      expect(backend.fullWrites).toBe(0)
      const stored = await backend.load() as { activeAccountId?: string; accounts: ToyAccount[] }
      expect(stored.activeAccountId).toBe(first.id)
      expect(stored.accounts.find((entry) => entry.id === first.id)?.lastUsedAt).toBe(clock - 1_100)
      expect(stored.accounts.find((entry) => entry.id === second.id)?.lastUsedAt).toBe(clock - 1_100)
    } finally {
      now.mockRestore()
    }
  })

  it('reports a provider description of where credentials live', () => {
    const pool = build()
    expect(pool.path()).toMatch(/toy-pool\.json\.dpapi$|^Keychain: dsh-toy-pool\/|^Secret Service: dsh-toy-pool\//)
  })

  // Rotation decides who serves the next request; it must not gate credential-only
  // calls used by search, fetch, and image.
  describe('credential-only access (getCredentialAccount)', () => {
    const isolated = (overrides: Partial<AccountPoolHooks<ToyCredentials, ToyAccount, PoolAccountSummaryDto>> = {}) =>
      build({ backend: new MemoryBackend() as never, ...overrides })

    it('hands out a credential while every account is cooling down after a 429', async () => {
      const pool = build()
      const account = await pool.addAccount(makeCredential(1))
      await pool.markCooldown(account.id, 600_000, 'Codex 429')

      await expect(pool.getEffectiveAccount()).rejects.toMatchObject({ code: 'RATE_LIMIT' })
      const credential = await pool.getCredentialAccount()
      expect(credential.account.id).toBe(account.id)
      expect(credential.credentials.access).toBe('access-1')
    })

    it('ignores the per-request tried set, which belongs to a retry loop', async () => {
      const pool = build()
      const first = await pool.addAccount(makeCredential(1))
      const second = await pool.addAccount(makeCredential(2))
      await pool.setPrimary(first.id)

      const excluded = new Set([first.id])
      expect((await pool.getCredentialAccount()).account.id).toBe(first.id)
      expect((await pool.getEffectiveAccount(excluded)).account.id).toBe(second.id)
    })

    it('honors the pinned account, so a tool reads the account the card shows', async () => {
      let pinned: string | null = null
      const pool = isolated({ preferAccountId: () => pinned })
      const primary = await pool.addAccount(makeCredential(1), '主账号')
      const second = await pool.addAccount(makeCredential(2))

      expect((await pool.getCredentialAccount()).account.id).toBe(primary.id)
      pinned = second.id
      expect((await pool.getCredentialAccount()).account.id).toBe(second.id)
    })

    it('still refuses an account whose credential is known to be unusable', async () => {
      const pool = build()
      const account = await pool.addAccount(makeCredential(1))
      await pool.markAuthFailed(account.id, 'refresh token rejected')

      // A cooldown is bookkeeping; a rejected sign-in is a credential fact and must surface.
      await expect(pool.getCredentialAccount()).rejects.toMatchObject({ code: 'AUTH' })
    })

    it('does not move the conversational rotation when a tool reads a credential', async () => {
      const pool = build()
      await pool.addAccount(makeCredential(1), '主账号')
      const second = await pool.addAccount(makeCredential(2))
      await pool.getEffectiveAccount()
      const before = (await pool.read()).activeAccountId

      await pool.getCredentialAccount()

      // Auxiliary credential use must not rewrite the active account or age other accounts.
      expect((await pool.read()).activeAccountId).toBe(before)
      expect((await pool.read()).accounts.find((entry) => entry.id === second.id)?.lastUsedAt).toBeUndefined()
    })

    it('does not move an existing choice when an account is signed in again', async () => {
      const pool = build()
      const first = await pool.addAccount(makeCredential(1), '主账号')
      const second = await pool.addAccount(makeCredential(2))
      await pool.setPrimary(second.id)
      expect((await pool.read()).activeAccountId).toBe(second.id)

      // Re-authorizing another account must not re-point rotation at the primary.
      await pool.addAccount(makeCredential(1, 7200_000))
      expect((await pool.read()).activeAccountId).toBe(second.id)

      await pool.addAccount(makeCredential(3))
      const data = await pool.read()
      expect(data.accounts).toHaveLength(3)
      expect(data.activeAccountId).toBe(second.id)
      expect(data.accounts.find((entry) => entry.id === second.id)?.isPrimary).toBe(true)
      expect(data.accounts.find((entry) => entry.id === first.id)?.isPrimary).toBeUndefined()
    })

    it('refreshes an about-to-expire token for a tool and persists the rotated pair', async () => {
      const pool = build()
      const account = await pool.addAccount(makeCredential(1, 10_000))
      const credential = await pool.getCredentialAccount()
      expect(credential.credentials.access).toBe('refreshed-access-1')
      expect(refreshCalls).toHaveLength(1)
      // A rotated pair that is only returned and never stored leaves the pool holding an invalidated token.
      expect((await pool.read()).accounts[0]!.credentials.access).toBe('refreshed-access-1')
      expect(mirrored.at(-1)?.access).toBe('refreshed-access-1')
      expect(account.id).toBe((await pool.read()).accounts[0]!.id)
    })

    it('reports an empty pool with the provider message', async () => {
      const pool = isolated({ legacyAccount: async () => null })
      await expect(pool.getCredentialAccount()).rejects.toThrow(/未登录/)
    })
  })
})
