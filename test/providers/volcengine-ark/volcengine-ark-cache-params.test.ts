import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import {
  ArkCredentialStore,
  ArkSettingsStore,
  type ArkCredentials,
} from '../../../src/host/providers/volcengine-ark/token-store.ts'
import { VolcengineArkAdapter } from '../../../src/host/providers/volcengine-ark/adapter.ts'
import {
  arkCacheFieldRejected,
  buildArkChatRequest,
  parseArkUsage,
} from '../../../src/host/providers/volcengine-ark/mapper.ts'
import { PROVIDER_ID } from '../../../src/host/providers/volcengine-ark/types.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    const names = await fs.readdir(directory).catch(() => [] as string[])
    for (const name of names) await fs.unlink(path.join(directory, name)).catch(() => undefined)
    await fs.rmdir(directory).catch(() => undefined)
  }
})
class MemoryBackend implements CredentialStore<ArkCredentials> {
  value: ArkCredentials | null = { apiKey: 'sk-plan-test', accessKeyId: null, secretAccessKey: null, authenticatedAt: 1_700_000_000_000 }
  async load(): Promise<ArkCredentials | null> { return this.value }
  async save(value: ArkCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

const SSE = [
  'data: {"id":"1","model":"doubao-seed-2.1-pro","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
  'data: {"id":"1","model":"doubao-seed-2.1-pro","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":1,"total_tokens":13}}',
  'data: [DONE]',
  '',
].join('\n\n')

/**
 * A realistic turn: DSH always sends a leading system prompt, and the prefix group key
 * (the value Ark gets as `prompt_cache_key`) is derived from that static prefix. Without
 * one the key is deliberately undefined, so the fixture must not omit it.
 */
function messages(): Message[] {
  return [
    { role: 'system', content: [{ type: 'text', text: 'you are a careful engineer' }] } as unknown as Message,
    { role: 'user', content: [{ type: 'text', text: 'hello cache' }] } as unknown as Message,
  ]
}
function options(overrides: Record<string, unknown> = {}): GenerateOptions {
  return { provider: PROVIDER_ID, model: 'doubao-seed-2.1-pro', messages: messages(), sessionId: 'session-1', ...overrides } as unknown as GenerateOptions
}

interface Rig {
  bodies: Record<string, unknown>[]
  run: (overrides?: Record<string, unknown>) => Promise<void>
}

/** Adapter driven by a scripted fetch that records every request body it is handed. */
async function rig(answer: (call: number) => Response): Promise<Rig> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ark-cache-'))
  temporary.push(dir)
  const bodies: Record<string, unknown>[] = []
  let call = 0
  const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
    call += 1
    return answer(call)
  }) as unknown as typeof fetch
  const adapter = new VolcengineArkAdapter(
    new ArkCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend()),
    new ArkSettingsStore(path.join(dir, 'settings.json')),
    { fetchFn },
  )
  return {
    bodies,
    run: async (overrides: Record<string, unknown> = {}) => {
      const prepared = await adapter.prepareCall(PROVIDER_ID, 'doubao-seed-2.1-pro')
      for await (const chunk of prepared.stream(options(overrides) as never)) void chunk
    },
  }
}

describe('Ark cache parameters: what the plan endpoints are documented to take', () => {
  it('sends prompt_cache_key only when the caller passes one', () => {
    const plain = buildArkChatRequest(options())
    expect('prompt_cache_key' in plain.body).toBe(false)
    const keyed = buildArkChatRequest(options(), undefined, undefined, { prompt_cache_key: 'ark-prefix-1' })
    expect(keyed.body.prompt_cache_key).toBe('ark-prefix-1')
    // The documented implicit cache needs no field; we must not invent one.
    expect('caching' in keyed.body).toBe(false)
    expect('cache' in keyed.body).toBe(false)
  })

  it('carries the documented cache read counter and never counts a write as a hit', () => {
    const usage = parseArkUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } })
    expect(usage?.cacheReadTokens).toBe(40)
    expect(usage?.inputTokens).toBe(60)
    expect(parseArkUsage({ prompt_tokens: 100, completion_tokens: 5 })?.cacheReadTokens).toBe(0)
  })

  it('recognises a refusal of the cache field and nothing else', () => {
    expect(arkCacheFieldRejected('{"error":{"message":"Unknown field prompt_cache_key"}}')).toBe(true)
    expect(arkCacheFieldRejected('unsupported parameter: prompt_cache_key')).toBe(true)
    expect(arkCacheFieldRejected('maximum context length is 256000 tokens')).toBe(false)
    expect(arkCacheFieldRejected('invalid tool schema')).toBe(false)
  })
})

describe('Ark adapter: the cache key reaches the wire as an opaque prefix id', () => {
  it('sends the shared prefix group key, which carries no prompt text', async () => {
    const bench = await rig(() => new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    await bench.run()
    const key = bench.bodies[0]?.prompt_cache_key
    expect(typeof key).toBe('string')
    expect(String(key)).not.toContain('hello')
    expect(String(key).length).toBeGreaterThan(0)
  })

  it('sends no cache field when the cache policy is off', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ark-cache-off-'))
    temporary.push(dir)
    const bodies: Record<string, unknown>[] = []
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const adapter = new VolcengineArkAdapter(
      new ArkCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend()),
      new ArkSettingsStore(path.join(dir, 'settings.json')),
      { fetchFn, promptCache: { mode: 'none' } },
    )
    const prepared = await adapter.prepareCall(PROVIDER_ID, 'doubao-seed-2.1-pro')
    for await (const chunk of prepared.stream(options() as never)) void chunk
    expect(bodies).toHaveLength(1)
    expect('prompt_cache_key' in (bodies[0] ?? {})).toBe(false)
  })

  it('drops the cache field for good once the endpoint refuses it, and still answers', async () => {
    vi.resetModules()
    const fresh = await import('../../../src/host/providers/volcengine-ark/adapter.ts')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ark-cache-degrade-'))
    temporary.push(dir)
    const bodies: Record<string, unknown>[] = []
    let call = 0
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      call += 1
      if ('prompt_cache_key' in body) {
        return new Response(JSON.stringify({ error: { message: 'Unknown field prompt_cache_key' } }), { status: 400 })
      }
      return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const adapter = new fresh.VolcengineArkAdapter(
      new ArkCredentialStore(path.join(dir, 'credentials.json'), new MemoryBackend()),
      new ArkSettingsStore(path.join(dir, 'settings.json')),
      { fetchFn },
    )
    const runOnce = async () => {
      const prepared = await adapter.prepareCall(PROVIDER_ID, 'doubao-seed-2.1-pro')
      for await (const chunk of prepared.stream(options() as never)) void chunk
    }
    await runOnce()
    expect(bodies[0]?.prompt_cache_key).toBeDefined()
    expect('prompt_cache_key' in (bodies[1] ?? {})).toBe(false)
    await runOnce()
    // The refusal is remembered: no third call carries the field.
    expect(call).toBe(3)
    expect('prompt_cache_key' in (bodies[2] ?? {})).toBe(false)
  })
})