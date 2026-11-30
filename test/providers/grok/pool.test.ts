import { describe, expect, it } from 'vitest'
import { GrokCredentialStore, parseGrokCredentials, type GrokCredentials } from '../../../src/host/providers/grok/token-store.ts'
import { GrokAccountPool } from '../../../src/host/providers/grok/pool.ts'

function memory<T>() {
  let value: T | null = null
  return { load: async () => value, save: async (next: T) => { value = next }, clear: async () => { value = null } }
}
const apiKey = (key: string, alias: string): GrokCredentials => parseGrokCredentials({ mode: 'api-key', apiKey: key, accountLabel: alias, authenticatedAt: Date.now() })

describe('Grok account pool', () => {
  it('projects the legacy single account as the primary row', async () => {
    const store = new GrokCredentialStore('/tmp/grok-pool-legacy.json', memory() as never)
    await store.write(apiKey('legacy-key', 'legacy@example.test'))
    const pool = new GrokAccountPool({ store, backend: memory() as never })
    const data = await pool.read()
    expect(data.accounts).toHaveLength(1)
    expect(data.accounts[0]).toMatchObject({ isPrimary: true, alias: 'legacy@example.test', credentials: { mode: 'api-key', apiKey: 'legacy-key' } })
    expect(data.accounts[0]?.email).toBe('legacy@example.test')
  })

  it('adds, deduplicates, pins and deletes accounts', async () => {
    const store = new GrokCredentialStore('/tmp/grok-pool-multi.json', memory() as never)
    const pool = new GrokAccountPool({ store, backend: memory() as never })
    const first = await pool.addAccount(apiKey('key-a', 'a@example.test'))
    await pool.addAccount(apiKey('key-b', 'b@example.test'))
    await pool.addAccount(apiKey('key-a', 'a@example.test'))
    expect(await pool.listAccounts()).toHaveLength(2)
    const second = (await pool.read()).accounts.find(account => account.alias === 'b@example.test')
    expect(second).toBeDefined()
    await pool.setPrimary(second!.id)
    expect((await pool.read()).accounts.find(account => account.isPrimary)?.id).toBe(second!.id)
    await pool.deleteAccount(first.id)
    expect(await pool.listAccounts()).toHaveLength(1)
  })
})
