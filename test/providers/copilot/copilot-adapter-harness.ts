import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { CopilotAdapter } from '../../../src/host/providers/copilot/adapter.ts'
import type { CopilotModelRecord } from '../../../src/host/providers/copilot/model-catalog.ts'
import { credentials } from './copilot-test-helpers.ts'

/** A catalog entry whose window/effort declarations the adapter can actually resolve. */
export const TEST_MODEL: CopilotModelRecord = {
  id: 'gpt-5.5',
  name: 'GPT-5.5',
  contextWindow: 400_000,
  maxOutputTokens: 32_768,
  supportsTools: true,
  supportsImages: false,
  reasoningEfforts: ['low', 'medium', 'high'],
  vendor: 'openai',
}

export const NARROW_MODEL: CopilotModelRecord = {
  ...TEST_MODEL,
  id: 'gpt-5.5-narrow',
  name: 'GPT-5.5 Narrow',
  contextWindow: 100_000,
  maxOutputTokens: 64_000,
}

export interface AdapterHarness {
  adapter: CopilotAdapter
  /** Bearer resolutions, so a test can prove the trade is late and per attempt. */
  bearerCalls: number
  /** Request bodies in the order they were sent. */
  bodies: Array<Record<string, unknown>>
}

/** Build the line's adapter over injected transports, without touching a real pool. */
export function adapterHarness(
  fetchFn: typeof fetch,
  catalog: readonly CopilotModelRecord[] = [TEST_MODEL, NARROW_MODEL],
): AdapterHarness {
  const bodies: Array<Record<string, unknown>> = []
  const harness = { bearerCalls: 0 } as AdapterHarness
  const recorder = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body) as Record<string, unknown>)
    return await fetchFn(input, init)
  }) as typeof fetch
  const adapter = new CopilotAdapter(
    { getEffectiveAccount: async () => ({ account: { id: 'acc_1' }, credentials: credentials() }), markAuthFailed: async () => undefined } as never,
    { read: async () => ({ enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, selectedAccountId: null }) } as never,
    {
      fetchFn: recorder,
      catalog: () => catalog,
      catalogSource: () => 'live',
      sessions: { bearerFor: async () => { harness.bearerCalls += 1; return { token: 'session-token', traded: true } } } as never,
    },
  )
  harness.adapter = adapter
  harness.bodies = bodies
  return harness
}

export function options(overrides: Partial<Record<string, unknown>> = {}): GenerateOptions {
  // Block content, not a bare string: the harness normalizer keeps only blocks, so a
  // string-content message would reach the mapper as an empty row and be dropped.
  return {
    model: TEST_MODEL.id,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    sessionId: 'session-1',
    ...overrides,
  } as unknown as GenerateOptions
}

export async function drain(stream: AsyncIterable<{ type: string; text?: string }>): Promise<string> {
  let text = ''
  for await (const chunk of stream) if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
  return text
}

const COMPLETION = [
  'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  'data: [DONE]',
  '',
].join('\n\n')

export function sseResponse(body: string = COMPLETION): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}
