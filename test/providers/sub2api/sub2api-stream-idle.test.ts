import { describe, expect, it, vi } from 'vitest'
import { Sub2ApiAdapter } from '../../../src/host/providers/sub2api/adapter.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import type { Sub2ApiSettingsStore } from '../../../src/host/providers/sub2api/token-store.ts'
import { credentials, memoryBackend, modelEntry, settings, sse } from './helpers.ts'

vi.mock('../../../src/host/common/idle-watchdog.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  STREAM_IDLE_TIMEOUT_MS: 250,
}))

vi.mock('../../../src/host/providers/sub2api/types.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  STREAM_FIRST_OUTPUT_TIMEOUT_MS: 500,
}))

function catalog(entries: Sub2ApiModelEntry[] = [modelEntry()]): Sub2ApiCatalogManager {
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

function store(): Sub2ApiSettingsStore {
  return { read: async () => settings() } as unknown as Sub2ApiSettingsStore
}

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('Sub2API first-chunk watchdog', () => {
  it('allows a first chunk after the shared idle budget', async () => {
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount(credentials(), 'Gateway')
    const fetchFn = (async () => {
      await new Promise(resolve => setTimeout(resolve, 300))
      return sse([
        JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
      ])
    }) as unknown as typeof fetch
    const adapter = new Sub2ApiAdapter(pool, store(), catalog(), { accountPool: pool, fetchFn })

    const chunks = await collect(adapter.stream({
      provider: 'sub2api', model: 'claude-sonnet-5', sessionId: 'slow-first-chunk',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK' }] }],
    } as never))

    expect(chunks.some(chunk => (chunk as { type?: string }).type === 'finish')).toBe(true)
  })

  it('ships a longer first-chunk window inside the transport deadline', async () => {
    const actual = await vi.importActual<typeof import('../../../src/host/providers/sub2api/types.ts')>(
      '../../../src/host/providers/sub2api/types.ts',
    )
    expect(actual.STREAM_FIRST_OUTPUT_TIMEOUT_MS).toBe(360_000)
    expect(actual.TRANSPORT_HEADERS_TIMEOUT_MS).toBe(420_000)
    expect(actual.TRANSPORT_BODY_TIMEOUT_MS).toBe(420_000)
    expect(actual.STREAM_FIRST_OUTPUT_TIMEOUT_MS).toBeGreaterThan(120_000)
    expect(actual.TRANSPORT_HEADERS_TIMEOUT_MS).toBeGreaterThan(actual.STREAM_FIRST_OUTPUT_TIMEOUT_MS)
    expect(actual.TRANSPORT_BODY_TIMEOUT_MS).toBeGreaterThan(actual.STREAM_FIRST_OUTPUT_TIMEOUT_MS)
  })
})
