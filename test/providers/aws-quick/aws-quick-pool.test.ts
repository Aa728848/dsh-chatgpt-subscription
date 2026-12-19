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
  it('round-robins tool-free turns but never sends a DSH tool turn to an external outpost', async () => {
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
  it('does not cool a lane for an ordinary request validation error', async () => {
    const pool = new AwsQuickPool(settings, primary, accounts([external('a')]))
    pool.reportFailure('a', { code: 'INVALID_REQUEST', status: 400 })
    expect((await pool.statuses()).find((lane) => lane.id === 'a')?.state).toBe('ready')
    await pool.dispose()
  })
})
