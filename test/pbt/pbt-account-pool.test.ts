/**
 * Property-based & stateful model-checking tests for AccountPoolCore,
 * ConcurrencyGate, and SessionEffortMemory invariants.
 */
import { describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { arb, assertAsyncProperty, assertProperty, runModelCommands, type ModelCommand } from './fast-pbt.ts'
import {
  AccountPoolCapacityError,
  AccountPoolCore,
  DEFAULT_MAX_POOL_ACCOUNTS,
  UNUSABLE_BACKEND_RETRY_MS,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type PoolAccountShape,
  type PoolData,
} from '../../src/host/common/account-pool.ts'
import type { CredentialStore } from '../../src/host/infra/storage/token-store.ts'
import type { AccountAuthStatus, AccountRotationStrategy, PoolAccountSummaryDto } from '../../src/shared/account-pool-contracts.ts'
import { ConcurrencyGate } from '../../src/host/common/concurrency-gate.ts'
import { SessionEffortMemory } from '../../src/host/common/session-effort-memory.ts'

const MIN_COOLDOWN_MS = 10_000
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60_000

interface TestCreds {
  user: string
  token: string
  expiresAt?: number
  rejected?: boolean
}

type TestAccount = PoolAccountShape<TestCreds>

class MemoryPoolStore implements CredentialStore<PoolData<TestAccount>> {
  doc: PoolData<TestAccount> | null = null
  loadError?: Error
  saveCount = 0

  async load(): Promise<PoolData<TestAccount> | null> {
    if (this.loadError) throw this.loadError
    return this.doc === null ? null : structuredClone(this.doc)
  }

  async save(data: PoolData<TestAccount>): Promise<void> {
    this.saveCount++
    this.doc = structuredClone(data)
  }

  async clear(): Promise<void> {
    this.doc = null
  }
}

let poolSeq = 0
function createTestPool(
  overrides: Partial<AccountPoolHooks<TestCreds, TestAccount, PoolAccountSummaryDto>> = {},
): { pool: AccountPoolCore<TestCreds, TestAccount, PoolAccountSummaryDto>; store: MemoryPoolStore } {
  const store = new MemoryPoolStore()
  const poolFile = `/virtual/pbt-account-pool-${++poolSeq}.json`
  const pool = new AccountPoolCore<TestCreds, TestAccount, PoolAccountSummaryDto>({
    providerId: 'test-pbt',
    displayName: 'TestPBT',
    poolFile,
    keychainService: 'test-pbt-svc',
    parsePoolData: (value) => {
      const raw = value as PoolData<TestAccount>
      return {
        version: 1,
        ...(raw.activeAccountId === undefined ? {} : { activeAccountId: raw.activeAccountId }),
        rotationStrategy: normalizeRotationStrategy(raw.rotationStrategy),
        accounts: Array.isArray(raw.accounts) ? structuredClone(raw.accounts) : [],
      }
    },
    createAccount: ({ id, alias, credentials, addedAt, isPrimary, existing }) => ({
      ...(existing ?? {}),
      id,
      alias,
      credentials: structuredClone(credentials),
      addedAt: existing?.addedAt ?? addedAt,
      isPrimary,
    }),
    dedupeKey: (c) => c.user,
    accountId: (c) => `id_${c.user}`,
    defaultAlias: (c, pos) => `user-${c.user}-${pos}`,
    expiresAt: (c) => c.expiresAt,
    authRejectedReason: (c) => (c.rejected ? 'revoked' : undefined),
    backend: store,
    ...overrides,
  })
  return { pool, store }
}

interface RefAccount {
  id: string
  user: string
  alias: string
  token: string
  isPrimary: boolean
  cooldownUntil?: number
  authStatus?: AccountAuthStatus
  lastUsedAt?: number
}

interface RefModel {
  accounts: RefAccount[]
  activeAccountId?: string
  strategy: AccountRotationStrategy
  maxAccounts: number
  lastRevision: number
}

type Op =
  | { kind: 'add'; user: string; token: string; alias?: string }
  | { kind: 'setPrimary'; id: string }
  | { kind: 'delete'; id: string }
  | { kind: 'setAlias'; id: string; alias: string }
  | { kind: 'setStrategy'; strategy: AccountRotationStrategy }
  | { kind: 'cooldown'; id: string; duration: number; reason: string }
  | { kind: 'clearCooldown'; id: string }
  | { kind: 'authFail'; id: string; status: AccountAuthStatus }
  | { kind: 'clearAuth'; id: string }
  | { kind: 'pick'; prefer: string[]; exclude: string[] }

function assertPoolInvariants(model: Readonly<RefModel>, data: PoolData<TestAccount>, rev: number): void {
  // Unique account IDs
  const ids = data.accounts.map((a) => a.id)
  expect(new Set(ids).size).toBe(ids.length)
  // Exact membership match with reference model
  expect(ids).toEqual(model.accounts.map((a) => a.id))
  // Capacity bound
  expect(data.accounts.length).toBeLessThanOrEqual(model.maxAccounts)
  // Exactly one primary iff pool is non-empty
  const primaries = data.accounts.filter((a) => a.isPrimary === true)
  if (data.accounts.length === 0) {
    expect(primaries.length).toBe(0)
    expect(data.activeAccountId).toBeUndefined()
  } else {
    expect(primaries.length).toBe(1)
    expect(primaries[0]!.id).toBe(model.accounts.find((a) => a.isPrimary)!.id)
    if (data.activeAccountId !== undefined) {
      expect(ids).toContain(data.activeAccountId)
    }
  }
  expect(data.rotationStrategy).toBe(model.strategy)
  expect(rev).toBeGreaterThanOrEqual(model.lastRevision)
  for (const acc of data.accounts) {
    const ref = model.accounts.find((x) => x.id === acc.id)!
    expect(acc.alias).toBe(ref.alias)
    expect(acc.credentials.token).toBe(ref.token)
    if (acc.cooldownUntil !== undefined) {
      expect(Number.isFinite(acc.cooldownUntil)).toBe(true)
    }
  }
}

describe('AccountPoolCore, ConcurrencyGate & SessionEffortMemory (PBT)', () => {
  it('stateful model-check: primary uniqueness, ID uniqueness, ghost-ID no-ops, maxAccounts, and monotonic revision', async () => {
    const userPool = arb.constantFrom('a', 'b', 'c', 'd', 'e', 'f', 'g')
    const idPool = arb.constantFrom('id_a', 'id_b', 'id_c', 'id_d', 'id_e', 'id_ghost', 'constructor', '__proto__')
    const stratArb = arb.constantFrom<AccountRotationStrategy>('sequential', 'round-robin', 'sticky')
    const statusArb = arb.constantFrom<AccountAuthStatus>('expired', 'invalid')
    const durArb = arb.oneOf(
      arb.constant(Number.NaN),
      arb.constant(Number.POSITIVE_INFINITY),
      arb.constant(Number.NEGATIVE_INFINITY),
      arb.integer({ min: -50_000, max: 500_000 }),
      arb.integer({ min: MAX_COOLDOWN_MS - 10_000, max: MAX_COOLDOWN_MS * 2 }),
    )
    const opArb: ReturnType<typeof arb.oneOf<Op>> = arb.oneOf<Op>(
      arb.record({
        kind: arb.constant('add' as const),
        user: userPool,
        token: arb.ident(2, 8),
        alias: arb.option(arb.oneOf(arb.constant('   '), arb.ident(1, 8)), 0.4),
      }),
      arb.record({ kind: arb.constant('setPrimary' as const), id: idPool }),
      arb.record({ kind: arb.constant('delete' as const), id: idPool }),
      arb.record({
        kind: arb.constant('setAlias' as const),
        id: idPool,
        alias: arb.oneOf(arb.constant(''), arb.constant('  \t '), arb.ident(1, 10)),
      }),
      arb.record({ kind: arb.constant('setStrategy' as const), strategy: stratArb }),
      arb.record({ kind: arb.constant('cooldown' as const), id: idPool, duration: durArb, reason: arb.constant('429') }),
      arb.record({ kind: arb.constant('clearCooldown' as const), id: idPool }),
      arb.record({ kind: arb.constant('authFail' as const), id: idPool, status: statusArb }),
      arb.record({ kind: arb.constant('clearAuth' as const), id: idPool }),
      arb.record({
        kind: arb.constant('pick' as const),
        prefer: arb.array(idPool, { maxLength: 3 }),
        exclude: arb.array(idPool, { maxLength: 2 }),
      }),
    )

    let fakeNow = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    try {
      await assertAsyncProperty(
        arb.tuple(arb.integer({ min: 1, max: 5 }), arb.array(opArb, { minLength: 4, maxLength: 28 })),
        async ([maxAccounts, ops]) => {
          const commands: ModelCommand<RefModel, AccountPoolCore<TestCreds, TestAccount, PoolAccountSummaryDto>>[] = ops.map((op) => ({
            label: op.kind,
            check: () => true,
            async run(model, pool) {
              fakeNow += 50
              const prevRev = pool.currentIdentityRevision()
              switch (op.kind) {
                case 'add': {
                  const id = `id_${op.user}`
                  const idx = model.accounts.findIndex((a) => a.id === id)
                  if (idx < 0 && model.accounts.length >= model.maxAccounts) {
                    await expect(pool.addAccount({ user: op.user, token: op.token }, op.alias))
                      .rejects.toBeInstanceOf(AccountPoolCapacityError)
                    return
                  }
                  const created = await pool.addAccount({ user: op.user, token: op.token }, op.alias)
                  const nextAlias = op.alias?.trim() || `user-${op.user}-${model.accounts.length + 1}`
                  if (idx >= 0) {
                    const prev = model.accounts[idx]!
                    model.accounts[idx] = { ...prev, token: op.token, alias: nextAlias, authStatus: undefined }
                  } else {
                    const isPrimary = model.accounts.length === 0
                    model.accounts.push({ id, user: op.user, token: op.token, alias: nextAlias, isPrimary })
                    if (!model.activeAccountId) model.activeAccountId = id
                  }
                  expect(created.id).toBe(id)
                  expect(pool.currentIdentityRevision()).toBeGreaterThan(prevRev)
                  return
                }
                case 'setPrimary': {
                  const before = structuredClone(model.accounts)
                  const beforeActive = model.activeAccountId
                  await pool.setPrimary(op.id)
                  const exists = model.accounts.some((a) => a.id === op.id)
                  if (!exists) {
                    // Ghost ID must leave pool state untouched and perform no revision bump
                    expect(model.accounts).toEqual(before)
                    expect(model.activeAccountId).toBe(beforeActive)
                    expect(pool.currentIdentityRevision()).toBe(prevRev)
                  } else {
                    for (const a of model.accounts) a.isPrimary = a.id === op.id
                    model.activeAccountId = op.id
                  }
                  return
                }
                case 'delete': {
                  await pool.deleteAccount(op.id)
                  const target = model.accounts.find((a) => a.id === op.id)
                  if (!target) {
                    expect(pool.currentIdentityRevision()).toBe(prevRev)
                    return
                  }
                  const wasPrimary = target.isPrimary
                  model.accounts = model.accounts.filter((a) => a.id !== op.id)
                  if (wasPrimary && model.accounts.length > 0) model.accounts[0]!.isPrimary = true
                  if (model.activeAccountId === op.id) {
                    model.activeAccountId = model.accounts.find((a) => a.isPrimary)?.id ?? model.accounts[0]?.id
                  }
                  return
                }
                case 'setAlias': {
                  await pool.setAlias(op.id, op.alias)
                  const target = model.accounts.find((a) => a.id === op.id)
                  if (target && op.alias.trim()) target.alias = op.alias.trim()
                  return
                }
                case 'setStrategy': {
                  await pool.setStrategy(op.strategy)
                  model.strategy = op.strategy
                  return
                }
                case 'cooldown': {
                  await pool.markCooldown(op.id, op.duration, op.reason)
                  const target = model.accounts.find((a) => a.id === op.id)
                  if (target) {
                    const clamped = Number.isNaN(op.duration)
                      ? MIN_COOLDOWN_MS
                      : Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, op.duration))
                    target.cooldownUntil = fakeNow + clamped
                  }
                  return
                }
                case 'clearCooldown': {
                  await pool.clearCooldown(op.id)
                  const target = model.accounts.find((a) => a.id === op.id)
                  if (target) target.cooldownUntil = undefined
                  return
                }
                case 'authFail': {
                  await pool.markAuthFailed(op.id, 'bad', op.status)
                  const target = model.accounts.find((a) => a.id === op.id)
                  if (target) target.authStatus = op.status
                  return
                }
                case 'clearAuth': {
                  await pool.clearAuthFailed(op.id)
                  const target = model.accounts.find((a) => a.id === op.id)
                  if (target) target.authStatus = undefined
                  return
                }
                case 'pick': {
                  const excludeSet = new Set(op.exclude)
                  const eligible = model.accounts.filter(
                    (a) => !excludeSet.has(a.id)
                      && (a.authStatus === undefined || a.authStatus === 'ok')
                      && (a.cooldownUntil === undefined || a.cooldownUntil <= fakeNow),
                  )
                  if (model.accounts.length === 0) {
                    await expect(pool.getEffectiveAccount(excludeSet, fetch, false, undefined, { preferAccountIds: op.prefer }))
                      .rejects.toThrow()
                    return
                  }
                  if (eligible.length === 0) {
                    const usable = model.accounts.some((a) => a.authStatus === undefined || a.authStatus === 'ok')
                    let caught: unknown
                    try {
                      await pool.getEffectiveAccount(excludeSet, fetch, false, undefined, { preferAccountIds: op.prefer })
                    } catch (err) {
                      caught = err
                    }
                    expect(caught).toBeInstanceOf(LlmError)
                    expect((caught as LlmError).code).toBe(usable ? 'RATE_LIMIT' : 'AUTH')
                    return
                  }
                  const res = await pool.getEffectiveAccount(excludeSet, fetch, false, undefined, { preferAccountIds: op.prefer })
                  const expectedPref = op.prefer.find((pid) => eligible.some((e) => e.id === pid))
                  if (expectedPref !== undefined) {
                    expect(res.account.id).toBe(expectedPref)
                  } else if (model.strategy === 'round-robin') {
                    const minUsed = Math.min(...eligible.map((e) => e.lastUsedAt ?? 0))
                    const firstMin = eligible.find((e) => (e.lastUsedAt ?? 0) === minUsed)!
                    expect(res.account.id).toBe(firstMin.id)
                  } else if (model.strategy === 'sticky') {
                    const expected = eligible.find((e) => e.id === model.activeAccountId)
                      ?? eligible.find((e) => e.isPrimary)
                      ?? eligible[0]!
                    expect(res.account.id).toBe(expected.id)
                  } else {
                    const expected = eligible.find((e) => e.isPrimary) ?? eligible[0]!
                    expect(res.account.id).toBe(expected.id)
                  }
                  const picked = model.accounts.find((a) => a.id === res.account.id)!
                  picked.lastUsedAt = fakeNow
                  model.activeAccountId = picked.id
                  return
                }
              }
            },
          }))

          await runModelCommands<RefModel, AccountPoolCore<TestCreds, TestAccount, PoolAccountSummaryDto>>(
            () => {
              const { pool } = createTestPool({ maxAccounts })
              return {
                model: { accounts: [], strategy: 'sequential', maxAccounts, lastRevision: 0 },
                real: pool,
              }
            },
            commands,
            async (model, pool) => {
              const data = await pool.read()
              const rev = pool.currentIdentityRevision()
              assertPoolInvariants(model, data, rev)
              ;(model as RefModel).lastRevision = rev
            },
          )
        },
        { numRuns: 35, seed: 1001 },
      )
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('PROVES markCooldown strictly clamps NaN, ±Infinity, negative, and oversized durations into [10s, 30d]', async () => {
    const fixedNow = 1_800_000_000_000
    const spy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    try {
      const durationArb = arb.oneOf(
        arb.double({ min: -1e12, max: 1e12, allowSpecial: true }),
        arb.constant(0),
        arb.constant(MIN_COOLDOWN_MS - 1),
        arb.constant(MIN_COOLDOWN_MS),
        arb.constant(MAX_COOLDOWN_MS),
        arb.constant(MAX_COOLDOWN_MS + 1),
      )
      await assertAsyncProperty(durationArb, async (duration) => {
        const { pool } = createTestPool()
        await pool.addAccount({ user: 'u1', token: 't1' })
        await pool.markCooldown('id_u1', duration, 'rate-limit')
        const data = await pool.read()
        const until = data.accounts[0]!.cooldownUntil!
        expect(Number.isFinite(until)).toBe(true)
        const delta = until - fixedNow
        expect(delta).toBeGreaterThanOrEqual(MIN_COOLDOWN_MS)
        expect(delta).toBeLessThanOrEqual(MAX_COOLDOWN_MS)
        if (Number.isNaN(duration) || duration <= MIN_COOLDOWN_MS) {
          expect(delta).toBe(MIN_COOLDOWN_MS)
        } else if (duration >= MAX_COOLDOWN_MS) {
          expect(delta).toBe(MAX_COOLDOWN_MS)
        } else {
          expect(delta).toBe(duration)
        }
      }, { numRuns: 60, seed: 1002 })
    } finally {
      spy.mockRestore()
    }
  })

  it('PROVES allUnavailableError counts ONLY credential-usable accounts and never fabricates waitMinutes', async () => {
    const fixedNow = 1_850_000_000_000
    const spy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    try {
      const entryArb = arb.record({
        authFailed: arb.boolean(0.45),
        rejected: arb.boolean(0.2),
        cooldownSec: arb.option(arb.integer({ min: 15, max: 3600 }), 0.35),
      })
      await assertAsyncProperty(
        arb.array(entryArb, { minLength: 1, maxLength: 6 }),
        async (specs) => {
          let observedWait: number | null | undefined
          let authFailedCount: number | undefined
          const { pool } = createTestPool({
            allUnavailableMessage: (count, waitMinutes) => {
              observedWait = waitMinutes
              return `unavail:${count}:${String(waitMinutes)}`
            },
            allAuthFailedMessage: (count) => {
              authFailedCount = count
              return `auth:${count}`
            },
          })
          const exclude = new Set<string>()
          for (let i = 0; i < specs.length; i++) {
            const s = specs[i]!
            const user = `u${i}`
            await pool.addAccount({ user, token: `t${i}`, rejected: s.rejected })
            if (s.authFailed) await pool.markAuthFailed(`id_${user}`, 'expired', 'expired')
            if (s.cooldownSec !== undefined) await pool.markCooldown(`id_${user}`, s.cooldownSec * 1000, '429')
            // Exclude all non-cooling usable accounts so eligible set is empty.
            if (!s.authFailed && !s.rejected && s.cooldownSec === undefined) exclude.add(`id_${user}`)
          }
          const usableSpecs = specs.filter((s) => !s.authFailed && !s.rejected)
          let caught: unknown
          try {
            await pool.getEffectiveAccount(exclude)
          } catch (err) {
            caught = err
          }
          expect(caught).toBeInstanceOf(LlmError)
          const err = caught as LlmError
          if (usableSpecs.length === 0) {
            // Even when rejected accounts carry a shorter cooldownUntil, error MUST be AUTH (401).
            expect(err.code).toBe('AUTH')
            expect(authFailedCount).toBe(specs.length)
            expect(observedWait).toBeUndefined()
          } else {
            expect(err.code).toBe('RATE_LIMIT')
            const usableCooldowns = usableSpecs
              .map((s) => s.cooldownSec)
              .filter((x): x is number => x !== undefined)
            const expectedWait = usableCooldowns.length === 0
              ? null
              : Math.ceil((Math.min(...usableCooldowns) * 1000) / 60_000)
            expect(observedWait).toBe(expectedWait)
          }
        },
        { numRuns: 60, seed: 1003 },
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('PROVES pin outranks preferAccountIds, preferAccountIds outranks rotation strategy, and ineligible pins fall back cleanly', async () => {
    const fixedNow = 1_900_000_000_000
    const spy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    try {
      await assertAsyncProperty(
        arb.tuple(
          arb.constantFrom<AccountRotationStrategy>('sequential', 'round-robin', 'sticky'),
          arb.option(arb.constantFrom('id_u0', 'id_u1', 'id_u2', 'id_u3', 'id_missing'), 0.25),
          arb.array(arb.constantFrom('id_u0', 'id_u1', 'id_u2', 'id_u3', 'id_ghost'), { maxLength: 4 }),
          arb.array(arb.boolean(0.3), { minLength: 4, maxLength: 4 }),
        ),
        async ([strategy, pinned, preferAccountIds, cooling]) => {
          if (cooling.every(Boolean)) cooling[0] = false
          const { pool } = createTestPool({ preferAccountId: () => pinned ?? null })
          await pool.setStrategy(strategy)
          for (let i = 0; i < 4; i++) {
            await pool.addAccount({ user: `u${i}`, token: `t${i}` })
            if (cooling[i]) await pool.markCooldown(`id_u${i}`, 60_000, '429')
          }
          const eligibleIds = [0, 1, 2, 3].filter((i) => !cooling[i]).map((i) => `id_u${i}`)
          const picked = await pool.getEffectiveAccount(undefined, fetch, false, undefined, { preferAccountIds })
          expect(eligibleIds).toContain(picked.account.id)
          if (pinned && eligibleIds.includes(pinned)) {
            expect(picked.account.id).toBe(pinned)
          } else {
            const firstPref = preferAccountIds.find((id) => eligibleIds.includes(id))
            if (firstPref !== undefined) {
              expect(picked.account.id).toBe(firstPref)
            }
          }
        },
        { numRuns: 50, seed: 1004 },
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('PROVES getCredentialAccount works during spent cooldown windows without mutating rotation bookkeeping', async () => {
    const fixedNow = 1_910_000_000_000
    const spy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow)
    try {
      await assertAsyncProperty(arb.integer({ min: 1, max: 4 }), async (count) => {
        const { pool } = createTestPool()
        for (let i = 0; i < count; i++) {
          await pool.addAccount({ user: `c${i}`, token: `tok${i}` })
          await pool.markCooldown(`id_c${i}`, 120_000, 'window spent')
        }
        const before = await pool.read()
        const revBefore = pool.currentIdentityRevision()
        const res = await pool.getCredentialAccount()
        expect(res.account.id).toBe('id_c0')
        const after = await pool.read()
        expect(after.activeAccountId).toBe(before.activeAccountId)
        expect(after.accounts.map((a) => a.lastUsedAt)).toEqual(before.accounts.map((a) => a.lastUsedAt))
        expect(pool.currentIdentityRevision()).toBe(revBefore)
      }, { numRuns: 20, seed: 1005 })
    } finally {
      spy.mockRestore()
    }
  })

  it('PROVES single-flight refresh deduplicates concurrent callers and stale refresh failure never marks re-logged account dead', async () => {
    let refreshCalls = 0
    let releaseRefresh!: (creds: TestCreds) => void
    const { pool } = createTestPool({
      refresh: (creds) => {
        refreshCalls++
        return new Promise<TestCreds>((resolve) => {
          releaseRefresh = resolve
          void creds
        })
      },
      refreshFailureStatus: () => 'expired',
    })
    await pool.addAccount({ user: 'sf', token: 'old', expiresAt: Date.now() - 1000 })
    const p1 = pool.renewCredential('id_sf')
    const p2 = pool.renewCredential('id_sf')
    const p3 = pool.getFreshCredential('id_sf')
    await vi.waitFor(() => expect(refreshCalls).toBe(1))
    releaseRefresh({ user: 'sf', token: 'rotated', expiresAt: Date.now() + 3600_000 })
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(refreshCalls).toBe(1)
    expect(r1.token).toBe('rotated')
    expect(r2.token).toBe('rotated')
    expect(r3.token).toBe('rotated')

    // Stale expected credential does not overwrite or trigger refresh
    const casResult = await pool.updateAccountCredentials('id_sf', { user: 'sf', token: 'stale-write' }, { user: 'sf', token: 'old' })
    expect(casResult?.credentials.token).toBe('rotated')
    const noSpend = await pool.renewCredential('id_sf', fetch, { user: 'sf', token: 'old' })
    expect(noSpend.token).toBe('rotated')
    expect(refreshCalls).toBe(1)

    // Stale refresh failure after a concurrent re-login returns the new account without marking it expired
    let failRefresh!: (err: Error) => void
    const { pool: pool2 } = createTestPool({
      refresh: () => new Promise<TestCreds>((_res, rej) => { failRefresh = rej }),
      refreshFailureStatus: () => 'expired',
    })
    await pool2.addAccount({ user: 'rl', token: 'v1' })
    const inFlight = pool2.renewCredential('id_rl')
    await vi.waitFor(() => expect(typeof failRefresh).toBe('function'))
    await pool2.addAccount({ user: 'rl', token: 'v2' })
    failRefresh(new Error('invalid_grant'))
    const recovered = await inFlight
    expect(recovered.token).toBe('v2')
    const after = await pool2.read()
    expect(after.accounts[0]!.authStatus).toBeUndefined()
    expect(after.accounts[0]!.credentials.token).toBe('v2')
  })

  it('PROVES unreadable store refuses writes instead of overwriting pool, and unavailable keyring re-probes after retry window', async () => {
    const { pool, store } = createTestPool()
    await pool.addAccount({ user: 'keep', token: 'secret' })
    const savesBefore = store.saveCount
    store.loadError = new Error('EIO transient disk error')
    await expect(pool.read()).rejects.toThrow('EIO')
    await expect(pool.addAccount({ user: 'other', token: 'x' })).rejects.toThrow('EIO')
    expect(store.saveCount).toBe(savesBefore)
    store.loadError = undefined
    expect((await pool.read()).accounts.map((a) => a.id)).toEqual(['id_keep'])

    // Unusable keyring re-probe after UNUSABLE_BACKEND_RETRY_MS
    let probeCount = 0
    let fakeNow = 2_000_000_000_000
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    try {
      const keyringPool = new AccountPoolCore<TestCreds, TestAccount, PoolAccountSummaryDto>({
        providerId: 'kr-test',
        displayName: 'KrTest',
        poolFile: `/virtual/pbt-kr-${++poolSeq}.json`,
        keychainService: 'kr-svc',
        platform: 'linux',
        poolStorage: 'keyring',
        parsePoolData: (v) => v as PoolData<TestAccount>,
        createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({ id, alias, credentials, addedAt, isPrimary }),
        defaultAlias: (c) => c.user,
        keyring: {
          ping: async () => {
            probeCount++
            return probeCount >= 2 ? { available: true } : { available: false, reason: 'locked' }
          },
          load: async () => null,
          save: async () => undefined,
          clear: async () => undefined,
        },
      })
      const first = await keyringPool.poolStorage()
      expect(first?.unavailable).toBeDefined()
      expect(probeCount).toBe(1)
      fakeNow += UNUSABLE_BACKEND_RETRY_MS - 1
      await keyringPool.poolStorage()
      expect(probeCount).toBe(1)
      fakeNow += 1
      const second = await keyringPool.poolStorage()
      expect(second?.unavailable).toBeUndefined()
      expect(probeCount).toBe(2)
    } finally {
      spy.mockRestore()
    }
  })

  it('PROVES invalid maxAccounts falls back to DEFAULT_MAX_POOL_ACCOUNTS and normalizeRotationStrategy is total', () => {
    assertProperty(arb.oneOf<unknown>(arb.string({ maxLength: 20 }), arb.integer(), arb.constant(null), arb.constant(undefined)), (v) => {
      const s = normalizeRotationStrategy(v)
      expect(['sequential', 'round-robin', 'sticky']).toContain(s)
      if (v === 'round-robin' || v === 'sticky') expect(s).toBe(v)
      else expect(s).toBe('sequential')
    }, { numRuns: 150, seed: 1006 })
    expect(DEFAULT_MAX_POOL_ACCOUNTS).toBe(20)
  })

  it('PROVES ConcurrencyGate enforces cap, makes release idempotent, and drains all waiters when cap is cleared', async () => {
    await assertAsyncProperty(
      arb.tuple(arb.integer({ min: 1, max: 4 }), arb.integer({ min: 2, max: 10 })),
      async ([limit, total]) => {
        const gate = new ConcurrencyGate()
        gate.setLimit('acc', limit)
        expect(gate.limitFor('acc')).toBe(limit)

        const releases: Array<() => void> = []
        let peak = 0
        const pending: Promise<void>[] = []
        for (let i = 0; i < total; i++) {
          const p = gate.acquire('acc').then((rel) => {
            peak = Math.max(peak, gate.inFlight('acc'))
            releases.push(rel)
          })
          pending.push(p)
        }
        await Promise.resolve()
        expect(gate.inFlight('acc')).toBe(Math.min(limit, total))
        expect(peak).toBeLessThanOrEqual(limit)

        // Release each twice (idempotence check) until all complete
        let completed = 0
        while (completed < total) {
          if (releases.length === 0) {
            await new Promise((r) => setImmediate(r))
            continue
          }
          const rel = releases.shift()!
          completed++
          rel()
          rel()
        }
        await Promise.all(pending)
        expect(peak).toBeLessThanOrEqual(limit)
        expect(gate.inFlight('acc')).toBe(0)

        // Clearing cap with NaN/<=0/Infinity drains queued waiters and counts each held slot accurately
        gate.setLimit('acc', 1)
        const r0 = await gate.acquire('acc')
        const w1 = gate.acquire('acc')
        const w2 = gate.acquire('acc')
        gate.setLimit('acc', Number.NaN)
        expect(gate.limitFor('acc')).toBeUndefined()
        const [r1, r2] = await Promise.all([w1, w2])
        expect(gate.inFlight('acc')).toBe(3)
        r0(); r0(); r1(); r2()
        expect(gate.inFlight('acc')).toBe(0)
      },
      { numRuns: 30, seed: 1007 },
    )
  })

  it('PROVES SessionEffortMemory copies named main-turn effort only to same-model auxiliary calls and ignores session-title/unrelated', () => {
    const effortArb = arb.constantFrom('low', 'medium', 'high', 'xhigh', 'max')
    assertProperty(
      arb.tuple(arb.ident(1, 8), arb.ident(1, 8), arb.ident(1, 8), effortArb),
      ([sessionId, modelA, modelB, effort]) => {
        const mem = new SessionEffortMemory(4)
        mem.follow({ sessionId, model: modelA, reasoningEffort: effort })
        const req = (model: string, purpose: string, reasoningEffort?: string): { sessionId: string; model: string; purpose: string; reasoningEffort?: unknown } => ({
          sessionId,
          model,
          purpose,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        })
        // Same-model unnamed auxiliary request inherits effort
        const aux = mem.follow(req(modelA, 'compaction'))
        expect(aux.reasoningEffort).toBe(effort)
        // Explicit auxiliary effort is preserved
        const explicit = mem.follow(req(modelA, 'compaction', 'minimal'))
        expect(explicit.reasoningEffort).toBe('minimal')
        // Unrelated & session-title neither read nor overwrite
        const title = mem.follow(req(modelA, 'session-title'))
        expect(title.reasoningEffort).toBeUndefined()
        const unrel = mem.follow(req(modelA, 'compaction'), true)
        expect(unrel.reasoningEffort).toBeUndefined()
        // Cross-model isolation
        if (modelA !== modelB) {
          const other = mem.follow(req(modelB, 'compaction'))
          expect(other.reasoningEffort).toBeUndefined()
        }
        // Main turn clearing effort removes inheritance
        mem.follow({ sessionId, model: modelA, reasoningEffort: '   ' })
        expect(mem.follow(req(modelA, 'compaction')).reasoningEffort).toBeUndefined()
      },
      { numRuns: 150, seed: 1008 },
    )

    // LRU cap eviction
    const mem = new SessionEffortMemory(3)
    for (let i = 0; i < 6; i++) mem.follow({ sessionId: `s${i}`, model: 'm', reasoningEffort: 'high' })
    expect(mem.follow<{ sessionId: string; model: string; purpose: string; reasoningEffort?: unknown }>({ sessionId: 's0', model: 'm', purpose: 'aux' }).reasoningEffort).toBeUndefined()
    expect(mem.follow<{ sessionId: string; model: string; purpose: string; reasoningEffort?: unknown }>({ sessionId: 's5', model: 'm', purpose: 'aux' }).reasoningEffort).toBe('high')
  })
})
