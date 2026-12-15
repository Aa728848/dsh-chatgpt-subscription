import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '../../../src/host/common/llm-compat.ts'
import { OpenCodeGoAdapter } from '../../../src/host/providers/opencode-go/adapter.ts'
import { OpenCodeGoAccountPool } from '../../../src/host/providers/opencode-go/account-pool.ts'
import type { OpenCodeGoCatalogManager } from '../../../src/host/providers/opencode-go/model-catalog.ts'
import type { OpenCodeGoSettingsStore } from '../../../src/host/providers/opencode-go/token-store.ts'
import type { OpenCodeGoProtocol } from '../../../src/shared/opencode-go-contracts.ts'
import type { AccountProtocolMode, ProtocolMode } from '../../../src/shared/protocol-preference.ts'
import { credential, jsonResponse, memoryBackend, modelEntry, settings, sse } from './helpers.ts'

const CHAT_URL = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
const RESPONSES_URL = 'https://opencode.ai/inference/go/openai/v1/responses'
const MESSAGES_URL = 'https://opencode.ai/inference/go/anthropic/v1/messages'
const GEMINI_URL = 'https://opencode.ai/inference/go/google/v1beta/models/deepseek-v4.1-flash:streamGenerateContent?alt=sse'
const OFFICIAL_URLS: Record<OpenCodeGoProtocol, string> = { 'chat-completions': CHAT_URL, responses: RESPONSES_URL, messages: MESSAGES_URL, 'generate-content': GEMINI_URL }

function request(model = 'deepseek-v4.1-flash') {
  return { provider: 'opencode-go', model, sessionId: 'session-1', system: 'Be precise', messages: [{ role: 'user', content: [{ type: 'text', text: 'call' }] }] } as never
}
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> { const chunks: StreamChunk[] = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
function nativeResponse(protocol: OpenCodeGoProtocol): Response {
  if (protocol === 'chat-completions') return sse([
    JSON.stringify({ choices: [{ delta: { content: 'OK' } }] }),
    JSON.stringify({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } }),
  ])
  if (protocol === 'responses') return sse([
    JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'probe', arguments: '' } }),
    JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"x":1}' }),
    JSON.stringify({ type: 'response.completed', response: { output: [{ id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'probe', arguments: '{"x":1}' }], usage: { input_tokens: 3, output_tokens: 1 } } }),
  ])
  if (protocol === 'messages') return sse([
    JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }),
    JSON.stringify({ type: 'content_block_stop', index: 0 }),
    JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1, opencode: { billing_source: 'go', allowance: 0.25 } } }),
    JSON.stringify({ type: 'message_stop' }),
  ])
  return sse([
    JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }),
    JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, opencode: { billing_source: 'go', allowance: 0.1 } } }),
  ])
}

describe('OpenCode Go protocol selection', () => {
  it('forces each protocol to its official URL and wire body and parses the native stream', async () => {
    for (const protocol of ['chat-completions', 'responses', 'messages', 'generate-content'] as const) {
      const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
      await pool.addAccount(credential(), 'main')
      const entry = modelEntry({ protocol: 'chat-completions', apiBaseUrl: 'https://untrusted.example/v1' })
      const catalog = { warm: async () => [entry], snapshot: () => ({ entries: [entry] }) } as unknown as OpenCodeGoCatalogManager
      const store = { read: async () => settings({ protocol }) } as unknown as OpenCodeGoSettingsStore
      const calls: Array<{ url: string; body: Record<string, unknown> }> = []
      const fetchFn: typeof fetch = async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return nativeResponse(protocol)
      }
      const adapter = new OpenCodeGoAdapter(store, catalog, { accountPool: pool, fetchFn })
      const chunks = await collect((await adapter.prepareCall('opencode-go', entry.id)).stream(request()))
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe(OFFICIAL_URLS[protocol])
      const body = calls[0]!.body
      if (protocol !== 'generate-content') expect(body.model).toBe(entry.id)
      if (protocol === 'chat-completions') expect(Array.isArray(body.messages)).toBe(true)
      else if (protocol === 'responses') { expect(Array.isArray(body.input)).toBe(true); expect(body.stream).toBe(true) }
      else if (protocol === 'messages') { expect(Array.isArray(body.messages)).toBe(true); expect(typeof body.max_tokens).toBe('number') }
      else expect(Array.isArray(body.contents)).toBe(true)
      expect(chunks.some(chunk => chunk.type === 'finish')).toBe(true)
      if (protocol === 'chat-completions' || protocol === 'messages' || protocol === 'generate-content') expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'OK')).toBe(true)
    }
  })

  it('resolves account overrides before the line default and the model protocol', async () => {
    const cases: Array<{ name: string; entry: OpenCodeGoProtocol; line: ProtocolMode<OpenCodeGoProtocol>; account?: AccountProtocolMode<OpenCodeGoProtocol>; expected: OpenCodeGoProtocol }> = [
      { name: 'automatic follows the model protocol', entry: 'responses', line: 'auto', expected: 'responses' },
      { name: 'line lock overrides the model protocol', entry: 'chat-completions', line: 'messages', expected: 'messages' },
      { name: 'account concrete override beats a locked line', entry: 'responses', line: 'messages', account: 'generate-content', expected: 'generate-content' },
      { name: 'account auto restores the model protocol under a locked line', entry: 'responses', line: 'messages', account: 'auto', expected: 'responses' },
      { name: 'account inherit follows a locked line', entry: 'chat-completions', line: 'messages', account: 'inherit', expected: 'messages' },
    ]
    for (const scenario of cases) {
      const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
      const account = await pool.addAccount(credential(), 'main')
      const entry = modelEntry({ protocol: scenario.entry, apiBaseUrl: 'https://untrusted.example/v1' })
      const catalog = { warm: async () => [entry], snapshot: () => ({ entries: [entry] }) } as unknown as OpenCodeGoCatalogManager
      const store = { read: async () => settings({ protocol: scenario.line, accountProtocols: scenario.account === undefined ? {} : { [account.id]: scenario.account } }) } as unknown as OpenCodeGoSettingsStore
      const urls: string[] = []
      const fetchFn: typeof fetch = async (url) => { urls.push(String(url)); return nativeResponse(scenario.expected) }
      const adapter = new OpenCodeGoAdapter(store, catalog, { accountPool: pool, fetchFn })
      const chunks = await collect((await adapter.prepareCall('opencode-go', entry.id)).stream(request()))
      expect(urls, scenario.name).toEqual([OFFICIAL_URLS[scenario.expected]])
      expect(chunks.some(chunk => chunk.type === 'finish'), scenario.name).toBe(true)
    }
  })

  it('reports a locked protocol rejection once without falling back to chat', async () => {
    const cases: Array<{ name: string; entry: OpenCodeGoProtocol; overrides(accountId: string): Parameters<typeof settings>[0]; url: string; protocol: OpenCodeGoProtocol }> = [
      { name: 'line lock', entry: 'chat-completions', overrides: () => ({ protocol: 'responses' }), url: RESPONSES_URL, protocol: 'responses' },
      { name: 'account lock', entry: 'responses', overrides: accountId => ({ protocol: 'auto', accountProtocols: { [accountId]: 'messages' } }), url: MESSAGES_URL, protocol: 'messages' },
    ]
    for (const scenario of cases) {
      const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
      const account = await pool.addAccount(credential('oc_sk_locked_secret'), 'main')
      const entry = modelEntry({ protocol: scenario.entry, apiBaseUrl: 'https://untrusted.example/v1' })
      const catalog = { warm: async () => [entry], snapshot: () => ({ entries: [entry] }) } as unknown as OpenCodeGoCatalogManager
      const store = { read: async () => settings(scenario.overrides(account.id)) } as unknown as OpenCodeGoSettingsStore
      const urls: string[] = []
      const fetchFn: typeof fetch = async (url) => { urls.push(String(url)); return jsonResponse({ error: { message: 'endpoint not supported' } }, 404) }
      const adapter = new OpenCodeGoAdapter(store, catalog, { accountPool: pool, fetchFn })
      let failure: unknown
      try { await collect((await adapter.prepareCall('opencode-go', entry.id)).stream(request())) } catch (error) { failure = error }
      expect(failure, scenario.name).toBeInstanceOf(Error)
      expect(failure, scenario.name).toMatchObject({ code: 'NOT_FOUND', failure: { status: 404 } })
      const message = (failure as Error).message
      expect(message).toContain('API protocol ' + scenario.protocol + ' was selected manually')
      expect(message).toContain('upstream 404')
      expect(message).toContain('not changed automatically')
      expect(message).not.toContain('oc_sk_locked_secret')
      expect(urls, scenario.name).toEqual([scenario.url])
    }
  })

  it('still allows automatic fallback when an account auto override cancels a locked line', async () => {
    const pool = new OpenCodeGoAccountPool({ backend: memoryBackend() })
    const account = await pool.addAccount(credential(), 'main')
    const entry = modelEntry({ protocol: 'responses', apiBaseUrl: 'https://untrusted.example/v1' })
    const catalog = { warm: async () => [entry], snapshot: () => ({ entries: [entry] }) } as unknown as OpenCodeGoCatalogManager
    const store = { read: async () => settings({ protocol: 'messages', accountProtocols: { [account.id]: 'auto' } }) } as unknown as OpenCodeGoSettingsStore
    const urls: string[] = []
    const fetchFn: typeof fetch = async (url) => {
      urls.push(String(url))
      if (urls.length === 1) return jsonResponse({ error: { message: 'endpoint not supported' } }, 404)
      return nativeResponse('chat-completions')
    }
    const adapter = new OpenCodeGoAdapter(store, catalog, { accountPool: pool, fetchFn })
    const chunks = await collect((await adapter.prepareCall('opencode-go', entry.id)).stream(request()))
    expect(urls).toEqual([RESPONSES_URL, CHAT_URL])
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'OK')).toBe(true)
    expect((await pool.read()).accounts).toHaveLength(1)
  })
})
