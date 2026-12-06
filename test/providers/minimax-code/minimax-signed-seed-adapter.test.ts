import { describe, expect, it, vi } from 'vitest'
import type { Message } from '../../../src/host/common/llm-compat.ts'
import { MinimaxCodeAdapter } from '../../../src/host/providers/minimax-code/adapter.ts'
import type { MinimaxCodeCredentials } from '../../../src/host/providers/minimax-code/token-store.ts'
import {
  REASONING_SEED_EXCHANGES,
  insertReasoningSeed,
} from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'

const MODEL = 'MiniMax-M4'
const TOOLS = [{ name: 'code_run', description: 'run', parameters: { type: 'object' } }]

const CREDENTIALS: MinimaxCodeCredentials = {
  accessToken: 'ACCESS',
  refreshToken: 'refresh',
  tokenType: 'Bearer',
  clientId: 'mcode-public',
  scopes: [],
  audience: 'agent-backend',
  expiresAtMs: Date.now() + 3_600_000,
  generation: 1,
  loginEpoch: 'epoch',
  buildEnv: 'prod',
  region: 'cn',
  recordKey: null,
  source: 'file',
}

function frame(type: string, payload: Record<string, unknown> = {}): string {
  return `data: ${JSON.stringify({ type, ...payload })}\n\n`
}

function signedCapture(signature: string): Response {
  return new Response(
    frame('message_start', { message: { model: MODEL, usage: { input_tokens: 8, output_tokens: 0 } } })
    + frame('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } })
    + frame('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: '1. Keep it small.' } })
    + frame('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature } })
    + frame('content_block_stop', { index: 0 })
    + frame('content_block_start', { index: 1, content_block: { type: 'text', text: '' } })
    + frame('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Plan noted.' } })
    + frame('content_block_stop', { index: 1 })
    + frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } })
    + frame('message_stop'),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function answer(): Response {
  return new Response(
    frame('message_start', { message: { model: MODEL, usage: { input_tokens: 8, output_tokens: 0 } } })
    + frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } })
    + frame('content_block_stop', { index: 0 })
    + frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })
    + frame('message_stop'),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function seededOptions(): Record<string, unknown> {
  const messages = insertReasoningSeed([
    { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
    { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
  ], 'minimax-code', MODEL) as unknown as Message[]
  return { provider: 'minimax-code', model: MODEL, tools: TOOLS, messages }
}

function adapterFor(fetchFn: typeof fetch): MinimaxCodeAdapter {
  return new MinimaxCodeAdapter({ read: async () => CREDENTIALS } as never, { fetchFn })
}

async function drain(adapter: MinimaxCodeAdapter): Promise<void> {
  for await (const _chunk of adapter.stream(seededOptions() as never)) void _chunk
}

describe('MiniMax signed seed adapter integration', () => {
  it('captures a signed turn, invalidates it once on an explicit signature error, and retries', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let capture = 0
    let actual = 0
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (body.tools === undefined) {
        capture += 1
        return signedCapture(`signature-${capture}`)
      }
      actual += 1
      return actual === 1
        ? new Response(JSON.stringify({ error: { message: 'invalid signature in thinking block' } }), { status: 400 })
        : answer()
    }) as typeof fetch

    await drain(adapterFor(fetchFn))

    expect(capture).toBe(2)
    expect(actual).toBe(2)
    const actualBodies = bodies.filter((body) => body.tools !== undefined)
    expect(JSON.stringify(actualBodies[0])).toContain('signature-1')
    expect(JSON.stringify(actualBodies[1])).toContain('signature-2')
    expect(JSON.stringify(actualBodies)).not.toContain(REASONING_SEED_EXCHANGES[0]!.reasoning)
    expect(JSON.stringify(actualBodies)).not.toContain('Practice round')
  })

  it('does not recapture or retry an unrelated 400', async () => {
    let capture = 0
    let actual = 0
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (body.tools === undefined) {
        capture += 1
        return signedCapture('signature-1')
      }
      actual += 1
      return new Response(JSON.stringify({ error: { message: 'invalid params' } }), { status: 400 })
    }) as typeof fetch

    await expect(drain(adapterFor(fetchFn))).rejects.toThrow('rejected the request (400)')
    expect(capture).toBe(1)
    expect(actual).toBe(1)
  })

  it('removes the exemplar and continues unseeded when a refreshed signature is still refused', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let capture = 0
    let actual = 0
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (body.tools === undefined) {
        capture += 1
        return signedCapture(`signature-${capture}`)
      }
      actual += 1
      return actual < 3
        ? new Response(JSON.stringify({ error: { message: 'thinking signature verification failed' } }), { status: 400 })
        : answer()
    }) as typeof fetch

    await drain(adapterFor(fetchFn))

    expect(capture).toBe(2)
    expect(actual).toBe(3)
    const actualBodies = bodies.filter((body) => body.tools !== undefined)
    expect(JSON.stringify(actualBodies[0])).toContain('signature-1')
    expect(JSON.stringify(actualBodies[1])).toContain('signature-2')
    expect(JSON.stringify(actualBodies[2])).not.toContain('signature')
    expect(JSON.stringify(actualBodies[2])).not.toContain('Practice round')
    expect(JSON.stringify(actualBodies[2])).toContain('fix the failing test')
  })

  it('keeps the one credential renewal available after a signature retry', async () => {
    let capture = 0
    let actual = 0
    const renewCredential = vi.fn(async () => ({ ...CREDENTIALS, accessToken: 'RENEWED', generation: 2 }))
    const accountPool = {
      getEffectiveCredential: async () => ({ account: { id: 'account-1' }, credentials: CREDENTIALS }),
      renewCredential,
    }
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (body.tools === undefined) {
        capture += 1
        return signedCapture(`signature-${capture}`)
      }
      actual += 1
      if (actual === 1) {
        return new Response(JSON.stringify({ error: { message: 'invalid signature in thinking block' } }), { status: 400 })
      }
      return actual === 2
        ? new Response(JSON.stringify({ message: 'token is required' }), { status: 401 })
        : answer()
    }) as typeof fetch

    await drain(new MinimaxCodeAdapter({} as never, { fetchFn, accountPool: accountPool as never }))

    expect(capture).toBe(2)
    expect(actual).toBe(3)
    expect(renewCredential).toHaveBeenCalledTimes(1)
  })
})
