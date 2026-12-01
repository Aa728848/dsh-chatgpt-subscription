import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { CopilotAccountPool, type CopilotAccountPoolOptions } from '../../../src/host/providers/copilot/account-pool.ts'
import { CopilotLoginManager, idleFlow } from '../../../src/host/providers/copilot/oauth.ts'
import { registerCopilotRoutes } from '../../../src/host/providers/copilot/routes.ts'
import { CopilotSettingsStore } from '../../../src/host/providers/copilot/token-store.ts'
import type { CopilotLoginFlowDto, CopilotWebStatus } from '../../../src/shared/copilot-contracts.ts'

const HOST = '127.0.0.1:3000'
const ORIGIN = 'http://127.0.0.1:3000'

interface Captured { status: number; body: Record<string, unknown> }

class MemoryBackend<T> {
  private data: T | null = null
  async load(): Promise<T | null> { return this.data === null ? null : JSON.parse(JSON.stringify(this.data)) as T }
  async save(data: T): Promise<void> { this.data = JSON.parse(JSON.stringify(data)) as T }
  async clear(): Promise<void> { this.data = null }
}

function fakeExchange(): { response: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: {} }
  const response = {
    statusCode: 0,
    setHeader() { return response },
    end(raw?: string) {
      captured.status = response.statusCode
      captured.body = raw === undefined || raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>
    },
  } as unknown as ServerResponse
  return { response, captured }
}

function fakeRequest(input: { url: string; method?: string; body?: unknown }): IncomingMessage {
  const request = {
    url: input.url,
    method: input.method ?? 'GET',
    headers: { host: HOST, origin: ORIGIN },
    async *[Symbol.asyncIterator]() {
      if (input.body !== undefined) yield Buffer.from(JSON.stringify(input.body))
    },
    destroy() {},
  } as unknown as IncomingMessage
  return request
}

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'copilot-routes-'))
  const settings = new CopilotSettingsStore(path.join(dir, 'settings.json'))
  const pool = new CopilotAccountPool({
    backend: new MemoryBackend() as unknown as NonNullable<CopilotAccountPoolOptions['backend']>,
  })
  let flow: CopilotLoginFlowDto = {
    ...idleFlow(),
    status: 'pending',
    userCode: 'ABCD-1234',
    verificationUri: 'https://github.com/login/device',
    expiresAt: Date.now() + 60_000,
  }
  const cancel = vi.fn(() => { flow = idleFlow() })
  const login = {
    cancel,
    status: () => ({ ...flow }),
  } as unknown as CopilotLoginManager
  const registrations: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
  const ctx = {
    webServer: {
      register(options: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) {
        registrations.push(options)
        return () => undefined
      },
    },
    emit: vi.fn(),
  } as unknown as Context
  registerCopilotRoutes(ctx, {
    settings,
    accountPool: pool,
    login,
    catalog: () => ({ models: [], source: 'fallback' }),
    serving: () => true,
    conflict: () => null,
  })
  const handler = registrations[0]!.handler
  const call = async (input: { url: string; method?: string; body?: unknown }): Promise<Captured> => {
    const { response, captured } = fakeExchange()
    await handler(fakeRequest(input), response)
    return captured
  }
  return { call, cancel, pool, settings }
}

describe('Copilot settings routes', () => {
  it('login/cancel 返回完整 WebStatus，前端不会把登录流 DTO 当成状态渲染', async () => {
    const { call, cancel } = setup()
    const result = await call({ url: '/copilot/api/login/cancel', method: 'POST', body: {} })
    expect(result.status).toBe(200)
    expect(cancel).toHaveBeenCalledOnce()
    const value = result.body.value as CopilotWebStatus
    expect(Array.isArray(value.accounts)).toBe(true)
    expect(Array.isArray(value.models)).toBe(true)
    expect(value.login.status).toBe('idle')
  })

  it('settings 写入后返回完整 WebStatus', async () => {
    const { call, settings } = setup()
    const result = await call({ url: '/copilot/api/settings', method: 'POST', body: { enabledModelIds: [] } })
    expect(result.status).toBe(200)
    const value = result.body.value as CopilotWebStatus
    expect((await settings.read()).enabledModelIds).toEqual([])
    expect(Array.isArray(value.accounts)).toBe(true)
    expect(Array.isArray(value.models)).toBe(true)
  })

  it('accounts 操作后返回完整 WebStatus', async () => {
    const { call, pool } = setup()
    const account = await pool.addAccount({
      githubToken: 'ghu_test',
      login: 'octocat',
      plan: 'individual',
      accessTypeSku: 'individual',
      planLabel: 'Pro',
      host: 'github.com',
      authenticatedAt: 1_700_000_000_000,
    })
    const result = await call({
      url: '/copilot/api/accounts',
      method: 'POST',
      body: { action: 'set-primary', accountId: account.id },
    })
    expect(result.status).toBe(200)
    const value = result.body.value as CopilotWebStatus
    expect(value.accounts).toHaveLength(1)
    expect(Array.isArray(value.models)).toBe(true)
  })
})
