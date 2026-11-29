import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import {
  TokenHubCredentialStore,
  TokenHubSettingsStore,
  type TokenHubCredentials,
} from '../../../src/host/providers/tencent-tokenhub/token-store.ts'
import { TencentTokenHubAdapter } from '../../../src/host/providers/tencent-tokenhub/adapter.ts'
import {
  buildTokenHubChatRequest,
  parseTokenHubUsage,
  readTokenHubCacheUsage,
  createTokenHubStreamState,
  tokenhubCacheFieldRejected,
} from '../../../src/host/providers/tencent-tokenhub/mapper.ts'
import { PROVIDER_ID } from '../../../src/host/providers/tencent-tokenhub/types.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    const names = await fs.readdir(directory).catch(() => [] as string[])
    for (const name of names) await fs.unlink(path.join(directory, name)).catch(() => undefined)
    await fs.rmdir(directory).catch(() => undefined)
  }
})
class MemoryBackend implements CredentialStore<TokenHubCredentials> {
  value: TokenHubCredentials | null = { apiKey: 'sk-tp-test', secretId: null, secretKey: null, authenticatedAt: 1_700_000_000_000 }
  async load(): Promise<TokenHubCredentials | null> { return this.value }
  async save(value: TokenHubCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

const SSE = [
  'data: {"id":"1","model":"tc-code-latest","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
  'data: {"id":"1","model":"tc-code-latest","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":2,"total_tokens":102,"prompt_tokens_details":{"cached_tokens":40,"cache_write_tokens":10}}}',
  'data: [DONE]',
  '',
].join('\n\n')

/** DSH always sends a leading system prompt, and the prefix key comes from it. */
function messages(): Message[] {
  return [
    { role: 'system', content: [{ type: 'text', text: 'you are a careful engineer' }] } as unknown as Message,
    { role: 'user', content: [{ type: 'text', text: 'hello cache' }] } as unknown as Message,
  ]
}
function options(): GenerateOptions {
  return { provider: PROVIDER_ID, model: 'tc-code-latest', messages: messages(), sessionId: 'session-1' } as unknown as GenerateOptions
}

describe('TokenHub cache parameters: what the documented OpenAI-protocol switch looks like', () => {
  it('sends prompt_cache_options only when the caller passes it', () => {
    expect('prompt_cache_options' in buildTokenHubChatRequest(options()).body).toBe(false)
    const withCache = buildTokenHubChatRequest(options(), undefined, undefined, { prompt_cache_options: { mode: 'implicit', ttl: '5m' } })
    expect(withCache.body.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '5m' })
    // The messages-shaped marker is documented to be ignored on this protocol; never send it.
    expect('cache_control' in withCache.body).toBe(false)
  })

  it('counts a cache write as input, never as a hit', () => {
    const usage = parseTokenHubUsage({ prompt_tokens: 100, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 } })
    expect(usage?.cacheReadTokens).toBe(40)
    expect(usage?.cacheWriteTokens).toBe(10)
    expect(usage?.inputTokens).toBe(60)
    expect(parseTokenHubUsage({ prompt_tokens: 100, completion_tokens: 2 })?.cacheWriteTokens).toBe(0)
  })

  it('carries the write counter into the recorded usage', () => {
    const state = createTokenHubStreamState({ sessionId: 's', model: 'tc-code-latest' })
    state.sawUsage = true
    state.usage = { promptTokens: 100, inputTokens: 60, outputTokens: 2, cacheReadTokens: 40, cacheWriteTokens: 10, reasoningTokens: 0 }
    expect(readTokenHubCacheUsage(state)?.cacheWriteTokens).toBe(10)
    expect(readTokenHubCacheUsage(state)?.cacheReadTokens).toBe(40)
  })

  it('recognises a refusal of the cache field and nothing else', () => {
    expect(tokenhubCacheFieldRejected('{"error":{"message":"Unknown field prompt_cache_options"}}')).toBe(true)
    expect(tokenhubCacheFieldRejected('unsupported parameter: cache_control')).toBe(true)
    expect(tokenhubCacheFieldRejected('maximum context length exceeded')).toBe(false)
    expect(tokenhubCacheFieldRejected('model not found')).toBe(false)
  })
})

describe('TokenHub adapter: the cache switch reaches the wire and degrades cleanly', () => {
  it('sends the documented implicit switch by default', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenhub-cache-'))
    temporary.push(dir)
    const bodies: Record<string, unknown>[] = []
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const adapter = new TencentTokenHubAdapter(
      new TokenHubCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend()),
      new TokenHubSettingsStore(path.join(dir, 'settings.json')),
      { fetchFn },
    )
    const prepared = await adapter.prepareCall(PROVIDER_ID, 'tc-code-latest')
    for await (const chunk of prepared.stream(options() as never)) void chunk
    expect(bodies[0]?.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '5m' })
  })

  it('drops the field for good once the plan endpoint refuses it, and still answers', async () => {
    vi.resetModules()
    const fresh = await import('../../../src/host/providers/tencent-tokenhub/adapter.ts')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenhub-degrade-'))
    temporary.push(dir)
    const bodies: Record<string, unknown>[] = []
    let call = 0
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      call += 1
      if ('prompt_cache_options' in body) {
        return new Response(JSON.stringify({ error: { message: 'Unknown field prompt_cache_options' } }), { status: 400 })
      }
      return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const adapter = new fresh.TencentTokenHubAdapter(
      new TokenHubCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend()),
      new TokenHubSettingsStore(path.join(dir, 'settings.json')),
      { fetchFn },
    )
    const runOnce = async () => {
      const prepared = await adapter.prepareCall(PROVIDER_ID, 'tc-code-latest')
      for await (const chunk of prepared.stream(options() as never)) void chunk
    }
    await runOnce()
    expect(bodies[0]?.prompt_cache_options).toBeDefined()
    expect('prompt_cache_options' in (bodies[1] ?? {})).toBe(false)
    await runOnce()
    expect(call).toBe(3)
    expect('prompt_cache_options' in (bodies[2] ?? {})).toBe(false)
  })
})
