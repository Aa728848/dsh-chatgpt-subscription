import { zstdDecompressSync } from 'node:zlib'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { OAuthService } from '../../../src/host/providers/codex-chatgpt/oauth-service.ts'
import { ResponsesClient } from '../../../src/host/providers/codex-chatgpt/responses-client.ts'
import { MemoryTokenStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  checkpointFromMetadata,
  checkpointFromOutputItems,
  codexCompactionPressure,
  codexRemoteCompactionEnabled,
  codexRemoteCompactionThreshold,
  estimateCodexPayloadTokens,
  latestCodexContextAnchor,
  projectFreshCodexCompaction,
  resetCodexRemoteCompaction,
  shouldCompactCodexPayload,
} from '../../../src/host/providers/codex-chatgpt/codex-remote-compaction.ts'

function requestBodyText(body: unknown): string {
  return typeof body === 'string' ? body : zstdDecompressSync(body as Uint8Array).toString('utf8')
}

const capabilities = {
  useResponsesLite: false,
  contextWindow: 1000,
  autoCompactTokenLimit: 1,
  compHash: 'config-1',
}

describe('Codex remote compaction v2', () => {
  beforeEach(() => resetCodexRemoteCompaction())

  it('derives the official threshold and caps a catalog override at 90% of the window', () => {
    expect(codexRemoteCompactionThreshold({ contextWindow: 1000, autoCompactTokenLimit: null, compHash: null })).toBe(900)
    expect(codexRemoteCompactionThreshold({ contextWindow: 1000, autoCompactTokenLimit: 2000, compHash: null })).toBe(900)
    expect(codexRemoteCompactionThreshold({ contextWindow: null, autoCompactTokenLimit: null, compHash: null })).toBeNull()
  })

  it('budgets inline images by detail, not transfer size, without changing the wire payload', () => {
    const image = (size: number, detail = 'auto') => Object.freeze({
      type: 'input_image', detail, image_url: 'data:image/png;base64,' + 'A'.repeat(size),
    })
    const payload = (part: unknown) => ({ input: [{ role: 'user', content: [part] }] })
    const large = image(1_000_000)
    const estimate = estimateCodexPayloadTokens(payload(large))
    expect(estimate).toBe(estimateCodexPayloadTokens(payload(image(128))))
    expect(estimate).toBeGreaterThan(estimateCodexPayloadTokens(payload(image(128, 'low'))))
    expect(shouldCompactCodexPayload(payload(large), { contextWindow: 272_000 }, {})).toBe(false)
    expect(shouldCompactCodexPayload(payload({ type: 'input_text', text: large.image_url }),
      { contextWindow: 272_000 }, {})).toBe(true)
    const tool = { input: [{ type: 'function_call_output', output: [large, large] }] }
    expect(estimateCodexPayloadTokens(tool)).toBeGreaterThan(estimate * 1.9)
    expect(estimateCodexPayloadTokens(tool)).toBeLessThan(estimate * 2.1)
  })

  it('measures from the server count of the previous answer plus the estimated growth', () => {
    const anchor = { inputTokens: 60_000, payloadTokens: 100_000 }
    expect(codexCompactionPressure(120_000, null)).toBe(120_000)
    expect(codexCompactionPressure(100_000, anchor)).toBe(60_000)
    expect(codexCompactionPressure(110_000, anchor)).toBe(70_000)
    // A shrink is credited at the estimate's own overstatement, never one for one.
    expect(codexCompactionPressure(50_000, anchor)).toBe(30_000)
    // An estimate that understated the server keeps the full shrink and stays above itself.
    expect(codexCompactionPressure(90_000, { inputTokens: 120_000, payloadTokens: 100_000 })).toBe(110_000)
    const payload = { input: [{ role: 'user', content: 'x'.repeat(4_000) }] }
    expect(shouldCompactCodexPayload(payload, { contextWindow: 1_000 }, {})).toBe(true)
    expect(shouldCompactCodexPayload(payload, { contextWindow: 1_000 }, {}, {
      inputTokens: 100,
      payloadTokens: estimateCodexPayloadTokens(payload),
    })).toBe(false)
  })

  it('reads the anchor only from the newest answer this line produced for the model', () => {
    const answer = (model: string, contextAnchor?: unknown, provider = 'codex-chatgpt') => ({
      role: 'assistant',
      content: [],
      source: {
        kind: 'model',
        provider,
        model,
        replayState: { response: { provider, model, outputItems: [], ...(contextAnchor === undefined ? {} : { contextAnchor }) } },
      },
    })
    const user = { role: 'user', content: [{ type: 'text', text: 'next' }] }
    const anchor = { inputTokens: 10, payloadTokens: 20 }
    const read = (messages: unknown[]) => latestCodexContextAnchor(messages as never, 'gpt-6.3-astra')
    expect(read([answer('gpt-6.3-astra', anchor), user])).toEqual(anchor)
    // A newer answer without one, from another model or from another line hides older anchors.
    expect(read([answer('gpt-6.3-astra', anchor), user, answer('gpt-6.3-astra'), user])).toBeNull()
    expect(read([answer('gpt-6.3-astra', anchor), user, answer('gpt-6.2-astra', anchor), user])).toBeNull()
    expect(read([answer('gpt-6.3-astra', anchor, 'sub2api'), user])).toBeNull()
    expect(read([answer('gpt-6.3-astra', { inputTokens: 0, payloadTokens: 20 }), user])).toBeNull()
    expect(read([user])).toBeNull()
  })

  it('keeps the static head and latest user turn around a fresh checkpoint', () => {
    const payload = {
      model: 'gpt-6.2-astra',
      input: [
        { type: 'message', role: 'developer', content: [] },
        { type: 'message', role: 'user', content: 'old' },
        { type: 'message', role: 'assistant', content: 'old answer' },
        { type: 'message', role: 'user', content: 'current' },
      ],
    }
    const projected = projectFreshCodexCompaction(payload, {
      model: 'gpt-6.2-astra',
      item: { type: 'compaction', encrypted_content: 'opaque' },
    })
    expect(projected.input).toEqual([
      payload.input[0],
      { type: 'compaction', encrypted_content: 'opaque' },
      payload.input[3],
    ])
  })

  it('keeps the Lite additional_tools item in the static head', () => {
    const toolItem = {
      type: 'additional_tools',
      id: 'at_1',
      role: 'developer',
      tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'bash' }] }],
    }
    const developerItem = { type: 'message', role: 'developer', content: [] }
    const current = { type: 'message', role: 'user', content: 'current' }
    const projected = projectFreshCodexCompaction({
      model: 'gpt-6.3-astra',
      input: [toolItem, developerItem, { type: 'message', role: 'user', content: 'old' }, current],
    }, {
      model: 'gpt-6.3-astra',
      item: { type: 'compaction', encrypted_content: 'opaque' },
    })
    expect(projected.input).toEqual([
      toolItem,
      developerItem,
      { type: 'compaction', encrypted_content: 'opaque' },
      current,
    ])
  })

  it('rejects checkpoints from an incompatible model configuration', () => {
    expect(checkpointFromMetadata({
      model: 'gpt-6.2-astra',
      compHash: 'config-a',
      item: compaction,
    }, 'gpt-6.2-astra', 'config-b')).toBeNull()
  })

  it('requires exactly one encrypted compaction item', () => {
    expect(checkpointFromOutputItems([], 'gpt-6.2-astra', null)).toBeNull()
    expect(checkpointFromOutputItems([
      { type: 'compaction', encrypted_content: 'a' },
      { type: 'compaction', encrypted_content: 'b' },
    ], 'gpt-6.2-astra', null)).toBeNull()
  })

  it('runs remote-v2 before the answer, persists the checkpoint, and projects later history', async () => {
    const bodies: Record<string, unknown>[] = []
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (bodies.length === 1) return sse([
        { type: 'response.output_item.done', item: compaction },
        { type: 'response.completed', response: { id: 'compact-1', output: [compaction] } },
      ])
      const answer = {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: bodies.length === 2 ? 'first answer' : 'second answer' }],
      }
      return sse([
        { type: 'response.output_item.done', item: answer },
        { type: 'response.completed', response: { id: `answer-${bodies.length}`, output: [answer] } },
      ])
    })
    const client = await clientWith(fetchFn)
    const first = await collect(client.stream(options('current task'), () => capabilities))
    expect(bodies).toHaveLength(2)
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[1]!.input).toEqual([compaction, expect.objectContaining({ role: 'user' })])
    const finish = first.at(-1) as any
    expect(finish.replayState.response.nativeCompaction).toMatchObject({
      model: 'gpt-6.2-astra',
      compHash: 'config-1',
      item: compaction,
    })
    expect(finish.replayState.response.outputItems[0]).toEqual(compaction)

    const secondOptions = {
      ...options('next task'),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'old task' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'first answer' }],
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-6.2-astra', replayState: finish.replayState },
        },
        { role: 'user', content: [{ type: 'text', text: 'next task' }] },
      ],
    } as GenerateOptions
    await collect(client.stream(secondOptions, () => ({ ...capabilities, autoCompactTokenLimit: 1_000_000 })))
    expect(bodies).toHaveLength(3)
    const thirdInput = bodies[2]!.input as Record<string, unknown>[]
    expect(thirdInput.filter(item => item.type === 'compaction')).toEqual([compaction])
    expect(JSON.stringify(thirdInput)).not.toContain('old task')
    expect(JSON.stringify(thirdInput)).toContain('next task')
  })

  it('uses native compaction for a DSH compaction transaction below the automatic threshold', async () => {
    const bodies: Record<string, unknown>[] = []
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if ((body.input as Record<string, unknown>[]).at(-1)?.type === 'compaction_trigger') return sse([
        { type: 'response.output_item.done', item: compaction },
        { type: 'response.completed', response: { id: 'compact-manual', output: [compaction] } },
      ])
      const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'summary' }] }
      return sse([
        { type: 'response.output_item.done', item: answer },
        { type: 'response.completed', response: { id: 'summary-answer', output: [answer] } },
      ])
    })
    const client = await clientWith(fetchFn)
    const highThreshold = () => ({ ...capabilities, contextWindow: 1_000_000, autoCompactTokenLimit: 1_000_000 })
    const summaryRequest = { ...options('summarize this history'), purpose: 'compaction' } as GenerateOptions
    await collect(client.stream(summaryRequest, highThreshold))
    expect(bodies).toHaveLength(2)
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[1]!.input).toContainEqual(compaction)
    expect(bodies[1]!.input).not.toContainEqual({ type: 'compaction_trigger' })

    vi.stubEnv('DSH_CODEX_REMOTE_COMPACTION', '0')
    bodies.length = 0
    await collect(client.stream(summaryRequest, highThreshold))
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]!.input)).not.toContain('compaction_trigger')
    vi.unstubAllEnvs()
  })

  it('persists the server count with the answer and schedules the next request from it', async () => {
    const bodies: Record<string, unknown>[] = []
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if ((body.input as Record<string, unknown>[]).at(-1)?.type === 'compaction_trigger') return sse([
        { type: 'response.output_item.done', item: compaction },
        { type: 'response.completed', response: { id: 'compact', output: [compaction] } },
      ])
      const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
      return sse([
        { type: 'response.output_item.done', item: answer },
        {
          type: 'response.completed',
          response: { id: `answer-${bodies.length}`, output: [answer], usage: { input_tokens: 2_000, output_tokens: 3 } },
        },
      ])
    })
    const client = await clientWith(fetchFn)
    // About 12K estimated tokens, which the server is made to count as 2K.
    const history = 'x'.repeat(48_000)
    const first = await collect(client.stream(options(history), () => ({
      ...capabilities, contextWindow: 1_000_000, autoCompactTokenLimit: null,
    })))
    const finish = first.at(-1) as any
    const anchor = finish.replayState.response.contextAnchor
    expect(anchor).toEqual({ inputTokens: 2_000, payloadTokens: expect.any(Number) })
    expect(anchor.payloadTokens).toBeGreaterThan(12_000)

    const next = (replayState: unknown): GenerateOptions => ({
      ...options('next task'),
      messages: [
        { role: 'user', content: [{ type: 'text', text: history }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-6.2-astra', replayState },
        },
        { role: 'user', content: [{ type: 'text', text: 'next task' }] },
      ],
    }) as GenerateOptions
    // The re-estimated history crosses 90% of this window; the server's count does not.
    const tight = () => ({ ...capabilities, contextWindow: 10_000, autoCompactTokenLimit: null })
    bodies.length = 0
    await collect(client.stream(next(finish.replayState), tight))
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]!.input)).not.toContain('compaction_trigger')

    // Without the persisted count the same request compacts on the estimate alone.
    const { contextAnchor: _dropped, ...withoutAnchor } = finish.replayState.response
    bodies.length = 0
    const compacted = await collect(client.stream(next({ response: withoutAnchor }), tight))
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    // The freshly projected request keeps the turn tail that later requests drop, so its
    // answer anchors nothing and the next request starts from the estimate again.
    expect((compacted.at(-1) as any).replayState.response.nativeCompaction).toBeDefined()
    expect((compacted.at(-1) as any).replayState.response.contextAnchor).toBeUndefined()

    // A server count past the threshold compacts as well.
    bodies.length = 0
    await collect(client.stream(next({
      response: { ...finish.replayState.response, contextAnchor: { ...anchor, inputTokens: 9_500 } },
    }), tight))
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
  })

  it('falls back to the untouched full window after a definite remote-v2 refusal', async () => {
    const bodies: Record<string, unknown>[] = []
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      bodies.push(JSON.parse(requestBodyText(init?.body)) as Record<string, unknown>)
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'unsupported' } }), { status: 400 })
      }
      return sse([{ type: 'response.completed', response: { output: [] } }])
    })
    const client = await clientWith(fetchFn)
    await collect(client.stream(options('current task'), () => capabilities))
    expect(bodies).toHaveLength(2)
    expect(bodies[1]!.input).not.toContainEqual({ type: 'compaction_trigger' })
    expect(JSON.stringify(bodies[1]!.input)).toContain('current task')
    expect(codexRemoteCompactionEnabled()).toBe(false)
  })
  it('zstd-compresses large HTTP Responses payloads to the Codex backend', async () => {
    const calls: Array<{ url: string; headers: Headers; body: unknown }> = []
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers), body: init?.body })
      return sse([{ type: 'response.completed', response: { id: 'answer-zstd', output: [], usage: { input_tokens: 10, output_tokens: 1 } } }])
    })
    const client = await clientWith(fetchFn)
    const text = Array.from({ length: 500 }, (_, i) => '条目 ' + i + ': 工具结果与缓存前缀 ' + Math.imul(i, 2654435761)).join('\n')
    await collect(client.stream(options(text), () => ({ ...capabilities, contextWindow: 1_000_000, autoCompactTokenLimit: null })))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://chatgpt.com/backend-api/codex/responses')
    expect(calls[0]!.headers.get('content-encoding')).toBe('zstd')
    expect(calls[0]!.headers.has('content-length')).toBe(false)
    expect(calls[0]!.body).toBeInstanceOf(Uint8Array)
    const wire = zstdDecompressSync(calls[0]!.body as Uint8Array).toString('utf8')
    expect(wire).toContain(JSON.stringify(text))
  })
})


const compaction = { type: 'compaction', id: 'cp-1', encrypted_content: 'opaque-state' }

function options(text: string): GenerateOptions {
  return {
    provider: 'codex-chatgpt',
    model: 'gpt-6.2-astra',
    sessionId: 'session-1',
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  } as unknown as GenerateOptions
}

async function clientWith(fetchFn: typeof fetch): Promise<ResponsesClient> {
  const store = new MemoryTokenStore()
  await store.save({ accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 })
  return new ResponsesClient(
    new OAuthService(store),
    { readImage: async () => { throw new Error('unused') } },
    { fetchFn },
  )
}

function sse(events: unknown[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = []
  for await (const chunk of iterable) result.push(chunk)
  return result
}
