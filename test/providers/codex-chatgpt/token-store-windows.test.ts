import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WindowsDpapiTokenStore,
  setNativeDpapiBackendForTests,
} from '../../../src/host/infra/storage/token-store-windows.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  setNativeDpapiBackendForTests(undefined)
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe.skipIf(process.platform !== 'win32')('WindowsDpapiTokenStore', () => {
  it('round-trips with CurrentUser DPAPI and never writes plaintext', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-codex-dpapi-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'oauth.dpapi')
    const store = new WindowsDpapiTokenStore(path)
    const credentials = {
      accessToken: 'access-super-secret',
      refreshToken: 'refresh-super-secret',
      expiresAt: Date.now() + 60_000,
      accountId: 'account-id',
    }

    await store.save(credentials)
    expect(await store.load()).toEqual(credentials)
    const raw = await readFile(path)
    expect(raw.toString('utf8')).not.toContain('access-super-secret')
    expect(raw.toString('utf8')).not.toContain('refresh-super-secret')
    const refreshed = { ...credentials, accessToken: 'refreshed-access-secret', refreshToken: 'rotated-refresh-secret' }
    await store.save(refreshed)
    expect(await store.load()).toEqual(refreshed)
    expect((await readFile(path)).toString('utf8')).not.toContain('rotated-refresh-secret')
    await store.clear()
    expect(await store.load()).toBeNull()
  }, 30_000)

  it('uses in-process native DPAPI backend when available without spawning PowerShell', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-codex-dpapi-native-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'nested', 'oauth.dpapi')
    const xor = (buf: Uint8Array) => Buffer.from(buf.map((byte) => byte ^ 0x5a))
    const protect = vi.fn<(plain: Uint8Array) => Buffer | null>((plain) => xor(plain))
    const unprotect = vi.fn<(cipher: Uint8Array) => Buffer | null>((cipher) => xor(cipher))
    setNativeDpapiBackendForTests({ protect, unprotect })

    const store = new WindowsDpapiTokenStore(path)
    expect(await store.load()).toBeNull()
    expect(unprotect).not.toHaveBeenCalled()

    const credentials = {
      accessToken: 'native-access',
      refreshToken: 'native-refresh',
      expiresAt: Date.now() + 60_000,
      accountId: 'account-native',
    }
    await store.save(credentials)
    expect(protect).toHaveBeenCalledTimes(1)
    expect((await readFile(path)).toString('utf8')).not.toContain('native-access')

    expect(await store.load()).toEqual(credentials)
    expect(unprotect).toHaveBeenCalledTimes(1)
    // Cached read on unchanged file must not decrypt again.
    expect(await store.load()).toEqual(credentials)
    expect(unprotect).toHaveBeenCalledTimes(1)

    // Corrupt ciphertext fails explicitly instead of returning null.
    unprotect.mockReturnValueOnce(null)
    await writeFile(path, Buffer.from('corrupt-bytes'))
    await expect(store.load()).rejects.toThrow('DPAPI credential read failed')

    await store.clear()
    expect(await store.load()).toBeNull()
  })

  it('interoperates byte-for-byte between in-process native DPAPI and PowerShell fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-codex-dpapi-interop-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'oauth.dpapi')
    const first = {
      accessToken: 'interop-native-to-ps',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 60_000,
      accountId: 'acc-1',
    }
    const second = {
      accessToken: 'interop-ps-to-native',
      refreshToken: 'refresh-2',
      expiresAt: Date.now() + 120_000,
      accountId: 'acc-2',
    }

    // Encrypt with default (native koffi when present), decrypt via PowerShell fallback.
    await new WindowsDpapiTokenStore(path).save(first)
    setNativeDpapiBackendForTests(null)
    expect(await new WindowsDpapiTokenStore(path).load()).toEqual(first)

    // Encrypt via PowerShell fallback, decrypt with default (native koffi when present).
    await new WindowsDpapiTokenStore(path).save(second)
    setNativeDpapiBackendForTests(undefined)
    expect(await new WindowsDpapiTokenStore(path).load()).toEqual(second)
  }, 30_000)
})
