import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import { ComposioAccountPool, type ComposioPoolAccount } from '../../../src/host/providers/composio/account-pool.ts'
import { registerComposioRoutes } from '../../../src/host/providers/composio/routes.ts'
import { ComposioCredentialStore, ComposioSettingsStore, defaultComposioSettings, type ComposioCredentials } from '../../../src/host/providers/composio/token-store.ts'

function memoryBackend<T>() {
  let value: T | null = null
  const backend: CredentialStore<T> = {
    load: async () => value === null ? null : structuredClone(value),
    save: async next => { value = structuredClone(next) },
    clear: async () => { value = null },
  }
  return backend
}

function setup() {
  const emit = vi.fn()
  let handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> = async () => undefined
  const store = new ComposioCredentialStore('composio-route-test.json', memoryBackend<ComposioCredentials>())
  const pool = new ComposioAccountPool({ store, backend: memoryBackend<PoolData<ComposioPoolAccount>>() })
  const settings = { read: async () => defaultComposioSettings() } as unknown as ComposioSettingsStore
  const ctx = { emit, webServer: { register: (route: { handler: typeof handler }) => { handler = route.handler; return () => undefined } } } as unknown as Context
  registerComposioRoutes(ctx, store, settings, {}, pool)
  async function call(method: string, url: string, body?: unknown, origin = 'http://dsh.local') {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as IncomingMessage
    request.method = method
    request.url = url
    request.headers = { host: 'dsh.local', origin }
    let status = 0
    let text = ''
    const response = {
      writeHead(code: number) { status = code },
      end(chunk: string) { text += chunk },
    } as unknown as ServerResponse
    await handler(request, response)
    return { status, json: text === '' ? null : JSON.parse(text) as Record<string, unknown> }
  }
  return { emit, pool, call }
}

describe('Composio account import routes', () => {
  it('imports a JSON array atomically and keeps session values out of the response', async () => {
    const { emit, pool, call } = setup()
    const batch = JSON.stringify([
      { alias: 'First', orgSlug: 'team.+one', cookie: 'wos-session=route-session-one' },
      { orgSlug: 'team.two', cookie: 'wos-session=route-session-two' },
    ])
    const imported = await call('POST', '/composio/api/accounts/import', { input: batch })
    expect(imported.status).toBe(200)
    expect(imported.json?.ok).toBe(true)
    const value = imported.json?.value as { accounts: unknown[]; poolInstalled: boolean }
    expect(value.poolInstalled).toBe(true)
    expect(value.accounts).toHaveLength(2)
    expect(JSON.stringify(imported.json)).not.toContain('route-session-one')
    expect(JSON.stringify(imported.json)).not.toContain('route-session-two')
    expect((await pool.listAccounts()).find(account => account.orgSlug === 'team.+one')?.alias).toBe('First')
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')

    const invalid = await call('POST', '/composio/api/accounts/import', {
      input: JSON.stringify([{ orgSlug: 'new.workspace', cookie: 'wos-session=route-session-three' }, { orgSlug: 'missing.cookie' }]),
    })
    expect(invalid.status).toBe(400)
    expect(JSON.stringify(invalid.json)).not.toContain('route-session-three')
    expect(await pool.listAccounts()).toHaveLength(2)
  })

  it('rejects cross-origin batch imports without writing accounts', async () => {
    const { pool, call } = setup()
    const denied = await call('POST', '/composio/api/accounts/import', {
      input: JSON.stringify([{ orgSlug: 'team.one', cookie: 'wos-session=route-session-one' }]),
    }, 'https://evil.example')
    expect(denied.status).toBe(403)
    expect(await pool.listAccounts()).toEqual([])
  })
})
