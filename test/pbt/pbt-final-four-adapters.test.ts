/**
 * Milestone-4 offline end-to-end mock-fetch adapter property & state-machine tests
 * closing the final four pending historical fixes:
 *   1. dc2b028b — ChatGptApiAdapter normalizes harness `role: 'tool'` results before mapping
 *   2. 60002ad1 — QoderAdapter rotates accounts on SSE envelope errors & falls back across enabled models on queue limits
 *   3. a8e507de — KimiCodeAdapter cold-start singleflight recovery, PrefixRequestCoordinator clock-driven preemption,
 *                 composite JSON cache-warmup projection safety, and tool-bearing title-quote guard
 *   4. 23900137 — MinimaxCodeAdapter cools and rotates across pool accounts on 429 & spent-window 403 refusals
 */
import { describe, expect, it, vi } from 'vitest'
import { arb, assertAsyncProperty } from './fast-pbt.ts'
import { LlmError, type GenerateOptions } from '../../src/host/common/llm-compat.ts'
import { PrefixRequestCoordinator } from '../../src/host/common/prefix-request-coordinator.ts'
import { ChatGptApiAdapter } from '../../src/host/providers/chatgpt-api/adapter.ts'
import { QoderAdapter } from '../../src/host/providers/qoder/adapter.ts'
import { QoderAccountPool } from '../../src/host/providers/qoder/account-pool.ts'
import { QODER_ERROR_QUOTA_EXCEEDED } from '../../src/host/providers/qoder/mapper.ts'
import { clearCachedQoderModelCatalog } from '../../src/host/providers/qoder/client.ts'
import {
  QODER_BODY_ALPHABET,
  QODER_BODY_PADDING_CHAR,
  QODER_STD_ALPHABET,
} from '../../src/host/providers/qoder/types.ts'
import {
  COLD_START_WARMUP_WAIT_MS,
  KimiCodeAdapter,
  resetColdStartSingleflightForTests,
} from '../../src/host/providers/kimi-code/adapter.ts'
import {
  SESSION_TITLE_SOURCE_KIND,
  isSideChannelTitleRequest,
} from '../../src/host/providers/kimi-code/mapper.ts'
import { modelRequestHeaders as kimiModelRequestHeaders } from '../../src/host/providers/kimi-code/client.ts'
import { projectToolResult } from '../../src/host/runtime/cache-warmup/projection.ts'
import { MinimaxCodeAdapter } from '../../src/host/providers/minimax-code/adapter.ts'
import { MinimaxCodeAccountPool } from '../../src/host/providers/minimax-code/account-pool.ts'

function sseResponse(frames: readonly string[], status = 200, headers: Record<string, string> = {}): Response {
  const payload = frames.join('\n\n') + '\n\n'
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream', ...headers },
  })
}

function qoderBudgetResponse(url: unknown): Response | undefined {
  if (!String(url).includes('/qcs/config/resolve')) return undefined
  return Response.json({
    configs: {
      'qodercli-feature-gates': {
        model_max_output_tokens: { value: { default: 32_000, models: {} } },
      },
    },
  })
}

function headerOf(init: RequestInit | undefined, name: string): string {
  const h = new Headers(init?.headers)
  return h.get(name) ?? ''
}

function makeMemoryBackend<T>() {
  let stored: T | null = null
  return {
    load: async () => (stored === null ? null : structuredClone(stored)),
    save: async (doc: T) => { stored = structuredClone(doc) },
    clear: async () => { stored = null },
  }
}

function decodeQoderBody(encoded: string): string {
  const rev = new Map<string, string>()
  for (let i = 0; i < QODER_BODY_ALPHABET.length; i += 1) {
    rev.set(QODER_BODY_ALPHABET[i]!, QODER_STD_ALPHABET[i]!)
  }
  rev.set(QODER_BODY_PADDING_CHAR, '=')
  let unmapped = ''
  for (const ch of encoded) unmapped += rev.get(ch) ?? ch
  const n = unmapped.length
  const third = Math.floor(n / 3)
  const std = unmapped.slice(n - third) + unmapped.slice(third, n - third) + unmapped.slice(0, third)
  return Buffer.from(std, 'base64').toString('utf8')
}

describe('Final Four Pending Fixes — End-to-End Offline Adapter PBT', () => {
  it('PROVES ChatGptApiAdapter normalizes harness tool-role messages into function_call_output on the wire (dc2b028b)', async () => {
    const callIdArb = arb.string({ minLength: 3, maxLength: 14, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_' })
    const outputArb = arb.string({ minLength: 1, maxLength: 48, alphabet: 'abcXYZ012 "quotes"\n中文_-:/' })

    await assertAsyncProperty(
      arb.array(arb.tuple(callIdArb, outputArb, arb.boolean()), { minLength: 1, maxLength: 3 }),
      async (pairs) => {
        // Deduplicate call IDs per run so each function_call matches one function_call_output cleanly.
        const unique = new Map<string, { text: string; isError: boolean }>()
        for (const [id, text, isError] of pairs) unique.set(`call_${id}`, { text, isError })
        const entries = [...unique.entries()]

        let capturedBody: { input?: Array<Record<string, unknown>> } | undefined
        const mockFetch = (async (_url: unknown, init?: RequestInit) => {
          capturedBody = JSON.parse(String(init?.body ?? '{}')) as { input?: Array<Record<string, unknown>> }
          return sseResponse([
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'done' })}`,
            `data: ${JSON.stringify({
              type: 'response.completed',
              response: {
                id: 'resp_1',
                status: 'completed',
                usage: { input_tokens: 12, output_tokens: 2 },
              },
            })}`,
          ])
        }) as typeof fetch

        const adapter = new ChatGptApiAdapter(
          {
            getEffectiveAccount: async () => ({
              account: { id: 'cg-1', enabled: true },
              credentials: { apiKey: 'sk-test-1', baseUrl: 'https://api.openai.test' },
            }),
            hasAnotherAvailableAccount: async () => false,
            markAuthFailed: async () => {},
            markCooldown: async () => {},
          } as never,
          {
            read: async () => ({
              enabled: true,
              enabledModelIds: null,
              defaultReasoningEffort: null,
              contextWindowOverrides: {},
              serverCompaction: false,
              serviceTier: null,
              promptCacheRetention: null,
              outputVerbosity: null,
              reasoningSummary: null,
            }),
          } as never,
          {
            warm: async () => {},
            snapshot: () => ({
              live: true,
              entries: [{
                id: 'gpt-5.4',
                name: 'GPT-5.4',
                contextWindow: 400_000,
                maxOutputTokens: 32_768,
                supportsImages: true,
                reasoningEfforts: ['low', 'medium', 'high'],
              }],
            }),
          } as never,
          { fetchFn: mockFetch },
        )

        const messages = [
          { role: 'user', content: [{ type: 'text', text: 'run tools' }] },
          {
            role: 'assistant',
            content: entries.map(([id]) => ({ type: 'tool-call', id, name: 'read_file', arguments: '{}' })),
          },
          ...entries.map(([id, { text, isError }]) => ({
            role: 'tool',
            toolCallId: id,
            isError,
            content: [{ type: 'text', text }],
          })),
        ]

        const chunks: Array<{ type: string; text?: string }> = []
        for await (const chunk of adapter.stream({ model: 'gpt-5.4', messages } as never)) {
          chunks.push(chunk as never)
        }
        expect(chunks.some((c) => c.type === 'text-delta' && c.text === 'done')).toBe(true)
        expect(chunks.some((c) => c.type === 'finish')).toBe(true)

        expect(capturedBody?.input).toBeDefined()
        const input = capturedBody!.input!
        // Unsupported raw `role: 'tool'` must never escape onto the Responses API wire.
        expect(input.some((item) => item.role === 'tool')).toBe(false)

        const outputs = input.filter((item) => item.type === 'function_call_output')
        expect(outputs).toHaveLength(entries.length)
        for (const [id, { text }] of entries) {
          const match = outputs.find((item) => item.call_id === id)
          expect(match, `missing function_call_output for ${id}`).toBeDefined()
          expect(String(match!.output)).toContain(text)
        }
      },
      { numRuns: 30, seed: 40001 },
    )
  })

  it('PROVES QoderAdapter rotates pool accounts on SSE envelope errors and falls back across enabled models on queue limits (60002ad1)', async () => {
    clearCachedQoderModelCatalog()
    const makeCred = (index: number) => ({
      accessToken: `qoder-tok-${index}`,
      refreshToken: `qoder-rt-${index}`,
      expiresAt: Date.now() + 30 * 86_400_000,
      region: 'global' as const,
      origin: 'cli' as const,
      uid: `uid-${index}`,
      email: `user${index}@qoder.test`,
      accountName: `acct-${index}`,
    })

    // Part A: PBT over pool size N in [2..4], failing prefix K in [1..N-1], and envelope error kinds (429 / QUOTA / 401)
    await assertAsyncProperty(
      arb.tuple(
        arb.integer({ min: 2, max: 4 }),
        arb.integer({ min: 1, max: 3 }),
        arb.constantFrom('rate-limit', 'quota', 'auth'),
      ),
      async ([poolSize, rawFailCount, errorKind]) => {
        const failCount = Math.min(rawFailCount, poolSize - 1)
        const backend = makeMemoryBackend()
        const pool = new QoderAccountPool({
          backend: backend as never,
        })
        const addedIds: string[] = []
        for (let i = 0; i < poolSize; i += 1) {
          const acc = await pool.addAccount(makeCred(i) as never, `q-${i}`)
          addedIds.push(acc.id)
        }

        const seenAuthHeaders: string[] = []
        const mockFetch = (async (url: unknown, init?: RequestInit) => {
          const u = String(url)
          const budget = qoderBudgetResponse(url)
          if (budget !== undefined) return budget
          if (u.includes('/business/finish')) return new Response('{}', { status: 200 })
          const auth = headerOf(init, 'authorization') || headerOf(init, 'x-cosy-token') || `call-${seenAuthHeaders.length}`
          seenAuthHeaders.push(auth)
          const idx = seenAuthHeaders.length - 1
          if (idx < failCount) {
            const envelope = errorKind === 'rate-limit'
              ? { statusCodeValue: 429, body: JSON.stringify({ code: '429', message: 'too many requests' }) }
              : errorKind === 'quota'
                ? { statusCodeValue: 403, body: JSON.stringify({ code: QODER_ERROR_QUOTA_EXCEEDED, message: 'quota exhausted' }) }
                : { statusCodeValue: 401, body: JSON.stringify({ code: '401', message: 'unauthorized token' }) }
            return sseResponse([`data: ${JSON.stringify(envelope)}`])
          }
          return sseResponse([
            `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ choices: [{ delta: { content: `served-by-${idx}` } }] }) })}`,
            'event:finish',
          ])
        }) as typeof fetch

        const adapter = new QoderAdapter(
          { read: async () => null, write: async () => {}, clear: async () => {} } as never,
          {
            read: async () => ({
              enabled: true,
              enabledModelIds: ['Auto'],
              selectedAccountId: null,
              defaultReasoningEffort: null,
              contextWindowOverrides: {},
              maxTokensOverrides: {},
              sotaModelsRequireCredits: false,
            }),
          } as never,
          undefined,
          {
            accountPool: pool,
            fetchFn: mockFetch,
            queueSleep: async () => {},
          },
        )

        const texts: string[] = []
        for await (const chunk of adapter.stream({
          model: 'Auto',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        } as never)) {
          if (chunk.type === 'text-delta') texts.push(chunk.text)
        }
        expect(texts.join('')).toBe(`served-by-${failCount}`)
        expect(seenAuthHeaders).toHaveLength(failCount + 1)

        // Verify distinct accounts were tried and failing accounts received cooldown or auth marker
        const data = await pool.read()
        const cooled = data.accounts.filter((a) => typeof a.cooldownUntil === 'number' && a.cooldownUntil > Date.now())
        const authFailed = data.accounts.filter((a) => a.authStatus === 'expired' || a.authStatus === 'invalid')
        if (errorKind === 'auth') {
          expect(authFailed).toHaveLength(failCount)
        } else {
          expect(cooled).toHaveLength(failCount)
        }
      },
      { numRuns: 18, seed: 40002 },
    )

    // Part B: Exhausting ALL accounts on envelope 429 terminates after exactly N attempts with LlmError (no loop)
    {
      const pool = new QoderAccountPool({
        backend: makeMemoryBackend() as never,
      })
      await pool.addAccount(makeCred(10) as never, 'q-10')
      await pool.addAccount(makeCred(11) as never, 'q-11')
      let chatAttempts = 0
      const adapter = new QoderAdapter(
        { read: async () => null, write: async () => {}, clear: async () => {} } as never,
        {
          read: async () => ({
            enabled: true,
            enabledModelIds: ['Auto'],
            selectedAccountId: null,
            defaultReasoningEffort: null,
            contextWindowOverrides: {},
            maxTokensOverrides: {},
            sotaModelsRequireCredits: false,
          }),
        } as never,
        undefined,
        {
          accountPool: pool,
          queueSleep: async () => {},
          fetchFn: (async (url: unknown) => {
            const budget = qoderBudgetResponse(url)
            if (budget !== undefined) return budget
            if (String(url).includes('/business/finish')) return new Response('{}', { status: 200 })
            chatAttempts += 1
            return sseResponse([
              `data: ${JSON.stringify({ statusCodeValue: 429, body: JSON.stringify({ code: '429', message: 'rate limit' }) })}`,
            ])
          }) as typeof fetch,
        },
      )
      await expect((async () => {
        for await (const _ of adapter.stream({
          model: 'Auto',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never)) { /* drain */ }
      })()).rejects.toBeInstanceOf(LlmError)
      expect(chatAttempts).toBe(2)
    }

    // Part C: Queue limit (10605 / RESOURCE_LIMIT with queueCount > 0) rotates across enabled models in cyclic order
    {
      const wireModels: string[] = []
      const timingModels: string[] = []
      const sleeps: number[] = []
      const adapter = new QoderAdapter(
        { read: async () => makeCred(20), write: async () => {}, clear: async () => {} } as never,
        {
          read: async () => ({
            enabled: true,
            enabledModelIds: ['Auto', 'Ultimate', 'Performance'],
            selectedAccountId: null,
            defaultReasoningEffort: null,
            contextWindowOverrides: {},
            maxTokensOverrides: {},
            sotaModelsRequireCredits: false,
          }),
        } as never,
        undefined,
        {
          queueSleep: async (ms) => { sleeps.push(ms) },
          timing: (rec) => { timingModels.push(rec.model) },
          fetchFn: (async (url: unknown, init?: RequestInit) => {
            const budget = qoderBudgetResponse(url)
            if (budget !== undefined) return budget
            if (String(url).includes('/business/finish')) return new Response('{}', { status: 200 })
            const decoded = JSON.parse(decodeQoderBody(String(init?.body ?? ''))) as { model_config?: { key?: string } }
            const modelKey = decoded.model_config?.key
            expect(modelKey).toBeDefined()
            wireModels.push(modelKey!)
            if (wireModels.length <= 2) {
              return new Response(JSON.stringify({
                code: '10605',
                subCode: 'RESOURCE_LIMIT',
                message: 'model queue busy',
                isQueued: true,
                queueCount: 4,
                serviceAvailable: true,
                retryAfterSeconds: 5,
              }), { status: 403, headers: { 'content-type': 'application/json' } })
            }
            return sseResponse([
              `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ choices: [{ delta: { content: 'fallback-ok' } }] }) })}`,
              'event:finish',
            ])
          }) as typeof fetch,
        },
      )
      const out: string[] = []
      for await (const c of adapter.stream({
        model: 'Auto',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'queue me' }] }],
      } as never)) {
        if (c.type === 'text-delta') out.push(c.text)
      }
      expect(out.join('')).toBe('fallback-ok')
      // Every queued model is visited in cyclic order without repeating before falling back to sleep
      expect(wireModels).toEqual(['auto', 'ultimate', 'performance'])
      // Error timing must attribute each failed attempt to the model actually attempted, not the next fallback model.
      expect(timingModels).toEqual(['Auto', 'Ultimate', 'Performance'])
      expect(sleeps).toEqual([])
    }

    // Part D: Account-level outage queue (serviceAvailable=false, queueCount=0) stays on same model and waits via queueSleep
    {
      const outageModels: string[] = []
      const sleeps: number[] = []
      let calls = 0
      const adapter = new QoderAdapter(
        { read: async () => makeCred(21), write: async () => {}, clear: async () => {} } as never,
        {
          read: async () => ({
            enabled: true,
            enabledModelIds: ['Auto', 'Ultimate', 'Performance'],
            selectedAccountId: null,
            defaultReasoningEffort: null,
            contextWindowOverrides: {},
            maxTokensOverrides: {},
            sotaModelsRequireCredits: false,
          }),
        } as never,
        undefined,
        {
          queueSleep: async (ms) => { sleeps.push(ms) },
          timing: (rec) => { outageModels.push(rec.model) },
          fetchFn: (async (url: unknown) => {
            const budget = qoderBudgetResponse(url)
            if (budget !== undefined) return budget
            if (String(url).includes('/business/finish')) return new Response('{}', { status: 200 })
            calls += 1
            if (calls === 1) {
              return new Response(JSON.stringify({
                code: '10605',
                subCode: 'RESOURCE_LIMIT',
                message: 'capacity warming',
                isQueued: true,
                queueCount: 0,
                serviceAvailable: false,
                retryAfterSeconds: 7,
              }), { status: 403, headers: { 'content-type': 'application/json' } })
            }
            return sseResponse([
              `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ choices: [{ delta: { content: 'waited-ok' } }] }) })}`,
              'event:finish',
            ])
          }) as typeof fetch,
        },
      )
      const out: string[] = []
      for await (const c of adapter.stream({
        model: 'Auto',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'outage' }] }],
      } as never)) {
        if (c.type === 'text-delta') out.push(c.text)
      }
      expect(out.join('')).toBe('waited-ok')
      expect(outageModels).toEqual(['Auto', 'Auto'])
      expect(sleeps).toEqual([7_000])
    }
  })

  it('PROVES Kimi cold-start leader preemption, PrefixRequestCoordinator clock invariants, composite projection safety, and tool-bearing title guard (a8e507de)', async () => {
    // Part A: Clock-injected PBT on PrefixRequestCoordinator (hung leader takeover & stale release isolation)
    await assertAsyncProperty(
      arb.tuple(
        arb.integer({ min: 50, max: 5_000 }),
        arb.integer({ min: 2, max: 8 }),
        arb.ident(2, 12),
      ),
      async ([waitMs, maxGroups, key]) => {
        let clock = 10_000
        const coord = new PrefixRequestCoordinator({ waitMs, maxGroups, now: () => clock })
        const ac = new AbortController()

        const leader1 = await coord.acquire(key, ac.signal, 60_000)
        expect(leader1.leader).toBe(true)

        // Follower arriving strictly before waitMs waits for leader1
        clock += Math.max(1, waitMs - 1)
        let followerSettled = false
        const followerPromise = coord.acquire(key, ac.signal, 60_000).then((lease) => {
          followerSettled = true
          return lease
        })
        await Promise.resolve()
        expect(followerSettled).toBe(false)

        // Once clock reaches >= waitMs past leader1's start, a new caller preempts leader1 and releases follower
        clock = 10_000 + waitMs
        const leader2 = await coord.acquire(key, ac.signal, 60_000)
        expect(leader2.leader).toBe(true)
        const followerLease = await followerPromise
        expect(followerLease.leader).toBe(false)

        // Late release from stale leader1 MUST NOT delete leader2's active slot
        leader1.release()
        let lateFollowerSettled = false
        const lateFollower = coord.acquire(key, ac.signal, 60_000).then((lease) => {
          lateFollowerSettled = true
          return lease
        })
        await Promise.resolve()
        expect(lateFollowerSettled).toBe(false)

        // Marking warm and releasing leader2 lets lateFollower finish and skips gating for subsequent callers
        leader2.markWarm()
        leader2.release()
        expect((await lateFollower).leader).toBe(false)
        expect(coord.isWarm(key, 60_000, clock)).toBe(true)
        const warmLease = await coord.acquire(key, ac.signal, 60_000)
        expect(warmLease.leader).toBe(false)

        // After TTL expires, warmth drops cleanly
        expect(coord.isWarm(key, 60_000, clock + 60_001)).toBe(false)
      },
      { numRuns: 30, seed: 40003 },
    )

    // Part B: End-to-end KimiCodeAdapter.stream() with fake timers (protocol waits use fake time; bounded real polling only observes task registration)
    await kimiModelRequestHeaders('warmup-tok', 'openai')
    resetColdStartSingleflightForTests()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-08T00:00:00Z'))
      const resolvers: Array<() => void> = []
      let fetchCalls = 0
      let markFirstFetchStarted = (): void => undefined
      const firstFetchStarted = new Promise<void>((resolve) => { markFirstFetchStarted = resolve })
      let markSecondFetchStarted = (): void => undefined
      const secondFetchStarted = new Promise<void>((resolve) => { markSecondFetchStarted = resolve })
      const okSse = (tag: string) => sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: tag }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 2 } })}`,
        'data: [DONE]',
      ])
      const seenUrls: string[] = []
      const mockFetch = (async (url: unknown) => {
        seenUrls.push(String(url))
        const myCall = ++fetchCalls
        if (myCall === 1) {
          markFirstFetchStarted()
          // Leader hangs before sending response headers
          await new Promise<void>((resolve) => { resolvers.push(resolve) })
          return okSse('leader-late')
        }
        if (myCall === 2) markSecondFetchStarted()
        return okSse(`call-${myCall}`)
      }) as typeof fetch

      const adapter = new KimiCodeAdapter(
        {
          read: async () => ({
            accessToken: 'kimi-tok-1',
            refreshToken: 'kimi-rt-1',
            expiresAt: Date.now() + 7 * 86_400_000,
            expiresIn: 7 * 86_400,
            tokenType: 'Bearer',
            region: 'global',
          }),
          write: async () => {},
          clear: async () => {},
        } as never,
        {
          read: async () => ({
            enabled: true,
            enabledModelIds: null,
            defaultReasoningEffort: null,
            contextWindowOverrides: {},
            region: 'global',
          }),
        } as never,
        undefined,
        { fetchFn: mockFetch, loadCatalog: async () => [] },
      )

      const sharedReq = (userText: string, sessionId: string) => ({
        model: 'kimi-k2.5',
        sessionId,
        system: 'Shared stable repository instructions for cold-start grouping.',
        messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      }) as never

      const drain = async (iter: AsyncIterable<{ type: string; text?: string }>) => {
        const out: string[] = []
        for await (const c of iter) if (c.type === 'text-delta' && c.text) out.push(c.text)
        return out.join('')
      }

      let p1Err: unknown
      const p1 = drain(adapter.stream(sharedReq('first', 'kc-cold-a'))).catch((e) => { p1Err = e; return '' })
      await Promise.race([firstFetchStarted, p1])
      if (p1Err !== undefined) throw p1Err
      expect(fetchCalls).toBe(1)

      // Follower arrives while leader is still inside COLD_START_WARMUP_WAIT_MS -> held behind singleflight
      const timersWithLeaderOnly = vi.getTimerCount()
      let p2Err: unknown
      const p2 = drain(adapter.stream(sharedReq('second', 'kc-cold-b'))).catch((e) => { p2Err = e; return '' })
      // Wait deterministically until follower registers both its watchdog timer and its singleflight wait timer.
      await Promise.race([
        vi.waitFor(() => {
          expect(vi.getTimerCount()).toBeGreaterThanOrEqual(timersWithLeaderOnly + 2)
        }),
        p2,
      ])
      if (p2Err !== undefined) throw p2Err
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(timersWithLeaderOnly + 2)
      await vi.advanceTimersByTimeAsync(Math.floor(COLD_START_WARMUP_WAIT_MS / 2))
      expect(fetchCalls).toBe(1)

      // Advancing past COLD_START_WARMUP_WAIT_MS releases follower without real-time sleep
      await vi.advanceTimersByTimeAsync(COLD_START_WARMUP_WAIT_MS + 100)
      await Promise.race([secondFetchStarted, p2])
      if (p2Err !== undefined) throw p2Err
      expect(fetchCalls).toBe(2)
      expect(seenUrls.every((u) => u.includes('/chat/completions'))).toBe(true)
      expect(await p2).toBe('call-2')

      // Stale hung leader finishing later resolves cleanly without corrupting state
      resolvers[0]?.()
      expect(await p1).toBe('leader-late')
    } finally {
      vi.useRealTimers()
      resetColdStartSingleflightForTests()
    }

    // Part C: Composite JSON envelope preserves source code verbatim & tool-bearing requests quoting title prompt are NOT side-channel
    const sourceEnvelope = JSON.stringify({
      exitCode: 0,
      stdout: Array.from({ length: 40 }, (_, i) => `export function fn${i}(x: number): number { return x + ${i} }`).join('\n'),
    })
    const proj = await projectToolResult({
      toolName: 'run_shell',
      sessionId: 's-kimi-comp',
      provider: 'kimi-code',
      content: sourceEnvelope,
    })
    expect(proj.changed).toBe(false)
    expect(proj.content).toBe(sourceEnvelope)

    // Spill-notice shapes with "More bytes were omitted." and optional "Omitted N images." are handled safely
    const spillLike = 'log line\n'.repeat(10)
      + '\n\n(More bytes were omitted. Omitted 2 images. Full formatted result stored at: /nonexistent/dsh-pbt-spill.txt. Use read with offset/limit, or grep this path to search within it.)'
    const spillProj = await projectToolResult({
      toolName: 'run_shell',
      sessionId: 's-kimi-spill',
      provider: 'kimi-code',
      content: spillLike,
    })
    expect(typeof spillProj.content).toBe('string')

    const titlePrefix = 'Generate the session title from this JSON array of human messages: ["hi"]'
    expect(isSideChannelTitleRequest({
      model: 'kimi-k2.5',
      tools: [{ name: 'read', description: '', parameters: {} }],
      messages: [{ role: 'user', content: [{ type: 'text', text: titlePrefix }] }],
    } as unknown as GenerateOptions)).toBe(false)
    expect(isSideChannelTitleRequest({
      model: 'kimi-k2.5',
      messages: [{ role: 'user', content: [{ type: 'text', text: titlePrefix }] }],
    } as unknown as GenerateOptions)).toBe(true)
    expect(isSideChannelTitleRequest({
      model: 'kimi-k2.5',
      tools: [{ name: 'read', description: '', parameters: {} }],
      messages: [{ role: 'user', source: { kind: SESSION_TITLE_SOURCE_KIND }, content: [{ type: 'text', text: 'x' }] }],
    } as unknown as GenerateOptions)).toBe(true)
  })

  it('PROVES MinimaxCodeAdapter cools and rotates across pool accounts on 429 & spent-window 403, and does NOT cool on 5xx (23900137)', async () => {
    const makeCred = (index: number) => ({
      accessToken: `mm-access-tok-${index}`,
      refreshToken: `mm-refresh-tok-${index}`,
      tokenType: 'Bearer',
      clientId: 'mm-cli',
      scopes: ['openid'],
      audience: 'minimax-code',
      expiresAtMs: Date.now() + 7 * 86_400_000,
      generation: 1,
      loginEpoch: `epoch-${index}`,
      buildEnv: 'prod',
      region: 'global' as const,
      recordKey: `rec-${index}`,
      source: 'plugin' as const,
      seenAt: Date.now(),
    })

    const refusalArb = arb.constantFrom<{ status: number; body: string; headers: Record<string, string> }>(
      { status: 429, body: JSON.stringify({ error: { message: 'too many requests' } }), headers: { 'retry-after': '30' } },
      { status: 429, body: JSON.stringify({ error: { code: 2056, message: 'usage limit exceeded for this 5h window' } }), headers: {} },
      { status: 403, body: JSON.stringify({ error: { code: 2056, message: 'usage limit exceeded for this 5h window' } }), headers: {} },
    )

    // Part A: PBT rotating across N in [2..4] accounts with K in [1..N-1] leading 429 / spent-window 403 refusals
    await assertAsyncProperty(
      arb.tuple(arb.integer({ min: 2, max: 4 }), arb.integer({ min: 1, max: 3 }), refusalArb),
      async ([poolSize, rawFailCount, refusal]) => {
        const failCount = Math.min(rawFailCount, poolSize - 1)
        const pool = new MinimaxCodeAccountPool({
          store: { read: async () => null, write: async () => {}, clear: async () => {} } as never,
          backend: makeMemoryBackend() as never,
        })
        for (let i = 0; i < poolSize; i += 1) {
          await pool.addAccount(makeCred(i) as never, `mm-${i}`)
        }

        const usedTokens: string[] = []
        const mockFetch = (async (_url: unknown, init?: RequestInit) => {
          const auth = headerOf(init, 'authorization') || headerOf(init, 'x-api-key')
          usedTokens.push(auth)
          const idx = usedTokens.length - 1
          if (idx < failCount) {
            return new Response(refusal.body, {
              status: refusal.status,
              headers: { 'content-type': 'application/json', ...refusal.headers },
            })
          }
          return sseResponse([
            `data: ${JSON.stringify({ type: 'message_start', message: { id: `m_${idx}`, model: 'MiniMax-M2.7', usage: { input_tokens: 10, output_tokens: 0 } } })}`,
            `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `ok-${idx}` } })}`,
            `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })}`,
            `data: ${JSON.stringify({ type: 'message_stop' })}`,
          ])
        }) as typeof fetch

        const adapter = new MinimaxCodeAdapter(
          { read: async () => null, write: async () => {}, clear: async () => {} } as never,
          { fetchFn: mockFetch, accountPool: pool },
          { read: async () => ({ enabled: true, enabledModelIds: null, defaultReasoningEffort: null, contextWindowOverrides: {} }) } as never,
        )

        const texts: string[] = []
        for await (const c of adapter.stream({
          model: 'MiniMax-M2.7',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never)) {
          if (c.type === 'text-delta') texts.push(c.text)
        }
        expect(texts.join('')).toBe(`ok-${failCount}`)
        expect(usedTokens).toHaveLength(failCount + 1)
        // Every attempt hit a distinct account credential (no retrying an already cooled account)
        expect(new Set(usedTokens).size).toBe(failCount + 1)

        const data = await pool.read()
        const cooled = data.accounts.filter((a) => typeof a.cooldownUntil === 'number' && a.cooldownUntil > Date.now())
        expect(cooled).toHaveLength(failCount)
      },
      { numRuns: 18, seed: 40004 },
    )

    // Part B: 5xx upstream failure MUST NOT cool any account or drain the pool
    {
      const pool = new MinimaxCodeAccountPool({
        store: { read: async () => null, write: async () => {}, clear: async () => {} } as never,
        backend: makeMemoryBackend() as never,
      })
      await pool.addAccount(makeCred(50) as never, 'mm-50')
      await pool.addAccount(makeCred(51) as never, 'mm-51')
      let attempts = 0
      const adapter = new MinimaxCodeAdapter(
        { read: async () => null, write: async () => {}, clear: async () => {} } as never,
        {
          accountPool: pool,
          fetchFn: (async () => {
            attempts += 1
            return new Response('{"error":{"message":"internal error"}}', { status: 502 })
          }) as typeof fetch,
        },
        { read: async () => ({ enabled: true, enabledModelIds: null, defaultReasoningEffort: null, contextWindowOverrides: {} }) } as never,
      )
      await expect((async () => {
        for await (const _ of adapter.stream({
          model: 'MiniMax-M2.7',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never)) { /* drain */ }
      })()).rejects.toBeInstanceOf(LlmError)
      expect(attempts).toBe(1)
      const data = await pool.read()
      expect(data.accounts.every((a) => a.cooldownUntil === undefined)).toBe(true)
    }

    // Part C: All accounts returning 429 terminates after exactly N attempts with every account cooled
    {
      const pool = new MinimaxCodeAccountPool({
        store: { read: async () => null, write: async () => {}, clear: async () => {} } as never,
        backend: makeMemoryBackend() as never,
      })
      await pool.addAccount(makeCred(60) as never, 'mm-60')
      await pool.addAccount(makeCred(61) as never, 'mm-61')
      await pool.addAccount(makeCred(62) as never, 'mm-62')
      let attempts = 0
      const adapter = new MinimaxCodeAdapter(
        { read: async () => null, write: async () => {}, clear: async () => {} } as never,
        {
          accountPool: pool,
          fetchFn: (async () => {
            attempts += 1
            return new Response('{"error":{"code":2056,"message":"usage limit exceeded"}}', { status: 429 })
          }) as typeof fetch,
        },
        { read: async () => ({ enabled: true, enabledModelIds: null, defaultReasoningEffort: null, contextWindowOverrides: {} }) } as never,
      )
      await expect((async () => {
        for await (const _ of adapter.stream({
          model: 'MiniMax-M2.7',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never)) { /* drain */ }
      })()).rejects.toBeInstanceOf(LlmError)
      expect(attempts).toBe(3)
      const data = await pool.read()
      expect(data.accounts.filter((a) => typeof a.cooldownUntil === 'number' && a.cooldownUntil > Date.now())).toHaveLength(3)
    }
  })
})
