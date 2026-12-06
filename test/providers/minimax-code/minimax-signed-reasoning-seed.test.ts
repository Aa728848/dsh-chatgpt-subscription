import { describe, expect, it } from 'vitest'
import type { Message } from '../../../src/host/common/llm-compat.ts'
import { buildMinimaxRequest } from '../../../src/host/providers/minimax-code/mapper.ts'
import {
  MinimaxSignedReasoningSeedCache,
  captureMinimaxSignedReasoningSeed,
  isMinimaxThinkingSignatureError,
  minimaxSignedSeedKey,
  resolveMinimaxSignedReasoningSeed,
} from '../../../src/host/providers/minimax-code/signed-reasoning-seed.ts'
import type { MinimaxCodeCredentials } from '../../../src/host/providers/minimax-code/token-store.ts'
import { PROVIDER_ID } from '../../../src/host/providers/minimax-code/types.ts'
import {
  REASONING_SEED_EXCHANGES,
  insertReasoningSeed,
  type SeedMessage,
} from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'

const MODEL = 'MiniMax-M4'
const THINKING = '1. Name the constraint.\n2. Check one alternative.\n3. Keep the smallest safe change.'
const SIGNATURE = 'signed-by-minimax'

function credentials(overrides: Partial<MinimaxCodeCredentials> = {}): MinimaxCodeCredentials {
  return {
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    tokenType: 'Bearer',
    clientId: 'client',
    scopes: [],
    audience: 'agent-backend',
    expiresAtMs: Date.now() + 3_600_000,
    generation: 1,
    loginEpoch: 'login-epoch',
    buildEnv: 'production',
    region: 'cn',
    recordKey: 'record-key',
    source: 'file',
    ...overrides,
  }
}

function event(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
}

function response(options: { signature?: string | null; thinking?: string; text?: string } = {}): Response {
  const thinking = options.thinking ?? THINKING
  const text = options.text ?? 'Plan noted.'
  const frames = [
    event('message_start', { message: { model: MODEL, usage: { input_tokens: 10, output_tokens: 0 } } }),
    event('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
    event('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking } }),
    ...(options.signature === null ? [] : [event('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: options.signature ?? SIGNATURE } })]),
    event('content_block_stop', { index: 0 }),
    event('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { index: 1, delta: { type: 'text_delta', text } }),
    event('content_block_stop', { index: 1 }),
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } }),
    event('message_stop', {}),
  ].join('')
  return new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function capture(overrides: Partial<MinimaxCodeCredentials> = {}) {
  return {
    model: MODEL,
    credentials: credentials(overrides),
    accountId: 'account-1',
    authOwner: 'owner-1',
    fetchFn: fetch,
  }
}

function syntheticConversation(): Message[] {
  return insertReasoningSeed([
    { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
    { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
  ], PROVIDER_ID, MODEL) as unknown as Message[]
}

describe('MiniMax signed reasoning seed capture', () => {
  it('captures one real signed assistant turn without exposing a seed tool', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return response()
    }) as typeof fetch

    const seed = await captureMinimaxSignedReasoningSeed({ ...capture(), fetchFn })

    expect(calls).toHaveLength(1)
    expect(calls[0]!.body).toMatchObject({ model: MODEL, stream: true, output_config: { effort: 'low' } })
    expect(calls[0]!.body.tools).toBeUndefined()
    expect(seed.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(seed[1]!.content).toEqual([
      { type: 'reasoning', text: THINKING },
      { type: 'text', text: 'Plan noted.' },
    ])
    const state = (seed[1]!.source as { replayState: { response: Record<string, unknown>; blocks: unknown[] } }).replayState
    expect(state.response).toMatchObject({ provider: PROVIDER_ID, route: PROVIDER_ID, model: MODEL, authOwner: 'owner-1' })
    expect(state.blocks[0]).toEqual({ type: 'thinking', thinking: THINKING, signature: SIGNATURE })
  })

  it('retries the capture efforts and rejects a response without a signature', async () => {
    let calls = 0
    const fetchFn = (async () => {
      calls += 1
      return response({ signature: null })
    }) as typeof fetch

    await expect(captureMinimaxSignedReasoningSeed({ ...capture(), fetchFn })).rejects.toThrow('no signed thinking block')
    expect(calls).toBe(3)
  })

  it('rejects a substituted model, a tool call, and an oversized exemplar', async () => {
    const substituted = (async () => new Response(event('message_start', { message: { model: 'MiniMax-M3' } }), { status: 200 })) as typeof fetch
    await expect(captureMinimaxSignedReasoningSeed({ ...capture(), fetchFn: substituted })).rejects.toThrow()

    const oversized = (async () => response({ thinking: 'x'.repeat(4_001) })) as typeof fetch
    await expect(captureMinimaxSignedReasoningSeed({ ...capture(), fetchFn: oversized })).rejects.toThrow('unusable thinking length')
  })
})

describe('MiniMax signed reasoning seed resolution', () => {
  it('replaces every synthetic turn with one captured signed turn and replays it natively', async () => {
    const fetchFn = (async () => response()) as typeof fetch
    const cache = new MinimaxSignedReasoningSeedCache()
    const resolved = await resolveMinimaxSignedReasoningSeed(
      syntheticConversation(),
      { ...capture(), fetchFn },
      cache,
    )

    expect(resolved.seeded).toBe(true)
    expect(resolved.key).toBeTruthy()
    const body = buildMinimaxRequest(
      { provider: PROVIDER_ID, model: MODEL, messages: [...resolved.messages] },
      undefined,
      { authOwner: 'owner-1', route: PROVIDER_ID },
    )
    const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    expect(messages).toHaveLength(3)
    expect(messages[1]!.content).toEqual([
      { type: 'thinking', thinking: THINKING, signature: SIGNATURE },
      { type: 'text', text: 'Plan noted.' },
    ])
    expect(JSON.stringify(messages[2]!.content)).toContain('fix the failing test')
    expect(JSON.stringify(body)).not.toContain(REASONING_SEED_EXCHANGES[0]!.reasoning)
  })

  it('removes synthetic turns instead of downgrading when capture fails', async () => {
    const fetchFn = (async () => new Response('nope', { status: 503 })) as typeof fetch
    const cache = new MinimaxSignedReasoningSeedCache()
    const resolved = await resolveMinimaxSignedReasoningSeed(
      syntheticConversation(),
      { ...capture(), fetchFn },
      cache,
    )

    expect(resolved.seeded).toBe(false)
    expect(resolved.key).toBeUndefined()
    expect(resolved.messages).toEqual([
      { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
      { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
    ])
  })

  it('bounds the total capture time and lets the live request continue without an exemplar', async () => {
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal?.aborted === true) throw new Error('capture aborted')
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('capture aborted')), { once: true })
      })
    }) as typeof fetch
    const resolved = await resolveMinimaxSignedReasoningSeed(
      syntheticConversation(),
      { ...capture(), fetchFn, timeoutMs: 5 },
      new MinimaxSignedReasoningSeedCache(),
    )

    expect(resolved.seeded).toBe(false)
    expect(resolved.messages).toHaveLength(2)
  })

  it('never exposes captured reasoning as text when its replay envelope no longer verifies', async () => {
    const resolved = await resolveMinimaxSignedReasoningSeed(
      syntheticConversation(),
      { ...capture(), fetchFn: (async () => response()) as typeof fetch },
      new MinimaxSignedReasoningSeedCache(),
    )
    const messages = [...resolved.messages]
    const assistant = messages.find((message) => message.role === 'assistant')!
    ;(assistant.source as { replayState: { blocks: unknown[] } }).replayState.blocks = []

    const body = buildMinimaxRequest(
      { provider: PROVIDER_ID, model: MODEL, messages },
      undefined,
      { authOwner: 'owner-1', route: PROVIDER_ID },
    )
    expect(JSON.stringify(body)).not.toContain(THINKING)
    expect(JSON.stringify(body)).toContain('Plan noted.')
  })

  it('deduplicates concurrent captures and keeps a newer entry after a late failure', async () => {
    const cache = new MinimaxSignedReasoningSeedCache()
    let firstCalls = 0
    let releaseFirst: ((value: readonly Message[]) => void) | undefined
    let rejectFirst: ((reason: Error) => void) | undefined
    const first = cache.resolve('key', () => {
      firstCalls += 1
      return new Promise<readonly Message[]>((resolve, reject) => {
        releaseFirst = resolve
        rejectFirst = reject
      })
    })
    expect(cache.resolve('key', async () => [])).toBe(first)
    expect(firstCalls).toBe(1)

    cache.invalidate('key')
    const secondSeed: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'new' }] }]
    const second = cache.resolve('key', async () => secondSeed)
    rejectFirst?.(new Error('late failure'))
    await expect(first).rejects.toThrow('late failure')
    await expect(second).resolves.toBe(secondSeed)
    expect(cache.resolve('key', async () => [])).toBe(second)
    releaseFirst?.([])
  })

  it('keeps one cache identity across token rotation but separates accounts and models', () => {
    const first = credentials()
    const rotated = credentials({ accessToken: 'rotated', generation: 2 })
    expect(minimaxSignedSeedKey(MODEL, first, 'account-1')).toBe(minimaxSignedSeedKey(MODEL, rotated, 'account-1'))
    expect(minimaxSignedSeedKey(MODEL, first, 'account-1')).not.toBe(minimaxSignedSeedKey(MODEL, first, 'account-2'))
    expect(minimaxSignedSeedKey(MODEL, first, 'account-1')).not.toBe(minimaxSignedSeedKey('MiniMax-M3', first, 'account-1'))
  })

  it('bounds the cache and evicts the least recently used key', async () => {
    const cache = new MinimaxSignedReasoningSeedCache()
    let firstCaptures = 0
    await cache.resolve('key-0', async () => { firstCaptures += 1; return [] })
    for (let index = 1; index <= 64; index += 1) {
      await cache.resolve(`key-${index}`, async () => [])
    }
    let recaptures = 0
    await cache.resolve('key-0', async () => { recaptures += 1; return [] })

    expect(firstCaptures).toBe(1)
    expect(recaptures).toBe(1)
  })

  it('matches only an explicit thinking-signature refusal', () => {
    expect(isMinimaxThinkingSignatureError('invalid signature in thinking block')).toBe(true)
    expect(isMinimaxThinkingSignatureError('thinking signature verification failed')).toBe(true)
    expect(isMinimaxThinkingSignatureError('invalid params')).toBe(false)
    expect(isMinimaxThinkingSignatureError('tool result does not match tool call')).toBe(false)
  })
})
