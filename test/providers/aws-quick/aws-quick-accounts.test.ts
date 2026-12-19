import { describe, expect, it } from 'vitest'
import { AwsQuickAccountStore, normalizeQuickOutpostUrl, parseAwsQuickAccounts } from '../../../src/host/providers/aws-quick/accounts.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'

type Vault = { accounts: Array<{ id: string; name: string; outpostUrl: string; outpostToken: string }> }
function memoryBackend(): CredentialStore<Vault> {
  let value: Vault | null = null
  return { load: async () => value === null ? null : structuredClone(value), save: async (next) => { value = structuredClone(next) }, clear: async () => { value = null } }
}

describe('AWS Quick external account store', () => {
  it('accepts only credential-free loopback outpost URLs', () => {
    expect(normalizeQuickOutpostUrl('http://127.0.0.1:8781/')).toBe('http://127.0.0.1:8781')
    expect(normalizeQuickOutpostUrl('https://localhost:8782/outpost/')).toBe('https://localhost:8782/outpost')
    expect(normalizeQuickOutpostUrl('http://[::1]:8783')).toBe('http://[::1]:8783')
    expect(normalizeQuickOutpostUrl('https://example.com:8781')).toBeNull()
    expect(normalizeQuickOutpostUrl('http://user:pass@127.0.0.1:8781')).toBeNull()
    expect(normalizeQuickOutpostUrl('http://127.0.0.1:8781/?x=1')).toBeNull()
  })
  it('keeps bearer tokens out of plain settings and returns only metadata', async () => {
    const backend = memoryBackend(); const store = new AwsQuickAccountStore('virtual://accounts.json', backend)
    const added = await store.add({ name: ' Backup ', outpostUrl: 'http://127.0.0.1:8781/', outpostToken: 'secret-token-12345' })
    expect(added.name).toBe('Backup')
    const read = await new AwsQuickAccountStore('virtual://accounts.json', backend).read()
    expect(read).toHaveLength(1); expect(read[0]!.outpostToken).toBe('secret-token-12345')
    expect(JSON.stringify({ id: read[0]!.id, name: read[0]!.name, outpostUrl: read[0]!.outpostUrl })).not.toContain('secret-token')
    expect(await store.remove(added.id)).toBe(true); expect(await store.read()).toEqual([])
  })
  it('rejects malformed persisted accounts instead of partially using them', () => {
    expect(parseAwsQuickAccounts({ accounts: [{ id: 'a', name: 'A', outpostUrl: 'https://remote.example', outpostToken: '12345678' }] })).toEqual([])
    expect(parseAwsQuickAccounts({ accounts: [{ id: 'a', name: 'A', outpostUrl: 'http://localhost:8781', outpostToken: 'short' }] })).toEqual([])
    expect(parseAwsQuickAccounts({ accounts: [{ id: 'a', name: 'A', outpostUrl: 'http://localhost:8781', outpostToken: '12345678' }] })).toHaveLength(1)
  })
})
