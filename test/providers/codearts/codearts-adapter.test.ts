import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions as HarnessGenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import { CodeartsAdapter } from '../../../src/host/providers/codearts/adapter.ts'
import { CodeartsAccountPool, type CodeartsPoolAccount } from '../../../src/host/providers/codearts/account-pool.ts'
import { CodeartsCatalogManager } from '../../../src/host/providers/codearts/catalog.ts'
import { CodeartsCredentialStore, CodeartsSettingsStore, type CodeartsCredentials } from '../../../src/host/providers/codearts/token-store.ts'
import { newCodeartsDpopKey } from '../../../src/host/providers/codearts/dpop.ts'
import { PROVIDER_ID } from '../../../src/host/providers/codearts/types.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) await fs.unlink(path.join(dir, name)).catch(() => undefined)
    await fs.rmdir(dir).catch(() => undefined)
  }
})
class CredentialMemory implements CredentialStore<CodeartsCredentials> {
  value: CodeartsCredentials | null = null
  async load() { return this.value }
  async save(value: CodeartsCredentials) { this.value = value }
  async clear() { this.value = null }
}
class PoolMemory implements CredentialStore<PoolData<CodeartsPoolAccount>> {
  constructor(public value: PoolData<CodeartsPoolAccount>) {}
  async load() { return this.value }
  async save(value: PoolData<CodeartsPoolAccount>) { this.value = value }
  async clear() { this.value = { version: 1, rotationStrategy: 'sequential', accounts: [] } }
}
function credentials(): CodeartsCredentials {
  return {
    userId: 'u1', userName: 'Alice', domainId: 'd1', securityToken: 'sts-token',
    accessKeyId: 'AKID', secretAccessKey: 'secret', expiration: '2099-01-01T00:00:00Z',
    refreshToken: 'refresh', clientId: 'codearts-agent', dpopPrivateKey: newCodeartsDpopKey(), authenticatedAt: 1,
  }
}
function account(): CodeartsPoolAccount {
  const value = credentials()
  return { id: 'acc_1', alias: 'Alice', credentials: value, addedAt: 1, isPrimary: true, userId: 'u1', userName: 'Alice', domainId: 'd1' }
}
async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codearts-adapter-')); dirs.push(dir)
  const backend = new PoolMemory({ version: 1, rotationStrategy: 'sequential', accounts: [account()], activeAccountId: 'acc_1' })
  const store = new CodeartsCredentialStore('/tmp/codearts-adapter-test', new CredentialMemory())
  const pool = new CodeartsAccountPool({ store, backend })
  const settings = new CodeartsSettingsStore(path.join(dir, 'settings.json'))
  return { pool, settings, backend }
}
const requestOptions = (overrides: Record<string, unknown> = {}) => ({
  provider: PROVIDER_ID, model: 'GLM-5.2', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], ...overrides,
}) as HarnessGenerateOptions

describe('CodeArts adapter integration', () => {
  it('lists the fallback catalog while signed in and streams a signed request', async () => {
    const { pool, settings } = await setup()
    let sent: Request | undefined
    let sentInput: RequestInfo | URL | undefined
    let sentInit: RequestInit | undefined
    const SSE = [
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] }),
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 2 } }),
      'data: [DONE]', '',
    ].join('\n\n')
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      sentInput = input
      sentInit = init
      sent = new Request(input, init)
      return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch
    const adapter = new CodeartsAdapter(pool, settings, new CodeartsCatalogManager(), { fetchFn })
    expect((await adapter.listModels()).map(model => model.id)).toContain('GLM-5.2')
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream(requestOptions({ sessionId: 'session-1', maxTokens: 1024 }))) chunks.push(chunk)
    expect(sent).toBeDefined()
    // The DSH fetch wrapper gets a URL and init object, never a Request object.
    expect(sentInput).not.toBeInstanceOf(Request)
    expect(typeof sentInput === 'string' || sentInput instanceof URL).toBe(true)
    expect(sentInit).toBeDefined()
    expect(sent!.headers.get('authorization')).toMatch(/^SDK-HMAC-SHA256 Access=AKID,/)
    expect(sent!.headers.get('chat-id')).toMatch(/^[0-9a-f]{32}$/)
    expect(sent!.headers.get('session-id')).toMatch(/^[0-9a-f]{32}$/)
    expect(sent!.headers.get('x-ot-session-id')).toMatch(/^ses_[0-9a-f]{16}$/)
    expect(sent!.headers.get('x-ot-session-id')).toBe(sent!.headers.get('user-session-id'))
    const body = JSON.parse(await sent!.text()) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'GLM-5.2', max_tokens: 1024, stream: true, prompt_cache_key: body.chat_id })
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '')).toEqual(['hi'])
    expect(chunks.find(chunk => chunk.type === 'usage')).toMatchObject({ usage: { inputTokens: 12, outputTokens: 2 } })
    expect(chunks.find(chunk => chunk.type === 'finish')).toMatchObject({ reason: { kind: 'stop' } })
  })
  it('does not list or call models when the line is disabled', async () => {
    const { pool, settings } = await setup()
    await settings.updateSettings({ enabled: false })
    const adapter = new CodeartsAdapter(pool, settings, new CodeartsCatalogManager(), { fetchFn: vi.fn() as never })
    expect(await adapter.listModels()).toEqual([])
    await expect(async () => { for await (const _chunk of adapter.stream(requestOptions())) void _chunk }).rejects.toThrow(/停用/)
  })
})

