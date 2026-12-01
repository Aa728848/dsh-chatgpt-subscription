import { describe, expect, it } from 'vitest'
import { copilotGuardedFetch } from '../../../src/host/providers/copilot/adapter.ts'
import { adapterHarness, drain, NARROW_MODEL, options, sseResponse, TEST_MODEL } from './copilot-adapter-harness.ts'

describe('Copilot same-prefix coordination', () => {
  it('serializes two concurrent requests that share one cached prefix', async () => {
    const startedAt: number[] = []
    let first = true
    const fetchFn = (async () => {
      startedAt.push(Date.now())
      const delayMs = first ? 120 : 0
      first = false
      await new Promise(resolve => setTimeout(resolve, delayMs))
      return sseResponse()
    }) as typeof fetch

    // A shared static prefix needs a system message: without one the line cannot
    // name a cache group and coordination is correctly a no-op.
    const shared = options({
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'You are helpful.' }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
    })
    const harness = adapterHarness(fetchFn)
    await Promise.all([drain(harness.adapter.stream(shared)), drain(harness.adapter.stream(shared))])

    expect(startedAt).toHaveLength(2)
    // The follower waits for the leader's lease instead of racing it into a second cache entry.
    expect(startedAt[1]! - startedAt[0]!).toBeGreaterThanOrEqual(100)
  })
})

describe('Copilot session token timing', () => {
  it('trades the token at call time, once per attempt, not before coordination', async () => {
    let traded = 0
    const fetchFn = (async () => { traded += 1; return sseResponse() }) as typeof fetch
    const harness = adapterHarness(fetchFn)
    await drain(harness.adapter.stream(options()))
    expect(harness.bearerCalls).toBe(1)
    expect(traded).toBe(1)
  })
})

describe('Copilot context budget recovery', () => {
  it('retries a rejected output budget with the reduced one instead of failing the turn', async () => {
    // window 120000, prompt 50000, completion 50000 -> the 100000 asked for does not fit.
    const overflow = 'maximum context length is 120000 tokens, however you requested 150000 tokens (50000 in the messages, 100000 in the completion)'
    const budgets: string[] = []
    let attempt = 0
    let trades = 0
    const baseFetch = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      attempt += 1
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      budgets.push(String(body.max_tokens))
      if (attempt === 1) return new Response(JSON.stringify({ error: { message: overflow } }), { status: 400 })
      return new Response('ok', { status: 200 })
    }) as typeof fetch

    const guarded = copilotGuardedFetch(baseFetch, async () => { trades += 1; return { token: 'session-token' } })
    const response = await guarded('https://api.githubcopilot.com/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5.5', messages: [], max_tokens: 100_000 }),
    })

    expect(response.status).toBe(200)
    // 120000 - 50000 - 1024 = 68976.
    expect(budgets).toEqual(['100000', '68976'])
    expect(trades).toBe(2)
  })

  it('leaves a refusal it cannot diagnose on the ordinary failure path', async () => {
    let attempt = 0
    const baseFetch = (async () => {
      attempt += 1
      return new Response(JSON.stringify({ error: { message: 'model is unavailable' } }), { status: 400 })
    }) as typeof fetch
    const guarded = copilotGuardedFetch(baseFetch, async () => ({ token: 't' }))
    const response = await guarded('https://api.githubcopilot.com/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5.5', messages: [], max_tokens: 4096 }),
    })
    expect(response.status).toBe(400)
    expect(attempt).toBe(1)
  })

  it('sends the recovered retry through the same bearer decision', async () => {
    let attempt = 0
    const tokens: string[] = []
    const baseFetch = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      attempt += 1
      const headers = new Headers(init?.headers as HeadersInit)
      tokens.push(headers.get('Authorization') ?? '')
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: 'maximum context length is 120000 tokens, however you requested 150000 tokens (50000 in the messages, 100000 in the completion)' } }), { status: 400 })
      }
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    const guarded = copilotGuardedFetch(baseFetch, async () => ({ token: 'fresh-token' }))
    await guarded('https://api.githubcopilot.com/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5.5', messages: [], max_tokens: 100_000 }),
    })
    expect(tokens).toHaveLength(2)
    expect(tokens[0]).toBe(tokens[1])
    expect(tokens[0]).toContain('fresh-token')
  })
})

describe('Copilot session effort memory', () => {
  it("gives an auxiliary request the main turn's named effort", async () => {
    const harness = adapterHarness((async () => sseResponse()) as typeof fetch)

    await drain(harness.adapter.stream(options({ reasoningEffort: 'high' })))
    await drain(harness.adapter.stream(options({ purpose: 'compaction' })))

    expect(harness.bodies[0]?.reasoning_effort).toBe('high')
    // Without the memory the compaction call would go out at the model default and
    // re-read the conversation as a cold prefix.
    expect(harness.bodies[1]?.reasoning_effort).toBe('high')
  })

  it('does not carry an effort across sessions', async () => {
    const harness = adapterHarness((async () => sseResponse()) as typeof fetch)
    await drain(harness.adapter.stream(options({ sessionId: 'session-a', reasoningEffort: 'high' })))
    await drain(harness.adapter.stream(options({ sessionId: 'session-b', purpose: 'compaction' })))
    expect(harness.bodies[1]?.reasoning_effort).toBeUndefined()
  })
})

describe('Copilot output reservation', () => {
  it('keeps the model output budget when it fits the compaction policy', async () => {
    const harness = adapterHarness((async () => sseResponse()) as typeof fetch)
    const resolved = await harness.adapter.resolveModel('copilot', TEST_MODEL.id)
    expect(resolved.defaultMaxTokens).toBe(TEST_MODEL.maxOutputTokens)
  })

  it('omits the reservation on a window too small to hold it', async () => {
    const harness = adapterHarness((async () => sseResponse()) as typeof fetch)
    const resolved = await harness.adapter.resolveModel('copilot', NARROW_MODEL.id)
    expect(resolved.defaultMaxTokens).toBeUndefined()
    expect(resolved.context?.contextWindow).toBe(NARROW_MODEL.contextWindow)
  })
})
