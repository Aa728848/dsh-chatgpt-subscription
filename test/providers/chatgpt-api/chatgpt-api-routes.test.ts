import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import { ChatGptApiAccountPool, type ChatGptApiPoolAccount } from '../../../src/host/providers/chatgpt-api/account-pool.ts'
import { ChatGptApiCatalogManager } from '../../../src/host/providers/chatgpt-api/catalog-manager.ts'
import { ChatGptApiSettingsStore, defaultChatGptApiSettings } from '../../../src/host/providers/chatgpt-api/token-store.ts'
import { getChatGptApiWebStatus, registerChatGptApiRoutes } from '../../../src/host/providers/chatgpt-api/routes.ts'
import { CHATGPT_API_PROVIDER_ID, CHATGPT_API_ROUTE_PREFIX } from '../../../src/shared/chatgpt-api-contracts.ts'

let home = ''
let settings: ChatGptApiSettingsStore
let pool: ChatGptApiAccountPool
let catalog: ChatGptApiCatalogManager

function memoryPool(): ChatGptApiAccountPool {
  let data: PoolData<ChatGptApiPoolAccount> = { version: 1, rotationStrategy: 'sequential', accounts: [] }
  const backend: CredentialStore<PoolData<ChatGptApiPoolAccount>> = {
    load: async () => structuredClone(data),
    save: async value => { data = structuredClone(value) },
    clear: async () => { data = { version: 1, rotationStrategy: 'sequential', accounts: [] } },
  }
  return new ChatGptApiAccountPool({ backend })
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chatgpt-api-routes-'))
  process.env.DSH_HOME = home
  settings = new ChatGptApiSettingsStore(path.join(home, 'settings.json'))
  await settings.write(defaultChatGptApiSettings())
  pool = memoryPool()
  catalog = new ChatGptApiCatalogManager(pool, settings, { fetchFn: vi.fn() as unknown as typeof fetch })
})
afterEach(async () => {
  delete process.env.DSH_HOME
  await fs.unlink(path.join(home, 'settings.json')).catch(() => undefined)
  await fs.rmdir(home).catch(() => undefined)
})

describe('ChatGPT API routes', () => {
  it('reports the primary account and the model table without leaking the key', async () => {
    await pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-secret', alias: 'Primary' })
    const status = await getChatGptApiWebStatus(pool, settings, catalog, { serving: true, conflict: null })
    expect(status.providerId).toBe(CHATGPT_API_PROVIDER_ID)
    expect(status.authenticated).toBe(true)
    expect(status.accounts[0]?.baseUrl).toBe('https://api.openai.com')
    expect(status.models.length).toBeGreaterThan(0)
    expect(JSON.stringify(status)).not.toContain('sk-secret')
    expect(status.serving).toBe(true)
    expect(status.conflict).toBeNull()
  })

  it('mounts its handler under the line route prefix', () => {
    const register = vi.fn((definition: { path: string }) => {
      expect(definition.path).toBe(CHATGPT_API_ROUTE_PREFIX)
      return () => undefined
    })
    const ctx = { webServer: { register }, emit: vi.fn() } as never
    const dispose = registerChatGptApiRoutes(ctx, pool, settings, catalog, {})
    expect(register).toHaveBeenCalledTimes(1)
    expect(typeof dispose).toBe('function')
  })
})
