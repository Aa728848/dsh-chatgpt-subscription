import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { makeCredentialStorageRoute } from '../../src/host/runtime/credential-storage/routes.ts'
import { CREDENTIAL_STORAGE_PATH } from '../../src/shared/credential-storage.ts'
import type { PoolStorageDto } from '../../src/shared/contracts.ts'

function responseOf() {
  let code = 0
  let payload = ''
  const response = { writeHead: (value: number) => { code = value }, setHeader: () => {}, end: (value: string) => { payload = value } } as unknown as ServerResponse
  return { response, read: () => ({ code, body: JSON.parse(payload) as Record<string, unknown> }) }
}

function request(method: string, body?: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    headers: { host: '127.0.0.1:3080', ...headers },
    async *[Symbol.asyncIterator]() { if (text !== '') yield Buffer.from(text) },
  } as unknown as IncomingMessage
}

const KEYRING: PoolStorageDto = { mode: 'keyring', backend: 'keyring', encrypted: true }
const CREDENTIALS: PoolStorageDto = { mode: 'credentials', backend: 'credentials', encrypted: false }

describe('global credential storage route', () => {
  it('reads the selected backend and returns the saved choice', async () => {
    const read = vi.fn(async () => KEYRING)
    const update = vi.fn(async () => CREDENTIALS)
    const route = makeCredentialStorageRoute({ read, update })
    expect(route.path).toBe(CREDENTIAL_STORAGE_PATH)
    const first = responseOf()
    await route.handler(request('GET'), first.response)
    expect(first.read()).toEqual({ code: 200, body: { ok: true, value: KEYRING } })
    const second = responseOf()
    await route.handler(request('POST', { mode: 'credentials' }, { origin: 'http://127.0.0.1:3080' }), second.response)
    expect(update).toHaveBeenCalledWith('credentials')
    expect(second.read()).toEqual({ code: 200, body: { ok: true, value: CREDENTIALS } })
  })

  it('rejects cross-origin, malformed and unsupported writes before calling the controller', async () => {
    const update = vi.fn(async () => CREDENTIALS)
    const route = makeCredentialStorageRoute({ read: async () => KEYRING, update })
    const cross = responseOf()
    await route.handler(request('POST', { mode: 'credentials' }, { origin: 'https://evil.example' }), cross.response)
    expect(cross.read().code).toBe(403)
    for (const body of [{ mode: 'auto' }, { mode: 1 }, null, 'credentials']) {
      const bad = responseOf()
      await route.handler(request('POST', body, { origin: 'http://127.0.0.1:3080' }), bad.response)
      expect(bad.read().code).toBe(400)
    }
    const wrongMethod = responseOf()
    await route.handler(request('DELETE'), wrongMethod.response)
    expect(wrongMethod.read().code).toBe(405)
    expect(update).not.toHaveBeenCalled()
  })
})
