import { describe, expect, it } from 'vitest'
import { Sub2ApiAdapter } from '../../../src/host/providers/sub2api/adapter.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import {
  defaultSub2ApiSettings,
  mergeSub2ApiSettings,
  parseSub2ApiSettings,
  sub2ApiEffectiveProtocol,
  sub2ApiMergedAccountProtocols,
  type Sub2ApiSettings,
  type Sub2ApiSettingsStore,
} from '../../../src/host/providers/sub2api/token-store.ts'
import { BASE_URL, credentials, jsonResponse, memoryBackend, modelEntry, settings, sse } from './helpers.ts'

function catalog(entries: Sub2ApiModelEntry[]): Sub2ApiCatalogManager {
  return {
    restore: async () => entries,
    refresh: async () => entries,
    warm: async () => entries,
    snapshot: () => ({ entries, fetchedAt: 1, scope: 'acc_1' }),
    startRefresh: () => undefined,
    startWarm: () => undefined,
    dto: () => ({ state: 'ready', fetchedAt: 1, error: null, count: entries.length }),
  } as unknown as Sub2ApiCatalogManager
}

function store(value: Sub2ApiSettings): Sub2ApiSettingsStore & { set(next: Sub2ApiSettings): void } {
  let current = value
  return {
    read: async () => current,
    set: (next: Sub2ApiSettings) => { current = next },
  } as unknown as Sub2ApiSettingsStore & { set(next: Sub2ApiSettings): void }
}

function request(model: string, sessionId: string): never {
  return { provider: 'sub2api', model, sessionId, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never
}

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

async function streamFailure(adapter: Sub2ApiAdapter, input: never): Promise<Record<string, unknown> & { message: string }> {
  try {
    await collect(adapter.stream(input))
  } catch (error) {
    return error as Record<string, unknown> & { message: string }
  }
  throw new Error('expected the strict protocol request to fail')
}

function chatOk(): Response {
  return sse([JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })])
}

function messagesOk(): Response {
  return sse([
    JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1 } } }),
    JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }),
    JSON.stringify({ type: 'content_block_stop', index: 0 }),
    JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
    JSON.stringify({ type: 'message_stop' }),
  ])
}

describe('Sub2API protocol settings', () => {
  it('defaults to automatic routing and safely parses untrusted stored values', () => {
    expect(defaultSub2ApiSettings()).toMatchObject({ protocol: 'auto', accountProtocols: {} })
    const parsed = parseSub2ApiSettings({
      protocol: 'bogus',
      accountProtocols: { a: 'responses', b: 'inherit', c: 'auto', d: 'bogus', e: null },
    })
    expect(parsed).toMatchObject({ protocol: 'auto', accountProtocols: { a: 'responses', b: 'inherit', c: 'auto' } })
    expect(Object.keys(parsed.accountProtocols)).toEqual(['a', 'b', 'c'])
    expect(parseSub2ApiSettings({ protocol: 'messages' }).protocol).toBe('messages')
  })

  it('merges account overrides per account and removes only explicitly deleted ids', () => {
    const current = settings({ protocol: 'messages', accountProtocols: { a: 'responses', b: 'inherit' } })
    const merged = mergeSub2ApiSettings(current, { accountProtocols: { a: 'auto', c: 'chat' }, removeAccountProtocols: ['b'] })
    expect(merged).toMatchObject({ protocol: 'messages', accountProtocols: { a: 'auto', c: 'chat' } })
    expect(Object.keys(merged.accountProtocols)).toEqual(['a', 'c'])
    expect(mergeSub2ApiSettings(merged, { protocol: 'gemini' })).toMatchObject({ protocol: 'gemini', accountProtocols: { a: 'auto', c: 'chat' } })
  })

  it('lets explicit inherit beat a legacy concrete credential and keeps the raw legacy fallback otherwise', () => {
    const legacy = { id: 'acc_legacy', credentials: credentials('sk_legacy') }
    expect(sub2ApiEffectiveProtocol(settings(), legacy.credentials, legacy.id, 'messages')).toEqual({ protocol: 'chat', strict: true, source: 'account' })
    expect(sub2ApiMergedAccountProtocols(settings(), [legacy])).toEqual({ acc_legacy: 'chat' })
    const explicit = settings({ accountProtocols: { acc_legacy: 'inherit' } })
    expect(sub2ApiEffectiveProtocol(explicit, legacy.credentials, legacy.id, 'messages')).toEqual({ protocol: 'messages', strict: false, source: 'model' })
    expect(sub2ApiMergedAccountProtocols(explicit, [legacy])).toEqual({ acc_legacy: 'inherit' })
    expect(sub2ApiEffectiveProtocol(explicit, { ...legacy.credentials, protocol: 'auto' }, legacy.id, 'messages')).toEqual({ protocol: 'messages', strict: false, source: 'model' })
  })
})

describe('Sub2API strict protocol routing', () => {
  it('refuses Chat fallback for a legacy concrete account without leaking its key', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    const apiKey = 'sk_strict_secret'
    await pool.addAccount({ ...credentials(apiKey), protocol: 'responses' }, '旧手选账号')
    const urls: string[] = []
    const fetchFn: typeof fetch = async input => {
      urls.push(String(input))
      return jsonResponse({ error: { message: 'unsupported endpoint for ' + apiKey } }, 404)
    }
    const adapter = new Sub2ApiAdapter(pool, store(settings()), catalog([modelEntry()]), { accountPool: pool, fetchFn })
    const error = await streamFailure(adapter, request('claude-sonnet-5', 'legacy-strict'))
    expect(urls).toEqual([BASE_URL + '/v1/responses'])
    expect(error).toMatchObject({ code: 'NOT_FOUND', failure: { status: 404 }, sub2ApiStatus: 404 })
    expect(error.message).toContain('API protocol responses was selected manually')
    expect(error.message).toContain('[REDACTED]')
    expect(error.message).not.toContain(apiKey)
  })

  it('refuses fallback for a manually pinned line even when the legacy credential was auto', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    const account = await pool.addAccount({ ...credentials(), protocol: 'auto' }, '自动凭据')
    const urls: string[] = []
    const fetchFn: typeof fetch = async input => {
      urls.push(String(input))
      return jsonResponse({ error: { message: 'unsupported endpoint' } }, 404)
    }
    const linePinned = settings({ protocol: 'responses' })
    const adapter = new Sub2ApiAdapter(pool, store(linePinned), catalog([modelEntry({ protocol: 'responses' })]), { accountPool: pool, fetchFn })
    const error = await streamFailure(adapter, request('claude-sonnet-5', 'line-strict'))
    expect(urls).toEqual([BASE_URL + '/v1/responses'])
    expect(error).toMatchObject({ code: 'NOT_FOUND', failure: { status: 404 } })
    expect(error.message).toContain('API protocol responses was selected manually')
    expect(sub2ApiEffectiveProtocol(linePinned, account.credentials, account.id, 'responses')).toEqual({ protocol: 'responses', strict: true, source: 'line' })
  })

  it('treats an explicit account override as strict even when the line is automatic', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    const account = await pool.addAccount({ ...credentials(), protocol: 'auto' }, '账号覆盖')
    const urls: string[] = []
    const fetchFn: typeof fetch = async input => {
      urls.push(String(input))
      return jsonResponse({ error: { message: 'unsupported endpoint' } }, 404)
    }
    const accountPinned = settings({ accountProtocols: { [account.id]: 'responses' } })
    const adapter = new Sub2ApiAdapter(pool, store(accountPinned), catalog([modelEntry()]), { accountPool: pool, fetchFn })
    const error = await streamFailure(adapter, request('claude-sonnet-5', 'account-strict'))
    expect(urls).toEqual([BASE_URL + '/v1/responses'])
    expect(error).toMatchObject({ code: 'NOT_FOUND', failure: { status: 404 } })
    expect(error.message).toContain('API protocol responses was selected manually')
    expect(sub2ApiEffectiveProtocol(accountPinned, account.credentials, account.id, 'messages')).toEqual({ protocol: 'responses', strict: true, source: 'account' })
  })

  it('lets an explicit account auto restore non-strict native fallback over a pinned line', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    const account = await pool.addAccount({ ...credentials(), protocol: 'auto' }, '账号自动')
    const urls: string[] = []
    const fetchFn: typeof fetch = async input => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith('/v1/chat/completions')) return chatOk()
      return jsonResponse({ error: { message: 'unsupported endpoint' } }, 404)
    }
    const accountAuto = settings({ protocol: 'messages', accountProtocols: { [account.id]: 'auto' } })
    const adapter = new Sub2ApiAdapter(pool, store(accountAuto), catalog([modelEntry({ protocol: 'responses' })]), { accountPool: pool, fetchFn })
    const chunks = await collect(adapter.stream(request('claude-sonnet-5', 'account-auto')))
    expect(urls).toEqual([BASE_URL + '/v1/responses', BASE_URL + '/v1/chat/completions'])
    expect(JSON.stringify(chunks)).toContain('finish')
    expect(sub2ApiEffectiveProtocol(accountAuto, account.credentials, account.id, 'responses')).toEqual({ protocol: 'responses', strict: false, source: 'account' })
  })

  it('resolves account inherit to the line default and then the model-native catalog protocol', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    const legacyResponses = await pool.addAccount({ ...credentials(), protocol: 'responses' }, '继承线路')
    const urls: string[] = []
    const fetchFn: typeof fetch = async input => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith('/v1/messages')) return messagesOk()
      return jsonResponse({ error: { message: 'unsupported endpoint' } }, 404)
    }
    const inherited = settings({ accountProtocols: { [legacyResponses.id]: 'inherit' } })
    const adapter = new Sub2ApiAdapter(pool, store(inherited), catalog([modelEntry()]), { accountPool: pool, fetchFn })
    const chunks = await collect(adapter.stream(request('claude-sonnet-5', 'explicit-inherit')))
    expect(urls).toEqual([BASE_URL + '/v1/messages'])
    expect(JSON.stringify(chunks)).toContain('OK')
    expect(sub2ApiEffectiveProtocol(inherited, legacyResponses.credentials, legacyResponses.id, 'messages')).toEqual({ protocol: 'messages', strict: false, source: 'model' })
  })

  it('keeps the auto fallback cache but ignores it and writes nothing while strict', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'auto' }, '缓存隔离')
    const urls: string[] = []
    const fetchFn: typeof fetch = async input => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith('/v1/chat/completions')) return chatOk()
      return jsonResponse({ error: { message: 'unsupported endpoint' } }, 404)
    }
    const mutable = store(settings({ protocol: 'responses' }))
    const adapter = new Sub2ApiAdapter(pool, mutable, catalog([modelEntry({ protocol: 'responses' })]), { accountPool: pool, fetchFn })

    const strictOnly = await streamFailure(adapter, request('claude-sonnet-5', 'cache-strict-first'))
    expect(strictOnly.message).toContain('API protocol responses was selected manually')
    expect(urls).toEqual([BASE_URL + '/v1/responses'])

    urls.length = 0
    mutable.set(settings({ protocol: 'auto' }))
    await collect(adapter.stream(request('claude-sonnet-5', 'cache-auto')))
    expect(urls).toEqual([BASE_URL + '/v1/responses', BASE_URL + '/v1/chat/completions'])

    urls.length = 0
    mutable.set(settings({ protocol: 'responses' }))
    const strictAgain = await streamFailure(adapter, request('claude-sonnet-5', 'cache-strict-again'))
    expect(strictAgain.message).toContain('API protocol responses was selected manually')
    expect(urls).toEqual([BASE_URL + '/v1/responses'])
  })
})
