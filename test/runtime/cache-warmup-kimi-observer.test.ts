import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import type { GenerateOptions as HarnessGenerateOptions } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '../../src/host/common/llm-compat.ts'
import { KimiCodeAdapter } from '../../src/host/providers/kimi-code/adapter.ts'
import { FileCredentialStore, FileModelSettingsStore } from '../../src/host/providers/kimi-code/token-store.ts'
import type { KimiCodeCatalogModel, KimiCodeCredentials } from '../../src/host/providers/kimi-code/token-store.ts'
import { clearCachedCatalog } from '../../src/host/providers/kimi-code/client.ts'
import {
  getCacheStats,
  getLastDriftCause,
  recordDriftCause,
  resetCacheStats,
} from '../../src/host/providers/kimi-code/mapper.ts'
import { sessionCacheState } from '../../src/host/providers/kimi-code/session-cache-state.ts'
import {
  cacheWarmupUsageReports,
  cacheWarmupUsageSessions,
  resetCacheWarmupForTests,
} from '../../src/host/runtime/cache-warmup/index.ts'

function tmp(prefix: string): string {
  return path.join(os.tmpdir(), prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json')
}

beforeEach(() => {
  resetCacheStats()
  resetCacheWarmupForTests()
})

afterEach(() => {
  clearCachedCatalog()
  resetCacheStats()
  resetCacheWarmupForTests()
  vi.restoreAllMocks()
})

const CATALOG: KimiCodeCatalogModel[] = [
  { id: 'k3', name: 'K3', contextWindow: 262_144, reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high' },
  { id: 'k3.1-pro', name: 'K3.1 Pro', contextWindow: 262_144, reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'max' },
]

function credentials(): KimiCodeCredentials {
  return {
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    expiresIn: 86_400,
    region: 'mainland-cn',
    oauthHost: 'https://auth.kimi.com',
    baseUrl: 'https://api.kimi.com/coding',
  }
}

const TURN = [
  { choices: [{ delta: { content: 'hi' } }] },
  {
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 400,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 300, cache_write_tokens: 0 },
    },
  },
]

function sseResponse(frames: unknown[]): Response {
  const bytes = new TextEncoder().encode(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  }))
}

async function buildAdapter(fetchFn: typeof fetch) {
  const store = new FileCredentialStore(tmp('kc-warmup-cred'))
  vi.spyOn(store, 'read').mockResolvedValue(credentials())
  vi.spyOn(store, 'write').mockResolvedValue(undefined)
  const modelSettings = new FileModelSettingsStore(tmp('kc-warmup-models'))
  vi.spyOn(modelSettings, 'read').mockResolvedValue({
    enabled: true,
    enabledModelIds: CATALOG.map((model) => model.id),
    catalogModels: [],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    autoCompactAfterTasks: false,
  })
  return new KimiCodeAdapter(store, modelSettings, undefined, {
    loadCatalog: async () => CATALOG,
    fetchFn,
  })
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function generateOptions(overrides: Record<string, unknown> = {}): HarnessGenerateOptions {
  return {
    model: 'k3.1-pro',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    ...overrides,
  } as unknown as HarnessGenerateOptions
}

function captureDurableWrite() {
  const realWrite = sessionCacheState.write.bind(sessionCacheState)
  const reportsAtWrite: number[] = []
  const writeSpy = vi.spyOn(sessionCacheState, 'write').mockImplementation((sessionId, record) => {
    reportsAtWrite.push(cacheWarmupUsageReports(sessionId).length)
    realWrite(sessionId, record)
  })
  return { writeSpy, reportsAtWrite }
}

describe('the Kimi cache-warmup observation', () => {
  it('files the turn\'s real token split under the same timestamp as the durable record', async () => {
    const session = 'sess-warmup-fields'
    const { writeSpy, reportsAtWrite } = captureDurableWrite()
    const adapter = await buildAdapter((async () => sseResponse(TURN)) as unknown as typeof fetch)

    await drain(adapter.stream(generateOptions({ sessionId: session })))

    const reports = cacheWarmupUsageReports(session)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      sessionId: session,
      inputTokens: 100,
      cacheReadTokens: 300,
      outputTokens: 10,
      // the registry's hit ratio divides by input+cached, so this sum is load-bearing
      totalTokens: 400,
    })

    // One Date.now() per turn: the observation reuses the durable record's, so a
    // status card and the registry can never disagree about when this happened.
    expect(writeSpy).toHaveBeenCalledTimes(1)
    const record = writeSpy.mock.calls[0]![1]
    expect(reports[0]!.at).toBe(record.lastActiveAt)
    expect(record.updatedAt).toBe(record.lastActiveAt)

    expect(getCacheStats(session)).toMatchObject({
      requests: 1,
      cachedTokens: 300,
      freshTokens: 100,
      outputTokens: 10,
    })
  })

  it('passes the drift cause through unchanged and still prints the existing warning', async () => {
    const session = 'sess-warmup-drift'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fetchFn = (async () => {
      // Runs after the request was built (and after the mapper recorded its own
      // first-request cause), so this is the cause the turn closes with.
      recordDriftCause('tools', session)
      return sseResponse(TURN)
    }) as unknown as typeof fetch
    const adapter = await buildAdapter(fetchFn)

    await drain(adapter.stream(generateOptions({ sessionId: session })))

    const report = cacheWarmupUsageReports(session)[0]
    expect(report?.driftCause).toBe('tools')
    // Identity, not a re-derivation: whatever the mapper attributed is what the
    // registry stores, unclassified and without triggering any re-warm.
    expect(report?.driftCause).toBe(getLastDriftCause(session))
    expect(warn.mock.calls.some((args) => String(args[0]).includes('prompt cache rebuilt for session ' + session))).toBe(true)
  })

  it('records nothing when the turn has no session id', async () => {
    const { writeSpy, reportsAtWrite } = captureDurableWrite()
    const adapter = await buildAdapter((async () => sseResponse(TURN)) as unknown as typeof fetch)

    // No sessionId on the options, so the stream state has none either: the
    // existing guard returns before either side effect runs.
    await drain(adapter.stream(generateOptions()))

    expect(writeSpy).not.toHaveBeenCalled()
    expect(reportsAtWrite).toEqual([])
    expect(cacheWarmupUsageSessions()).toHaveLength(0)
  })

  it('files the complete durable record before observing', async () => {
    const session = 'sess-warmup-order'
    const { writeSpy, reportsAtWrite } = captureDurableWrite()
    const adapter = await buildAdapter((async () => sseResponse(TURN)) as unknown as typeof fetch)

    await drain(adapter.stream(generateOptions({ sessionId: session })))

    expect(writeSpy.mock.calls[0]).toEqual([session, {
      lastActiveAt: expect.any(Number),
      totalTokens: 400,
      requests: 1,
      cachedTokens: 300,
      freshTokens: 100,
      outputTokens: 10,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      cacheWriteReported: true,
      lastRequestCachedTokens: 300,
      lastRequestFreshTokens: 100,
      recentRequests: [expect.objectContaining({
        id: expect.any(String),
        model: 'k3.1-pro',
        wire: 'openai',
        accountChanged: false,
        outcome: 'success',
        usage: {
          freshTokens: 100,
          cacheReadTokens: 300,
          cacheWriteTokens: 0,
          outputTokens: 10,
          reasoningTokens: null,
        },
        attempts: [expect.objectContaining({ status: 200 })],
      })],
      lastDrift: 'first-request',
      firstRequestCachedTokens: 300,
      firstRequestPromptTokens: 400,
      updatedAt: expect.any(Number),
    }])

    // At the moment of the durable write the registry held nothing for this
    // session, so the single report came after it — the order the invariant asks
    // for (protect the existing path, then observe), never the reverse.
    expect(reportsAtWrite).toEqual([0])
    expect(cacheWarmupUsageReports(session)).toHaveLength(1)
  })
})
