import { describe, expect, it } from 'vitest'
import { AwsQuickPool } from '../../../src/host/providers/aws-quick/pool.ts'
import type { AwsQuickAccountStore, AwsQuickExternalAccount } from '../../../src/host/providers/aws-quick/accounts.ts'
import type { AwsQuickOutpost } from '../../../src/host/providers/aws-quick/outpost.ts'
import type { AwsQuickSettingsStore } from '../../../src/host/providers/aws-quick/settings.ts'

const primary = { dispose: async () => undefined } as unknown as AwsQuickOutpost
const settings = {} as unknown as AwsQuickSettingsStore
function accounts(values: AwsQuickExternalAccount[]): AwsQuickAccountStore { return { read: async () => values } as unknown as AwsQuickAccountStore }
const external = (id: string): AwsQuickExternalAccount => ({ id, name: id, outpostUrl: 'http://127.0.0.1:8781', outpostToken: '12345678' })

describe('AWS Quick outpost pool', () => {
  it('round-robins all lanes when allowed and keeps the primary-only fallback when requested', async () => {
    const pool = new AwsQuickPool(settings, primary, accounts([external('a'), external('b')]))
    expect((await pool.acquire(true))!.id).toBe('desktop')
    expect((await pool.acquire(true))!.id).toBe('a')
    expect((await pool.acquire(true))!.id).toBe('b')
    expect((await pool.acquire(false))!.id).toBe('desktop')
    expect((await pool.acquire(false))!.id).toBe('desktop')
    await pool.dispose()
  })
  it('cools a lane on auth or server failure, retries after cooldown, and clears on success', async () => {
    let now = 1_000; const pool = new AwsQuickPool(settings, primary, accounts([external('a')]), { now: () => now, cooldownMs: 100 })
    pool.reportFailure('a', { status: 401 })
    let statuses = await pool.statuses(); expect(statuses.find((lane) => lane.id === 'a')).toMatchObject({ state: 'cooldown', cooldownUntil: 1_100 })
    // Cursor selects the primary, then skips the cooling external lane.
    expect((await pool.acquire(true))!.id).toBe('desktop')
    expect((await pool.acquire(true))!.id).toBe('desktop')
    now = 1_100
    expect((await pool.acquire(true))!.id).toBe('desktop')
    expect((await pool.acquire(true))!.id).toBe('a')
    statuses = await pool.statuses(); expect(statuses.find((lane) => lane.id === 'a')?.state).toBe('ready')
    pool.reportSuccess('a'); expect((await pool.statuses()).find((lane) => lane.id === 'a')?.lastError).toBeUndefined()
    await pool.dispose()
  })
  it('cools a subscribed lane for HTTP or provider rate limits without cooling validation failures', async () => {
    let now = 1_000; const pool = new AwsQuickPool(settings, primary, accounts([external('a'), external('b')]), { now: () => now, cooldownMs: 100 })
    try {
      pool.reportFailure('a', { status: 429 }); pool.reportFailure('b', { code: 'RATE_LIMIT' })
      const statuses = await pool.statuses()
      expect(statuses.find((lane) => lane.id === 'a')).toMatchObject({ state: 'cooldown', cooldownUntil: 1_100 })
      expect(statuses.find((lane) => lane.id === 'b')).toMatchObject({ state: 'cooldown', cooldownUntil: 1_100 })
      expect((await pool.acquire(true))!.id).toBe('desktop')
      now = 1_100; expect((await pool.acquire(true))!.id).toBe('a')
    } finally { await pool.dispose() }
  })
  it('does not cool a lane for an ordinary request validation error', async () => {
    const pool = new AwsQuickPool(settings, primary, accounts([external('a')]))
    pool.reportFailure('a', { code: 'INVALID_REQUEST', status: 400 })
    expect((await pool.statuses()).find((lane) => lane.id === 'a')?.state).toBe('ready')
    await pool.dispose()
  })
  it('skips lanes whose real session quota is exhausted until the reported reset and exposes measured usage', async () => {
    let now = 1_800_000_000_000; const resetSeconds = now / 1000 + 120
    const primary = { dispose: async () => undefined, profileUsage: async () => ({ session: { used: 100, limit: 100, resetsAt: resetSeconds, resumeInMinutes: 2 }, monthly: { used: 10, limit: 600, resetsAt: now / 1000 + 86400 } }) } as unknown as AwsQuickOutpost
    const externalOutpost = { dispose: async () => undefined, profileUsage: async () => ({ session: { used: 5, limit: 10 }, monthly: { used: 60, limit: 600 } }) } as unknown as AwsQuickOutpost
    const pool = new AwsQuickPool(settings, primary, accounts([external('a')]), { now: () => now, quotaTtlMs: 1 }); await pool.lanes(); (pool as unknown as { external: Map<string, { outpost: AwsQuickOutpost }> }).external.get('a')!.outpost = externalOutpost
    const picked = await pool.acquire(true); expect(picked?.id).toBe('a')
    const statuses = await pool.statuses(); expect(statuses.find((lane) => lane.id === 'desktop')).toMatchObject({ state: 'cooldown', cooldownUntil: resetSeconds * 1000, quota: { session: { used: 100, limit: 100, remainingPercent: 0, resetsAt: resetSeconds, resumeInMinutes: 2 }, monthly: { remainingPercent: 98.3 } } }); expect(statuses.find((lane) => lane.id === 'a')).toMatchObject({ state: 'ready', quota: { session: { used: 5, limit: 10, remainingPercent: 50 }, monthly: { remainingPercent: 90 } } })
    now = resetSeconds * 1000
  })
  it('keeps a lane eligible when its usage endpoint is unavailable instead of fabricating quota or cooling it', async () => {
    const primary = { dispose: async () => undefined, profileUsage: async () => { throw Object.assign(new Error('usage unavailable'), { status: 503 }) } } as unknown as AwsQuickOutpost
    const pool = new AwsQuickPool(settings, primary, accounts([external('a')])); expect((await pool.acquire(true))?.id).toBe('desktop'); const status = (await pool.statuses()).find((lane) => lane.id === 'desktop'); expect(status?.state).toBe('ready'); expect(status?.quota).toBeUndefined(); await pool.dispose()
  })
})